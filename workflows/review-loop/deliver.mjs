// Embedded after hosting.mjs. The agent writes prose. Only this step can publish.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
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

function delivery() {
  const run = JSON.parse(readFileSync(join(dirname(dir), 'run.json'), 'utf8'));
  const last = id => run.history.findLast(s => s.stepId === id && s.status === 'succeeded');
  const pinned = artifact('delivery.json');
  if (run.id !== process.env.WF_RUN_ID || hash(pinned) !== last('prepare')?.report?.vars?.delivery_digest) {
    throw Error('Delivery inputs changed after setup');
  }
  const plan = JSON.parse(pinned);
  const { mode, publish, branch, base_branch: base, source_sha: source, pr_url: url } = plan;
  if (publish === 'local' || run.variables.delivery === 'local' || run.variables.mode === 'review' || mode === 'review') {
    return { delivery_status: 'local' };
  }
  if (run.variables.mode !== mode || publish !== mode || !['feature', 'fixes'].includes(mode) || !branch || !base || branch === base) {
    throw Error('Invalid delivery destination');
  }

  // A zero-fix review still owes the original PR its dispositions, never a push.
  const fixes = mode === 'fixes';
  const report = last('report');
  const result = run.history[report?.from];
  const noFixes = fixes && ['draft','settled'].includes(result?.stepId) && result.report?.outcome === 'NONE';
  const sha = noFixes ? source : result?.report?.vars?.verified_sha;
  if (!sha || result.status !== 'succeeded' || (!noFixes && result.stepId !== 'checked') ||
      git('branch', '--show-current') !== plan.work_branch || git('rev-parse', 'HEAD') !== sha ||
      git('status', '--porcelain')) throw Error('Expected the clean, verified delivery branch');
  git('merge-base', '--is-ancestor', source, sha);
  if (!fixes && sha === source) throw Error('Feature has no changes to publish');

  const origin = git('remote', 'get-url', 'origin');
  if (hash(origin) !== plan.origin || git('remote', 'get-url', '--push', '--all', 'origin') !== origin) {
    throw Error('The origin or its push destination changed after setup');
  }
  const host = hosting(origin, api);
  const title = fixes ? '' : artifact('pr-title.txt').trim();
  const body = artifact(fixes ? 'dispositions.md' : 'pr-body.md').trim();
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
