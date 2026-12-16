// Embedded verbatim in Rails scripts. Invoke with node --input-type=module - next|route|rework.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const env = process.env;
const dir = env.WF_ARTIFACTS_DIR || env.WF_VAR_ARTIFACTS;
const phase = env.WF_VAR_PHASE;
const pending = env.WF_VAR_PENDING_ENDS || '';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function positive(value, name) {
  check(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)), `Invalid ${name}: ${value}`);
  return Number(value);
}

function read(name) {
  const text = readFileSync(resolve(dir, name), 'utf8');
  check(text.trim(), `Empty ${name}`);
  return text;
}

function bounds(ends) {
  const units = positive(env.WF_VAR_UNITS, 'units');
  const last = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH_LAST, 'batch_last');
  check(last <= units && (phase !== 'whole' || last === units), 'Invalid batch position');
  const rest = ends === '' ? [] : ends.split(',').map(n => positive(n, 'batch end'));
  const all = [last, ...rest];
  check(all.at(-1) === units && rest.every((n, i) => n > all[i]),
    'Batch ends must increase from the current position through the final unit');
  return { units, last, rest };
}

function head() {
  return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: env.WF_CWD || process.cwd(), encoding: 'utf8' }).trim();
}

function next() {
  const { units, last, rest } = bounds(pending);
  const batch = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH, 'batch');
  check(batch <= last, 'Invalid batch number');
  check(!batch || ['keep', 'adjust'].includes(env.WF_VAR_PLAN_CHECK), 'Missing plan check');
  read('brief.md');
  for (let i = 1; i <= units; i++) read(`unit-${i}.md`);
  if (!rest.length) return ['DONE', { phase: 'whole', plan_check: '' }];
  return ['MORE', {
    phase: 'batches', batch: String(batch + 1), batch_first: String(last + 1), batch_last: String(rest[0]),
    batch_base: head(), pending_ends: rest.slice(1).join(','), plan_check: ''
  }];
}

const nonempty = value => typeof value === 'string' && value.trim();
const normalize = outcome => outcome.trim().toLowerCase().replace(/\s+/g, ' ');

// An unchanged consequence under a new name still belongs to the original dispute.
function issueKey(current, { id, outcome, evidence }) {
  check(typeof id === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id), 'Expected a stable kebab-case issue id');
  check(nonempty(outcome) && nonempty(evidence), `Missing outcome or evidence for ${id}`);
  const same = [...current.values()].find(i => normalize(i.outcome) === normalize(outcome));
  check(!same || same.id === id || !current.has(id), `Conflicting outcomes for ${id}`);
  return same?.id ?? id;
}

function checkReopening(prior, item) {
  if (prior?.status !== 'rejected' && prior?.status !== 'fixed') return;
  check(nonempty(item.new_evidence) && normalize(item.new_evidence) !== normalize(prior.evidence),
    'Reopening ' + prior.id + ' requires new evidence');
}

const ledger = dir && resolve(dir, 'review-ledger.json');

function publish(path, content) {
  const tmp = path + '.tmp';
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

// Rails continues the asking script with the answered request. Until then the ledger
// stays at the previous decision, so a restart cannot spend the next correction.
const request = env.WF_REQUEST_JSON && JSON.parse(env.WF_REQUEST_JSON);

// Reviewers own implementation choices. Only an explicit, unanswered change
// to the agreed contract needs input, regardless of the number of attempts.
function needsOwner(reviews, id, item) {
  const decision = item.owner_decision;
  if (decision === undefined) return false;
  check((item.status === undefined || item.status === 'open') &&
    ['requirement', 'scope', 'architecture'].includes(decision?.kind) &&
    nonempty(decision.question) && nonempty(decision.reason),
    'Expected an open issue with an owner decision kind, question and reason for ' + id);
  return !reviews.some(entry => entry.owner?.questions?.some(q =>
    q.id === id && normalize(q.question) === normalize(decision.question)));
}

function askOwner(entry, issues) {
  const source = entry.repair ? `repair-${entry.lap - 1}.json` : `verdict-${entry.lap}${entry.final ? '-final' : ''}.json`;
  const commit = head();
  const digest = createHash('sha256').update(JSON.stringify([commit, entry, issues])).digest('hex').slice(0, 16);
  const document = `owner-${entry.lap}-${digest}.md`;
  const questions = issues.map(({id, owner_decision}) => ({id, question:owner_decision.question.trim()}));
  const title = questions.length === 1 ? questions[0].question : `Please decide these ${questions.length} open questions about the agreed work`;
  const details = issues.map(issue => [
    '## ' + issue.id + ' · ' + issue.owner_decision.kind, issue.owner_decision.question,
    '**Why your decision is needed**  \n' + issue.owner_decision.reason,
    issue.outcome, '**Proposed correction**  \n' + issue.directive, '**Evidence**  \n' + issue.evidence,
  ].join('\n\n'));
  const body = [
    `# Review decision for ${commit.slice(0, 8)}`,
    'You can refer to a finding by its ID. Requirements you leave unchanged still apply. The reviewer must verify the result.',
    ...details, 'See `' + source + '` for the full review.',
  ].join('\n\n') + '\n';
  if (!request) {
    const path = resolve(dir, document);
    if (!existsSync(path)) publish(path, body);
    check(read(document) === body, 'Owner decision document changed');
    return { title, document };
  }
  check(request.runId === env.WF_RUN_ID && nonempty(request.id) && request.status === 'answered' &&
    request.document === document && request.title === title && read(document) === body &&
    nonempty(request.answer?.text), 'Owner answer does not match the pending review');
  entry.owner = { ids: issues.map(issue => issue.id), questions, requestId: request.id, document, text: request.answer.text };
  const [, vars] = entry.result;
  vars.owner_round = String(entry.lap);
  vars.owner_guidance = entry.owner.text;
}

function replayResult(prior) {
  if (request) check(prior.owner?.requestId === request.id && prior.owner.text === request.answer?.text,
    'Already recorded a different owner decision');
  return prior.result;
}

function record(state, entry, decisions) {
  if (decisions.length) {
    const ask = askOwner(entry, decisions);
    if (ask) return { ask };
  } else check(!request, 'Unexpected owner answer');
  state.reviews.push(entry);
  publish(ledger, JSON.stringify(state, null, 2) + '\n');
  return entry.result;
}

// An external rejection starts a new round. On every second rejection reserve that
// round for the independent opinion and final verdict, with no intervening edit.
function rework(state, prior, lap) {
  check(phase === 'whole', 'Expected whole-change repair');
  const directive = `repair-${lap}.json`;
  const repair = JSON.parse(read(directive));
  check(Array.isArray(repair?.issues) && repair.issues.length, `Expected issues in ${directive}`);
  const round = lap + 1;
  if (prior?.repair && prior.lap === round) {
    check(isDeepStrictEqual(prior.repair, repair), 'Already recorded a different repair directive');
    return replayResult(prior);
  }
  check(prior?.lap === lap && prior.result[0] === 'ACCEPT', 'Repair out of sequence');
  const current = new Map(state.issues.map(issue => [issue.id, issue]));
  const disputes = [];
  const decisions = [];
  for (const item of repair.issues) {
    const key = issueKey(current, item);
    check(nonempty(item.directive), `Missing directive for ${key}`);
    const previous = current.get(key);
    checkReopening(previous, item);
    check(previous?.lap !== round, `Duplicate repair issue ${key}`);
    const externalRejections = (previous?.externalRejections ?? 0) + 1;
    const issue = { id: key, lap: round, externalRejections, status: 'open',
      outcome: item.outcome, evidence: item.evidence, directive: item.directive,
      ...(item.new_evidence && {new_evidence:item.new_evidence}) };
    if (previous?.decided) {
      issue.decided = true;
      issue.binding = true;
    }
    if (needsOwner(state.reviews, key, item)) {
      issue.owner_decision = item.owner_decision;
      decisions.push(issue);
    } else if (externalRejections % 2 === 0) disputes.push(key);
    current.set(key, issue);
  }
  const vars = { phase, batch_base: head(), directive, dispute_ids: disputes.join(',') };
  const result = disputes.length
    ? ['OPINION', { ...vars, lap: String(round), opinion_lap: '', contested: 'yes' }]
    : ['BUILD', vars];
  state.issues = [...current.values()];
  return record(state, { lap: round, repair, result }, decisions);
}

function assess({issues, reviews}, verdict, lap, bindingIds, concerns) {
  const current = new Map(issues.map(issue => [issue.id, issue]));
  const required = new Set(issues.filter(issue => issue.status === 'open').map(issue => issue.id));
  for (const id of bindingIds ?? []) required.add(id);
  for (const item of concerns) {
    const key = issueKey(current, item);
    if (!current.has(key)) current.set(key, { id: key, outcome: item.outcome });
    required.add(key);
  }
  const seen = new Set();
  const disputes = [];
  const decisions = [];
  check(Array.isArray(verdict.issues), 'Expected an issues array');
  for (const item of verdict.issues) {
    const { status, directive } = item;
    const key = issueKey(current, item);
    check(['open', 'fixed', 'rejected', 'risk'].includes(status), `Invalid status for ${key}`);
    const prior = current.get(key);
    check(!seen.has(key), `Duplicate issue ${key}`);
    seen.add(key);
    check(!required.has(key) || status !== 'risk', `Cannot defer open issue ${key}`);
    if (status === 'open') {
      check(nonempty(directive), `Missing directive for ${key}`);
      checkReopening(prior, item);
    }
    const externalRejections = prior?.externalRejections ?? 0;
    const decided = !!prior?.decided || !!bindingIds?.includes(key);
    const issue = { ...item, id: key, lap, externalRejections, decided, binding: status === 'open' && decided };
    // Count builder/reviewer exchanges, not opinion and final passes over the
    // same commit. An owner reply or a binding decision starts a fresh pair.
    const pending = prior?.openReviews ?? 0;
    if (needsOwner(reviews, key, item)) {
      decisions.push(issue);
      issue.openReviews = 0;
    } else if (status !== 'open' || bindingIds?.includes(key)) {
      issue.openReviews = 0;
    } else if (bindingIds) {
      issue.openReviews = pending;
    } else {
      issue.openReviews = pending + 1;
      if (issue.openReviews >= 2) disputes.push(key);
    }
    current.set(key, issue);
  }
  for (const id of required) check(seen.has(id), `Missing resolution for ${id}`);
  const open = [...current.values()].some(issue => issue.status === 'open');
  check(verdict.decision === (open ? 'rework' : 'accept'), 'Decision must match open issues');
  return { issues: [...current.values()], disputes, decisions };
}

function route(action) {
  check(phase !== 'plan', 'No batch to review');
  const lap = positive(env.WF_VAR_LAP, 'lap');
  const state = existsSync(ledger) ? JSON.parse(read('review-ledger.json')) : { issues: [], reviews: [] };
  const prior = state.reviews.at(-1);
  if (action === 'rework') return rework(state, prior, lap);
  const final = env.WF_VAR_OPINION_LAP === String(lap);
  const file = `verdict-${lap}${final ? '-final' : ''}.json`;
  const verdict = JSON.parse(read(file));
  const concernsFile = `concerns-${lap}.json`;
  const concerns = existsSync(resolve(dir, concernsFile)) ? JSON.parse(read(concernsFile)) : [];
  check(Array.isArray(concerns), 'Expected an array of implementation concerns');
  // A restart may replay the script after the ledger was committed but before Rails saved VARS.
  const replay = prior?.lap === lap && prior.final === final;
  const source = replay ? state.reviews.at(-2) : prior;
  if (source?.repair && source.lap === lap) {
    const directive = `repair-${lap - 1}.json`;
    check(phase === 'whole' && (env.WF_VAR_DIRECTIVE === directive || (replay && !env.WF_VAR_DIRECTIVE)),
      'Invalid repair directive');
    check(isDeepStrictEqual(source.repair, JSON.parse(read(directive))), 'Already recorded a different repair directive');
  } else {
    check(!env.WF_VAR_DIRECTIVE, 'Invalid repair directive');
  }
  if (replay) {
    check(isDeepStrictEqual(prior.verdict, verdict), `Already recorded a different ${file}`);
    check(isDeepStrictEqual(prior.concerns, concerns), 'Already recorded different implementation concerns');
    return replayResult(prior);
  }
  const pendingOpinion = prior?.result[0] === 'OPINION';
  const sameRound = pendingOpinion || !!prior?.repair;
  check(final === pendingOpinion && lap === (prior?.lap ?? 0) + (sameRound ? 0 : 1),
    'Review out of sequence. Check lap, opinion_lap and the review ledger.');
  if (final) read(`opinion-${lap}.md`);
  const { plan_check, pending_ends = pending } = verdict;
  check(['keep', 'adjust'].includes(plan_check), 'Invalid plan_check');
  check(typeof pending_ends === 'string' && (plan_check === 'adjust' || pending_ends === pending),
    'Changing pending_ends requires adjust');
  bounds(pending_ends);
  const bindingIds = final ? prior.result[1].dispute_ids.split(',') : undefined;
  const { issues, disputes, decisions } = assess(state, verdict, lap, bindingIds, concerns);
  const coverage = reviewCoverage(verdict, lap + (final ? '-final' : ''));
  const outcome = disputes.length ? 'OPINION' : verdict.decision.toUpperCase();
  const changed = plan_check === 'adjust' || disputes.length > 0 || !!coverage.coverage_file;
  const result = [outcome, { ledger, directive: '', dispute_ids: disputes.join(','), plan_check, pending_ends,
    ...coverage,
    ...(changed && { contested: 'yes' }) }];
  state.issues = issues;
  return record(state, { lap, final, concerns, verdict, result }, decisions);
}

try {
  check(dir, 'Missing WF_ARTIFACTS_DIR');
  check(['plan', 'batches', 'whole'].includes(phase), 'Invalid phase');
  const action = process.argv[2];
  check(['next', 'route', 'rework'].includes(action), 'Expected next, route or rework');
  const result = action === 'next' ? next() : route(action);
  if (result.ask) {
    console.log('ASK: ' + JSON.stringify(result.ask));
  } else {
    const [outcome, vars] = result;
    console.log('VARS: ' + JSON.stringify(vars));
    console.log('OUTCOME: ' + outcome);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
