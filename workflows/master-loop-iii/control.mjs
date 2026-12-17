// Embedded as a standalone script. Only route also embeds review-loop/coverage.mjs.
import check from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const env = process.env;
const dir = env.WF_ARTIFACTS_DIR || env.WF_VAR_ARTIFACTS;
const phase = env.WF_VAR_PHASE;
const pending = env.WF_VAR_PENDING_ENDS || '';
const nonempty = value => typeof value === 'string' && value.trim();
const head = () => execFileSync('git', ['rev-parse', '--verify', 'HEAD'],
  {cwd:env.WF_CWD, encoding:'utf8'}).trim();

function read(name) {
  const raw = readFileSync(resolve(dir, name), 'utf8');
  check(raw.trim(), 'Empty ' + name);
  return raw;
}
function publish(path, raw) {
  writeFileSync(path + '.tmp', raw, {mode:0o600});
  renameSync(path + '.tmp', path);
}
function positive(value, label) {
  check(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(+value), 'Invalid ' + label);
  return +value;
}
function bounds(ends) {
  const units = positive(env.WF_VAR_UNITS, 'units');
  const last = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH_LAST, 'batch_last');
  const rest = ends ? ends.split(',').map(n => positive(n, 'batch end')) : [];
  const all = [last, ...rest];
  check(all.at(-1) === units && rest.every((n, i) => n > all[i]) && (phase !== 'whole' || !rest.length),
    'Batch ends must increase from the current position through the final unit');
  return {units, last, rest};
}
function next() {
  const {units, last, rest} = bounds(pending);
  const batch = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH, 'batch');
  check(batch <= last, 'Invalid batch number');
  check(!batch || ['keep','adjust'].includes(env.WF_VAR_PLAN_CHECK), 'Missing plan check');
  read('brief.md');
  for (let n = 1; n <= units; n++) read('unit-' + n + '.md');
  if (!rest.length) return ['DONE', {phase:'whole', plan_check:''}];
  return ['MORE', {phase:'batches', batch:String(batch + 1), batch_first:String(last + 1),
    batch_last:String(rest[0]), batch_base:head(), pending_ends:rest.slice(1).join(','), plan_check:''}];
}

// Only the ID carries a dispute across rounds. Descriptions may change or coincide.
function byId(rows) {
  check(Array.isArray(rows), 'Expected an array of issues');
  const items = new Map();
  for (const row of rows) {
    const id = row?.id;
    // dispute_ids carries the original IDs as a comma-separated workflow variable.
    check(nonempty(id) && id === id.trim() && !/[,\x00-\x1f\x7f]/.test(id),
      'Invalid issue ID ' + JSON.stringify(id) + '. Use a nonempty, trimmed string without commas or control characters.');
    check(!items.has(id), 'Duplicate issue ' + id);
    check(nonempty(row.outcome) && nonempty(row.evidence), 'Missing outcome or evidence for ' + id);
    items.set(id, row);
  }
  return items;
}
function requireCorrection(item, prior) {
  check(nonempty(item.directive), 'Missing directive for ' + item.id);
  if (['fixed','rejected'].includes(prior?.status)) {
    check(nonempty(item.new_evidence), 'Reopening ' + item.id + ' requires new evidence');
  }
}

// A second external rejection goes straight to an opinion, before another build.
function rework(issues, {lap, repair}, prior) {
  check(phase === 'whole' && prior?.lap === lap - 1 && prior.result[0] === 'ACCEPT', 'Repair out of sequence');
  const directive = 'repair-' + (lap - 1) + '.json';
  check(repair.issues?.length, 'Expected issues in ' + directive);
  const disputes = [];
  for (const [id, item] of byId(repair.issues)) {
    const old = issues.get(id);
    requireCorrection(item, old);
    const externalRejections = (old?.externalRejections ?? 0) + 1;
    if (externalRejections % 2 === 0) disputes.push(id);
    issues.set(id, {id, lap, externalRejections, status:'open', outcome:item.outcome,
      evidence:item.evidence, directive:item.directive, ...(item.new_evidence && {new_evidence:item.new_evidence}),
      ...(old?.decided && {decided:true, binding:true})});
  }
  const vars = {phase, batch_base:head(), directive, dispute_ids:disputes.join(',')};
  return disputes.length ? ['OPINION', {...vars, lap:String(lap), opinion_lap:'', contested:'yes'}] : ['BUILD', vars];
}

function route(issues, {lap, final, verdict, concerns}, prior) {
  const opinion = prior?.result[0] === 'OPINION';
  check(final === opinion && lap === (prior?.lap ?? 0) + (opinion || prior?.repair ? 0 : 1),
    'Review out of sequence');
  if (final) read('opinion-' + lap + '.md');
  const {plan_check, pending_ends = pending} = verdict;
  check(['keep','adjust'].includes(plan_check), 'Invalid plan_check');
  check(typeof pending_ends === 'string' && (plan_check === 'adjust' || pending_ends === pending),
    'Changing pending_ends requires adjust');
  bounds(pending_ends);

  const binding = new Set(final ? prior.result[1].dispute_ids.split(',') : []);
  const required = new Set([...binding, ...byId(concerns).keys()]);
  for (const [id, issue] of issues) if (issue.status === 'open') required.add(id);
  const updates = byId(verdict.issues);
  for (const id of required) {
    check(updates.has(id), 'Missing resolution for ' + id);
    check(updates.get(id).status !== 'risk', 'Cannot defer open issue ' + id);
  }
  const disputes = [];
  for (const [id, item] of updates) {
    const old = issues.get(id);
    const open = item.status === 'open';
    check(['open','fixed','rejected','risk'].includes(item.status), 'Invalid status for ' + id);
    if (open) requireCorrection(item, old);
    const decided = !!old?.decided || binding.has(id);
    // A binding verdict ends this pair. Other IDs keep their own exchange count.
    let openReviews = old?.openReviews ?? 0;
    if (!open || binding.has(id)) openReviews = 0;
    else if (!final) {
      openReviews++;
      if (openReviews >= 2) disputes.push(id);
    }
    issues.set(id, {...item, lap, decided, binding:open && decided, openReviews,
      externalRejections:old?.externalRejections ?? 0});
  }
  const open = [...issues.values()].some(issue => issue.status === 'open');
  check(verdict.decision === (open ? 'rework' : 'accept'), 'Decision must match open issues');
  const coverage = reviewCoverage(verdict, lap + (final ? '-final' : ''));
  const changed = plan_check === 'adjust' || disputes.length || coverage.coverage_file;
  return [disputes.length ? 'OPINION' : verdict.decision.toUpperCase(), {
    ledger:resolve(dir, 'review-ledger.json'), directive:'', dispute_ids:disputes.join(','), plan_check, pending_ends,
    ...coverage, ...(changed && {contested:'yes'}),
  }];
}

function record(action) {
  check(phase !== 'plan', 'No batch to review');
  const lap = positive(env.WF_VAR_LAP, 'lap');
  const ledger = resolve(dir, 'review-ledger.json');
  const state = existsSync(ledger) ? JSON.parse(read('review-ledger.json')) : {issues:[], reviews:[]};
  const prior = state.reviews.at(-1);
  const final = env.WF_VAR_OPINION_LAP === String(lap);
  const concerns = 'concerns-' + lap + '.json';
  const entry = action === 'rework'
    ? {lap:lap + 1, repair:JSON.parse(read('repair-' + lap + '.json'))}
    : {lap, final, verdict:JSON.parse(read('verdict-' + lap + (final ? '-final' : '') + '.json')),
      concerns:existsSync(resolve(dir, concerns)) ? JSON.parse(read(concerns)) : []};

  // A restart may see a committed ledger before Rails has saved the returned variables.
  const replay = prior?.lap === entry.lap && prior.final === entry.final;
  if (action === 'route') {
    const source = replay ? state.reviews.at(-2) : prior;
    const directive = source?.repair && source.lap === lap ? 'repair-' + (lap - 1) + '.json' : '';
    check((env.WF_VAR_DIRECTIVE || '') === directive || (replay && !env.WF_VAR_DIRECTIVE), 'Invalid repair directive');
    if (directive) check(phase === 'whole' && isDeepStrictEqual(source.repair, JSON.parse(read(directive))),
      'Already recorded a different repair directive');
  }
  if (replay) {
    check(isDeepStrictEqual(prior, {...entry, result:prior.result}), 'Already recorded a different ' + action);
    if (action === 'route') {
      pinnedCoverage(read);
      const {coverage_file, coverage_digest} = prior.result[1];
      if (coverage_file) check(createHash('sha256').update(read(coverage_file)).digest('hex') === coverage_digest,
        'Coverage changed after review');
    }
    return prior.result;
  }
  const issues = byId(state.issues);
  const result = action === 'rework' ? rework(issues, entry, prior) : route(issues, entry, prior);
  state.reviews.push({...entry, result});
  publish(ledger, JSON.stringify({issues:[...issues.values()], reviews:state.reviews}, null, 2) + '\n');
  return result;
}

const action = process.argv[2];
try {
  check(dir, 'Missing WF_ARTIFACTS_DIR');
  check(['plan','batches','whole'].includes(phase), 'Invalid phase');
  check(['next','route','rework'].includes(action), 'Expected next, route or rework');
  const [outcome, vars] = action === 'next' ? next() : record(action);
  console.log('VARS: ' + JSON.stringify(vars));
  console.log('OUTCOME: ' + outcome);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
