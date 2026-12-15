// Rails embeds this script in the workflow snapshot. Run from the current project.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
function checkout(path, sha, branch) {
  if (!existsSync(path)) {
    git('worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), path, sha);
  }
  if (realpathSync(git('-C', path, 'rev-parse', '--show-toplevel')) !== realpathSync(path) ||
      git('-C', path, 'rev-parse', 'HEAD') !== sha ||
      (branch && git('-C', path, 'branch', '--show-current') !== branch) ||
      git('-C', path, 'status', '--porcelain')) {
    throw Error('Cannot reuse a changed or unrelated checkout at ' + path);
  }
  return path;
}
const digest = data => createHash('sha256').update(data).digest('hex');
const planFile = /^(brief\.md|design\.md|plan\.json|unit-[1-9]\d*\.md|challenge\.md|repro-[a-zA-Z0-9_.-]+)$/;
const stages = ['challenge', 'settle', 'ready'];
function checkpoint(stage) {
  // Freeze bytes before later reviewers amend cards. Never reuse a prior branch or proof cache.
  const files = Object.fromEntries(readdirSync(a).filter(f => planFile.test(f)).map(f => [f, text(f)]));
  write('planning-checkpoint.json', { key: v('planning_key'), stage, files });
}
function prepare() {
  const runId = env.WF_RUN_ID;
  const mode = v('mode');
  if (!/^[0-9a-f-]{36}$/.test(runId) || !['feature','fixes','review'].includes(mode)) throw Error('Invalid run or mode');
  const repo = git('rev-parse', '--show-toplevel');
  const sha = commit(v('source_ref') || 'HEAD');
  const base = mode === 'feature' ? sha : git('merge-base', sha, commit(v('target_ref')));
  const branch = mode === 'review' ? '' : 'rails-loop-' + runId;
  const seed = read('run.json', runDir);
  const decisions = run => (run.requests ?? []).filter(r => r.purpose !== 'quota').map(r => [r.title, r.answer?.option, r.answer?.text]);
  const key = digest(JSON.stringify([repo, sha, base, mode, v('fix_level'), env.WF_REQUEST, seed.contextId, seed.context,
    decisions(seed),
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
  const cwd = checkout(join(runDir, 'checkout'), sha, branch);
  report(mode === 'review' ? 'INSPECT' : restored?.stage.toUpperCase() || 'PLAN', {
    cwd, repo, work_branch: branch, source_sha: sha, merge_base: base,
    diff_base: mode === 'review' ? base : sha, planning_key: key, phase: 'plan',
    lap: '0', panel_done: 'no', dispute_ids: '', opinion_lap: '', directive: '',
  });
}
function plan() {
  const { units, pending_ends, contested } = read('plan.json');
  if (!Number.isSafeInteger(units) || units < 0 || units > 100 || typeof pending_ends !== 'string' ||
      typeof contested !== 'boolean' || (!units && (v('mode') !== 'fixes' || pending_ends))) throw Error('Invalid plan.json');
  if (units) {
    const ends = pending_ends.split(',');
    if (ends.at(-1) !== String(units) || ends.some((n, i) => !/^[1-9]\d*$/.test(n) || (i && +n <= +ends[i - 1]))) {
      throw Error('Expected increasing batch ends through the last unit');
    }
    text('brief.md');
    for (let i = 1; i <= units; i++) text('unit-' + i + '.md');
  }
  text('design.md');
  if (action === 'draft' && units && contested) {
    checkpoint('challenge');
    report('CHALLENGE');
  } else {
    checkpoint('ready');
    report(units ? 'READY' : 'NONE', { units: String(units), pending_ends, contested: contested ? 'yes' : 'no' });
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
  for (const n of [1, 2]) {
    text('seat-' + n + '.md');
    const wt = join(runDir, 'seat-' + n);
    if (existsSync(wt)) git('worktree', 'remove', wt);
  }
  if (cleanHead() !== v('panel_head')) throw Error('Checkout changed during independent review');
  report(v('mode') === 'review' ? 'REVIEW' : 'PANEL', { panel_done: 'yes' });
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
    case 'rework': {
      const directive = 'repair-' + v('lap') + '.json';
      const { issues } = read(directive);
      if (!Array.isArray(issues) || !issues.length ||
          issues.some(i => !['outcome','evidence','directive','id'].every(k => typeof i[k] === 'string' && i[k].trim()))) {
        throw Error('Every repair needs a stable issue, observable outcome, evidence and directive');
      }
      return report('BUILD', { phase: 'whole', batch_base: head(), directive });
    }
    case 'pin': return report('VERIFY', { verify_sha: cleanHead() });
    case 'checked': {
      const proof = read('verification-' + v('lap') + '.json');
      if (cleanHead() !== v('verify_sha') || proof.head !== head() || proof.pass !== true ||
          !Array.isArray(proof.evidence) || !proof.evidence.includes('verify-' + v('lap') + '.md')) throw Error('Missing verification on the final clean head');
      for (const name of proof.evidence) {
        if (!/^[\w-][\w.-]*$/.test(name)) throw Error('Expected an evidence filename');
        text(name);
      }
      return report('VERIFIED', { verified_sha: head() });
    }
    case 'verdict':
      text('engineering.md');
      return report(v('guide') === 'true' ? 'GUIDE' : 'DONE');
    default: throw Error('Unknown action');
  }
}
dispatch();
