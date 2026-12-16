// Embedded after hosting.mjs. The agent writes prose. Only this step can publish.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const dir = process.env.WF_ARTIFACTS_DIR;
const hash = text => createHash('sha256').update(text).digest('hex');
function artifact(name) {
  const file = join(dir, name);
  if (!lstatSync(file).isFile()) throw Error('Expected a regular file for ' + name);
  const contents = readFileSync(file, 'utf8');
  if (!contents.trim()) throw Error('Empty ' + name);
  return contents;
}

// Don't put tokens, raw Git URLs, PR contents or hosting credentials in step logs.
function command(bin, args, input) {
  const r = spawnSync(bin, args, {
    input, encoding: 'utf8', timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  });
  if (r.status !== 0) {
    const what = bin === 'git' ? 'git ' + args[0] : bin + ' api ' + args[4];
    throw Error(what + ' failed (' + (r.error?.code || r.signal || r.status) + '). Check access and remote state before retrying delivery.');
  }
  return r.stdout.trim();
}
const git = (...args) => command('git', args);
function api(provider, method, path, body) {
  // The JSON response is used to verify the exact repository, refs and SHA.
  const args = ['api', '--hostname', provider + '.com', '--method', method, path];
  if (body) args.push('--input', '-');
  const raw = command(provider === 'github' ? 'gh' : 'glab', args, body && JSON.stringify(body));
  try { return JSON.parse(raw); } catch { throw Error('Unexpected hosting response. Check remote state before retrying delivery.'); }
}

function dispositions(run, result, source, sha, local) {
  const setup = run.history.findLast(s => s.stepId === 'prepare' && s.status === 'succeeded');
  const plan = run.history.findLast(s => s.status === 'succeeded' && ['draft','settled'].includes(s.stepId));
  const findings = artifact('findings.json');
  const triage = artifact('triage.json');
  if (hash(findings) !== setup?.report?.vars?.findings_digest) throw Error('Original findings changed after setup');
  if (plan?.report?.outcome !== (result.stepId === 'checked' ? 'READY' : 'NONE') ||
      hash(triage) !== plan.report.vars?.triage_digest) throw Error('Missing or changed accepted triage');
  const original = findingRows(findings, 'findings.json');
  const decisions = findingRows(triage, 'triage.json', original);
  const rows = findingRows(artifact('dispositions.json'), 'dispositions.json', original);
  const disproved = new Set(JSON.parse(result.report.vars?.disproved_ids ?? '[]'));
  const counts = { fixed:0, 'already-fixed':0, disproved:0, deferred:0 };
  const lines = ['| ID | Severity | Disposition | Commit | Evidence |', '| --- | --- | --- | --- | --- |'];
  const cell = value => value.trim().replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&')
    .replace(/</g, '&lt;').replace(/@/g, '&#64;');
  for (const [id, {severity}] of original) {
    const decision = decisions.get(id).status;
    const {status, commit, evidence} = rows.get(id);
    // The reporter may describe a decision, but only verification can disprove an active finding.
    const expected = decision === 'active' ? (disproved.delete(id) ? 'disproved' : 'fixed') : decision;
    if (status !== expected) throw Error('Disposition disagrees with triage or verification for ' + id);
    if (status === 'fixed' || status === 'already-fixed') {
      if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
          (status === 'fixed' && commit === source)) throw Error('Expected a full fixing commit for ' + id);
      if (!local) {
        if (status === 'fixed') git('merge-base', '--is-ancestor', source, commit);
        git('merge-base', '--is-ancestor', commit, status === 'fixed' ? sha : source);
      }
    } else if (commit !== undefined) throw Error('Unexpected commit for ' + id);
    counts[status]++;
    lines.push('| ' + [cell(id), severity, status, commit || '-', cell(evidence)].join(' | ') + ' |');
  }
  if (disproved.size) throw Error('Unexpected disproved IDs from verification');
  const summary = Object.entries(counts).map(([status, count]) => count + ' ' + status).join(', ');
  const body = summary + '\n\n' + lines.join('\n');
  const file = join(dir, 'dispositions.md');
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, body + '\n', { flag:'wx', mode:0o600 });
  renameSync(tmp, file);
  return body;
}

function delivery() {
  const run = JSON.parse(readFileSync(join(dirname(dir), 'run.json'), 'utf8'));
  const last = id => run.history.findLast(s => s.stepId === id && s.status === 'succeeded');
  const pinned = artifact('delivery.json');
  if (run.id !== process.env.WF_RUN_ID || hash(pinned) !== last('prepare')?.report?.vars?.delivery_digest) {
    throw Error('Delivery inputs changed after setup');
  }
  const plan = JSON.parse(pinned);
  const { mode, publish, branch, base_branch: base, source_sha: source, pr_url: url } = plan;
  const fixes = mode === 'fixes';
  const local = publish === 'local' || run.variables.delivery === 'local';
  if (run.variables.mode === 'review' || mode === 'review' || (local && !fixes)) {
    return { delivery_status: 'local' };
  }
  if (run.variables.mode !== mode || (!local && (publish !== mode || !['feature', 'fixes'].includes(mode) ||
      !branch || !base || branch === base))) {
    throw Error('Invalid delivery destination');
  }

  // A zero-fix review still owes the original PR its dispositions, never a push.
  const report = last('report');
  const result = run.history[report?.from];
  const noFixes = fixes && ['draft','settled'].includes(result?.stepId) && result.report?.outcome === 'NONE';
  const sha = noFixes ? source : result?.report?.vars?.verified_sha;
  if (!sha || result.status !== 'succeeded' || (!noFixes && result.stepId !== 'checked')) {
    throw Error('Expected a clean, verified delivery branch or a zero-fix decision');
  }
  const body = fixes ? dispositions(run, result, source, sha, local) : artifact('pr-body.md').trim();
  if (local) return { delivery_status: 'local' };
  if (git('branch', '--show-current') !== plan.work_branch || git('rev-parse', 'HEAD') !== sha ||
      git('status', '--porcelain')) throw Error('Expected the clean, verified delivery branch');
  git('merge-base', '--is-ancestor', source, sha);
  if (!fixes && sha === source) throw Error('Feature has no changes to publish');

  const origin = git('remote', 'get-url', 'origin');
  if (hash(origin) !== plan.origin || git('remote', 'get-url', '--push', '--all', 'origin') !== origin) {
    throw Error('The origin or its push destination changed after setup');
  }
  const host = hosting(origin, api);
  const title = fixes ? '' : artifact('pr-title.txt').trim();
  if (!fixes && (/\r|\n|^[[(]?(?:draft|wip)\b/i.test(title) || body.split('\n').length >= 40 ||
      !/^## Why\s*$/m.test(body) || !/^## What changed\s*$/m.test(body) || !/^## Verification\s*$/m.test(body))) {
    throw Error('Expected a ready PR title and a short body with Why, What changed and Verification');
  }
  const ref = 'refs/heads/' + branch;
  const target = 'refs/heads/' + base;
  const refs = new Map(git('ls-remote', '--heads', 'origin', ref, target).split('\n')
    .map(line => line.split('\t').reverse()));
  if (!refs.has(target)) throw Error('The target branch disappeared from origin');
  const remoteHead = refs.get(ref);
  if (remoteHead !== sha && remoteHead !== (fixes ? source : undefined)) {
    throw Error('The source branch moved. Reconcile the new tip and verify again before publishing.');
  }
  // Preflight before touching Git. A retry after a lost response can already have a branch or PR.
  const prior = fixes ? host.fixes(url, branch, base) : host.feature(branch, base);
  if (prior && prior.sha !== remoteHead) throw Error('The request and remote branch disagree. Check the head and retry.');
  if (remoteHead !== sha) git('push', '--no-follow-tags', '--recurse-submodules=no', 'origin', sha + ':' + ref);

  if (!fixes) {
    const saved = host.saveFeature(branch, base, title, body, sha);
    return { delivery_status: 'published', pr_url: saved.url, delivered_sha: sha };
  }
  const saved = host.fixes(url, branch, base);
  if (saved.sha !== sha) throw Error('The PR does not show the verified commit yet. Retry delivery after it updates.');
  const marker = '<!-- rails-review-loop-' + run.id + ' -->';
  host.comment(url, body + '\n\n' + marker, marker);
  return { delivery_status: 'commented', pr_url: saved.url, delivered_sha: sha };
}

try {
  const result = delivery();
  console.log(result.pr_url ? 'Delivered ' + result.delivered_sha + ' to ' + result.pr_url : 'Results kept local.');
  console.log('VARS: ' + JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
