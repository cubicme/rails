// Rails embeds this script in the workflow snapshot. Run from the current project.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const env = process.env;
const v = key => env['WF_VAR_' + key.toUpperCase()] ?? '';
const a = env.WF_ARTIFACTS_DIR;
const runDir = dirname(a);
const action = process.argv[2];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const head = () => git('rev-parse', '--verify', 'HEAD');
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
const cleanHead = () => {
  if (git('status', '--porcelain')) throw Error('Commit the changes and leave a clean checkout first');
  return head();
};
function text(name, root = a) {
  const file = join(root, name);
  if (!lstatSync(file).isFile()) throw Error('Expected a regular file at ' + file);
  const raw = readFileSync(file, 'utf8');
  if (!raw.trim()) throw Error('Empty ' + file);
  return raw;
}
const read = (name, root) => JSON.parse(text(name, root));
function write(name, value) {
  const file = join(a, name);
  writeFileSync(file + '.tmp', typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
function report(outcome, vars = {}) {
  console.log('VARS: ' + JSON.stringify(vars));
  console.log('OUTCOME: ' + outcome);
}
function checkout(path, sha, branch = '') {
  if (!existsSync(path)) {
    git('worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), path, sha);
  }
  if (realpathSync(git('-C', path, 'rev-parse', '--show-toplevel')) !== realpathSync(path) ||
      git('-C', path, 'rev-parse', 'HEAD') !== sha ||
      git('-C', path, 'branch', '--show-current') !== branch ||
      git('-C', path, 'status', '--porcelain')) {
    throw Error('Cannot reuse a changed or unrelated checkout at ' + path);
  }
  return path;
}
const digest = data => createHash('sha256').update(data).digest('hex');
const planFile = /^(brief\.md|design\.md|plan\.json|triage\.json|unit-[1-9]\d*\.md|challenge\.md|repro-[a-zA-Z0-9_.-]+)$/;
const stages = ['challenge', 'settle', 'ready'];
function checkpoint(stage) {
  // Freeze bytes before later reviewers amend cards. Never reuse a prior branch or proof cache.
  const files = Object.fromEntries(readdirSync(a).filter(f => planFile.test(f)).map(f => [f, text(f)]));
  write('planning-checkpoint.json', { key: v('planning_key'), stage, files });
}

function pinned(ref) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) || commit(ref) !== ref) throw Error('Expected a full commit SHA');
  return ref;
}
function branchName(name) {
  if (!name || /^(?:-|origin\/|refs\/|HEAD$|@$)/i.test(name)) throw Error('Expected a plain branch name');
  git('check-ref-format', 'refs/heads/' + name);
  return name;
}
// Keep credentials from a private origin out of script output, including Git errors.
function remote(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    throw Error('Git ' + args[0] + ' failed for origin. Check the remote, access and branch names.');
  }
}
function pinDelivery(mode, runId) {
  if (!['', 'auto', 'local'].includes(v('delivery')) || !['', 'true', 'false'].includes(v('local_only'))) {
    throw Error('Invalid delivery preference');
  }
  const topic = 'rails-loop-' + runId;
  const feature = mode === 'feature';
  const work_branch = feature ? branchName(v('branch') || topic) : mode === 'fixes' ? topic : '';
  const pr_url = feature ? '' : v('pr_url');
  const local = { mode, publish: 'local', work_branch, origin: '', base_branch: '', branch: '', pr_url };
  if (feature && v('start_revision')) {
    const sha = pinned(v('start_revision'));
    return { ...local, branch: work_branch, source_sha: sha, target_sha: sha };
  }
  if (pr_url) {
    if (!URL.canParse(pr_url)) throw Error('Expected a canonical PR URL');
    const url = new URL(pr_url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error('Expected a canonical PR URL');
  }
  if (mode === 'review' || (!feature && !pr_url)) {
    return { ...local, source_sha: pinned(v('source_ref')), target_sha: pinned(v('target_ref')) };
  }
  const branch = feature ? work_branch : branchName(v('branch'));
  const explicit = v('base_branch');
  if (explicit || !feature) branchName(explicit);
  const origin = digest(remote('remote', 'get-url', 'origin'));
  const refs = feature ? remote('ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/' + branch) : '';
  const base_branch = explicit || refs.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1];
  if (!base_branch) throw Error('Cannot determine the default branch of origin');
  if (!explicit) branchName(base_branch);
  if (base_branch === branch) throw Error('The task branch cannot be the target branch');
  if (feature && refs.split('\n').some(row => row.endsWith('\trefs/heads/' + branch))) {
    throw Error('Feature branch already exists on origin');
  }
  // Fetch exact branch tips. Neither a stale origin/HEAD nor the caller's checkout chooses the base.
  const names = feature ? [base_branch] : [base_branch, branch];
  remote('fetch', '--quiet', '--atomic', '--no-write-fetch-head', '--no-tags', '--refmap=', 'origin',
    ...names.map(name => '+refs/heads/' + name + ':refs/remotes/origin/' + name));
  const target_sha = commit('refs/remotes/origin/' + base_branch);
  const source_sha = feature ? target_sha : commit('refs/remotes/origin/' + branch);
  if (!feature && v('source_ref') !== source_sha) throw Error('Missing PR head or PR head changed since Frame');
  const publish = v('delivery') === 'local' || v('local_only') === 'true' ? 'local' : mode;
  return { mode, publish, work_branch, branch, base_branch, source_sha, target_sha, pr_url, origin: publish === 'local' ? '' : origin };
}

function prepare() {
  const runId = env.WF_RUN_ID;
  const mode = v('mode');
  if (!/^[0-9a-f-]{36}$/.test(runId) || !['feature','fixes','review'].includes(mode)) throw Error('Invalid run or mode');
  const repo = git('rev-parse', '--show-toplevel');
  const delivery = pinDelivery(mode, runId);
  if (existsSync(join(a, 'delivery.json')) && !isDeepStrictEqual(read('delivery.json'), delivery)) {
    throw Error('Delivery inputs changed since setup. The existing checkout must keep its pinned revisions.');
  }
  const { origin, ...inputs } = delivery;
  const { source_sha: sha, target_sha, work_branch, base_branch, branch, pr_url } = inputs;
  const base = mode === 'feature' ? sha : git('merge-base', sha, target_sha);
  const seed = read('run.json', runDir);
  const framed = {};
  if (mode === 'feature') {
    requirements();
    framed.requirements_digest = digest(text('requirements.json'));
  } else if (mode === 'fixes') {
    framed.findings_digest = triageInputs();
  } else Object.assign(framed, reviewInputs(seed, repo, delivery));
  const decisions = run => (run.requests ?? []).filter(r => r.purpose !== 'quota').map(r => [r.title, r.answer?.option, r.answer?.text]);
  const key = digest(JSON.stringify([repo, origin, sha, target_sha, base_branch, pr_url, mode === 'fixes' ? branch : '', base,
    mode, v('fix_level'), env.WF_REQUEST, seed.contextId, seed.context,
    decisions(seed), framed,
    seed.workflow.id, seed.workflow.version, mode === 'fixes' ? digest(text('findings.md')) : null]));
  text('goal.md');
  let restored;
  if (v('resume_plan')) {
    const id = v('resume_plan');
    if (mode === 'review' || id === runId || !/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid planning run id');
    const prior = join(dirname(runDir), id);
    const source = read('run.json', prior);
    restored = read('planning-checkpoint.json', join(prior, 'artifacts'));
    if (source.id !== id || !['done','failed','cancelled'].includes(source.status) ||
        JSON.stringify(decisions(seed)) !== JSON.stringify(decisions(source)) ||
        restored.key !== key || !stages.includes(restored.stage)) {
      throw Error('Cannot import planning. Check the previous run status, project, request, refs, findings and workflow version.');
    }
    for (const [name, data] of Object.entries(restored.files)) {
      if (!planFile.test(name) || typeof data !== 'string') throw Error('Unexpected checkpoint entry');
    }
    for (const [name, data] of Object.entries(restored.files)) write(name, data);
    write('planning-checkpoint.json', restored);
  }
  write('delivery.json', delivery);
  const cwd = checkout(join(runDir, 'checkout'), sha, work_branch);
  report(mode === 'review' ? 'INSPECT' : restored?.stage.toUpperCase() || 'PLAN', {
    cwd, repo, ...inputs, ...framed, delivery_digest: digest(text('delivery.json')), merge_base: base,
    diff_base: mode === 'review' ? base : sha, planning_key: key, phase: 'plan',
    lap: '0', panel_done: 'no', dispute_ids: '', opinion_lap: '', directive: '',
  });
}
function findingIds(ids, units) {
  if (!Array.isArray(ids) || Boolean(ids.length) !== Boolean(units) ||
      ids.some(id => typeof id !== 'string' || !id || id.trim() !== id) || new Set(ids).size !== ids.length) {
    throw Error('Expected unique, nonempty finding_ids for planned fixes or [] for zero units');
  }
  return ids;
}
function plan() {
  const { units, pending_ends, contested, finding_ids, criteria } = read('plan.json');
  if (!Number.isSafeInteger(units) || units < 0 || units > 100 || typeof pending_ends !== 'string' ||
      typeof contested !== 'boolean' || (!units && (v('mode') !== 'fixes' || pending_ends))) throw Error('Invalid plan.json');
  const fixes = v('mode') === 'fixes';
  const challenge = fixes && triagePlan(findingIds(finding_ids, units));
  const covered = plannedCriteria(criteria, units);
  if (units) {
    const ends = pending_ends.split(',');
    if (ends.at(-1) !== String(units) || ends.some((n, i) => !/^[1-9]\d*$/.test(n) || (i && +n <= +ends[i - 1]))) {
      throw Error('Expected increasing batch ends through the last unit');
    }
    text('brief.md');
    for (let i = 1; i <= units; i++) text('unit-' + i + '.md');
  }
  text('design.md');
  if (action === 'draft' && (contested || challenge)) {
    checkpoint('challenge');
    report('CHALLENGE');
  } else {
    if (contested || challenge) text('challenge.md');
    checkpoint('ready');
    report(units ? 'READY' : 'NONE', {
      units: String(units), pending_ends, contested: contested ? 'yes' : 'no',
      ...saveCoverage(covered, '0', write),
      ...(fixes && { finding_ids: JSON.stringify(finding_ids), triage_digest: digest(text('triage.json')) }),
    });
  }
}
function panel() {
  const review = v('mode') === 'review';
  const enabled = v('interrogate') === 'always' || (v('interrogate') === 'auto' && v('contested') === 'yes');
  if (!review && (!enabled || v('panel_done') === 'yes')) return report('SKIP');
  const sha = cleanHead();
  const work = n => checkout(join(runDir, 'seat-' + n), sha);
  report('RUN', { wt_1: work(1), wt_2: work(2), panel_head: sha });
}
function collect() {
  // Check both sets of evidence before releasing either checkout. A retry may find a seat already gone.
  if (cleanHead() !== v('panel_head')) throw Error('Checkout changed during independent review');
  for (const n of [1, 2]) {
    const seat = 'seat-' + n;
    const wt = join(runDir, seat);
    if (existsSync(wt)) checkout(wt, v('panel_head'));
    text(seat + '.md');
    const { probes } = read(seat + '.json');
    const pattern = new RegExp('^' + seat + '-[a-zA-Z0-9_.-]+$');
    if (!Array.isArray(probes) || probes.some(name => typeof name !== 'string' || !pattern.test(name))) {
      throw Error('Expected a list of flat ' + seat + '-* probe files');
    }
    for (const name of probes) text(name);
  }
  const review = v('mode') === 'review';
  const candidates = review ? {candidate_digest: reviewCandidates().digest} : {};
  for (const n of [1, 2]) {
    const wt = join(runDir, 'seat-' + n);
    if (existsSync(wt)) git('worktree', 'remove', wt);
  }
  report(review ? 'REVIEW' : 'PANEL', { panel_done: 'yes', ...candidates });
}
function evidence(name) {
  if (typeof name !== 'string' || !/^[\w-][\w.-]*$/.test(name)) throw Error('Expected an evidence filename');
  text(name);
}
function verifyFindings(findings) {
  // Use the accepted plan's IDs even if a later handoff or edit loses a finding.
  const pending = new Set(findingIds(JSON.parse(v('finding_ids')), Number(v('units'))));
  if (!Array.isArray(findings)) throw Error('Missing findings in verification');
  for (const finding of findings) {
    if (!pending.delete(finding?.id) ||
        ![finding.expected, finding.actual].every(value => typeof value === 'string' && value.trim())) {
      throw Error('Expected one finding with expected and actual observations per planned ID');
    }
    evidence(finding.evidence);
  }
  if (pending.size) throw Error('Missing evidence for findings ' + [...pending].join(', '));
}
function dispatch() {
  switch (action) {
    case 'prepare': return prepare();
    case 'draft':
    case 'settled': return plan();
    case 'challenged':
      text('challenge.md');
      checkpoint('settle');
      return report('SETTLE');
    case 'lap': {
      const lap = Number(v('lap'));
      if (!Number.isSafeInteger(lap) || lap < 0) throw Error('Invalid lap');
      const base = head();
      return report('BUILD', { lap: String(lap + 1), round_base: base, opinion_lap: '' });
    }
    case 'opinion':
      text('opinion-' + v('lap') + '.md');
      return report('FINAL', { opinion_lap: v('lap') });
    case 'panel': return panel();
    case 'collect': return collect();
    case 'pin': return report('VERIFY', { verify_sha: cleanHead() });
    case 'inconclusive': {
      const lap = v('lap');
      const document = 'inconclusive-' + lap + '.md';
      text(document);
      if (cleanHead() !== v('verify_sha')) throw Error('Checkout changed during verification');
      if (v('verify_retry') === lap && !env.WF_REQUEST_JSON) {
        console.log('ASK: ' + JSON.stringify({
          title: 'Verification still blocked. Restore the missing prerequisite and retry the check.',
          document, options: ['Retry verification'],
        }));
        return;
      }
      return report('RETRY', { verify_retry: lap });
    }
    case 'checked': {
      const proof = read('verification-' + v('lap') + '.json');
      if (proof.head !== v('verify_sha') || proof.pass !== true ||
          !Array.isArray(proof.evidence) || !proof.evidence.includes('verify-' + v('lap') + '.md')) throw Error('Missing verification on the final clean head');
      for (const name of proof.evidence) evidence(name);
      const fixes = v('mode') === 'fixes';
      if (fixes) verifyFindings(proof.findings);
      verifyCoverage(proof.criteria);
      if (cleanHead() !== proof.head) throw Error('Checkout changed during verification');
      return report('VERIFIED', { verified_sha: proof.head,
        ...(fixes && {disproved_ids: JSON.stringify(proof.findings.filter(f => f.disproved === true).map(f => f.id))}) });
    }
    case 'verdict':
      return report(v('guide') === 'true' ? 'GUIDE' : 'DONE', reviewVerdict());
    default: throw Error('Unknown action');
  }
}
dispatch();
