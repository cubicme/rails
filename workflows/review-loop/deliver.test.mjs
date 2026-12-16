import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from './build.mjs';

const script = build().steps.find(s => s.id === 'deliver').script;
const hash = text => createHash('sha256').update(text).digest('hex');
const source = 'a'.repeat(40), head = 'b'.repeat(40), other = 'c'.repeat(40);
const origin = 'git@github.com:org/repo.git';
const url = 'https://github.com/org/repo/pull/4';

// Exercise the embedded script on failures and retries. Only these two fake commands
// can observe Git or hosting state. The engine integration covers real Git transfers.
function fixture(t, mode = 'feature', noFixes = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const dir = join(cwd, 'artifacts');
  mkdirSync(dir);
  const write = (name, text) => writeFileSync(join(dir, name), text);
  const id = randomUUID();
  const sha = noFixes ? source : head;
  const plan = {mode, publish:mode, work_branch:'local', branch:'topic', base_branch:'main',
    origin:hash(origin), source_sha:source, pr_url:mode === 'fixes' ? url : ''};
  const step = (stepId, report) => ({stepId, status:'succeeded', report});
  const run = {id, variables:{mode, delivery:'auto'}, history:[
    step('prepare', {vars:{delivery_digest:hash(JSON.stringify(plan))}}),
    noFixes ? step('draft', {outcome:'NONE'}) : step('checked', {vars:{verified_sha:sha}}),
    {...step('report', {}), from:1},
  ]};
  write('delivery.json', JSON.stringify(plan));
  write('pr-title.txt', 'feat(api): support batching');
  write('pr-body.md', '## Why\nEfficiency\n## What changed\nBatching\n## Verification\nAPI test.');
  write('dispositions.md', 'One finding disproven.');
  write('calls', '');
  const ref = {repo:{full_name:'org/repo'}};
  const pr = {number:4, html_url:url, state:'open', head:{...ref, ref:'topic', sha}, base:{...ref, ref:'main'}};
  writeFileSync(join(cwd, 'git'), `#!/bin/sh
echo "git $*" >> artifacts/calls
case "$1" in
  branch) echo local ;;
  rev-parse) echo "$TIP" ;;
  status) echo "$DIRTY" ;;
  merge-base) exit 0 ;;
  remote) if [ "$3" = --push ]; then echo "$PUSH_URL"; else echo "$ORIGIN"; fi ;;
  ls-remote) printf '%s\\trefs/heads/main\\n%s\\trefs/heads/topic\\n' "$SOURCE" "$REMOTE" ;;
  *) exit 2 ;;
esac
`, {mode:0o755});
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
echo "gh $5 $6" >> artifacts/calls
case "$5 $6" in
  'GET /repos/org/repo/pulls/4') echo "$PR" ;;
  'GET /repos/org/repo/issues/4/comments?'*) if [ -f note ]; then printf '[%s]' "$(cat note)"; else echo '[]'; fi ;;
  'POST /repos/org/repo/issues/4/comments') cat > note; exit 1 ;;
  *) exit 2 ;;
esac
`, {mode:0o755});
  function deliver(env = {}, error) {
    write('../run.json', JSON.stringify(run));
    const result = spawnSync('bash', ['-c', script], {cwd, encoding:'utf8', env:{
      PATH:cwd + ':' + process.env.PATH, WF_ARTIFACTS_DIR:dir, WF_RUN_ID:id,
      ORIGIN:origin, PUSH_URL:origin, TIP:sha, SOURCE:source, REMOTE:sha, PR:JSON.stringify(pr), ...env,
    }});
    if (error) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, error);
    } else {
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.match(/^VARS: (.+)$/m)[1]);
    }
  }
  return {deliver, run, write, calls:() => readFileSync(join(dir, 'calls'), 'utf8')};
}

test('local preference and review mode preclude all Git and hosting activity at delivery', t => {
  const {run, deliver, calls} = fixture(t);
  run.variables.delivery = 'local';
  assert.equal(deliver().delivery_status, 'local');
  run.variables = {mode:'review', delivery:'auto'};
  assert.equal(deliver().delivery_status, 'local');
  assert.equal(calls(), '');
});

test('drift, unverified commits and invalid PR text stop before publication', t => {
  const {deliver, run, write, calls} = fixture(t);
  deliver({TIP:other}, /clean, verified/);
  deliver({DIRTY:'M changed'}, /clean, verified/);
  deliver({PUSH_URL:origin + '.other'}, /push destination/);
  deliver({ORIGIN:origin + '.other'}, /origin/);
  deliver({REMOTE:other}, /branch moved/);
  run.history[1].status = 'failed';
  deliver({}, /clean, verified/);
  run.history[1].status = 'succeeded';
  write('pr-title.txt', '[Draft] feat(api): batching');
  deliver({}, /ready PR title/);
  write('delivery.json', '{}');
  deliver({}, /inputs changed/);
  assert.doesNotMatch(calls(), /git push|gh /);
});

test('zero fixes comment on the original PR once even if the response is lost', t => {
  const {deliver, calls} = fixture(t, 'fixes', true);
  deliver({REMOTE:other}, /branch moved/);
  deliver({}, /gh api POST failed/);
  assert.deepEqual(deliver(), {delivery_status:'commented', pr_url:url, delivered_sha:source});
  assert.equal(calls().match(/gh POST/g).length, 1);
  assert.doesNotMatch(calls(), /git push/);
});
