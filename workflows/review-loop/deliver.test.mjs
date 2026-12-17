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
function fixture(t, mode = 'feature', noFixes = false, deliveryScript = script) {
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
  const setup = {delivery_digest:hash(JSON.stringify(plan))};
  const history = [step('prepare', {vars:setup})];
  const rows = [];
  if (mode === 'fixes') {
    const findings = [{id:'F1', severity:'important'}, {id:'F2', severity:'minor'}];
    const triage = [{id:'F1', status:noFixes ? 'disproved' : 'active', evidence:'probe'},
      {id:'F2', status:'deferred', evidence:'below scope'}];
    rows.push(triage[1], noFixes ? triage[0] : {id:'F1',status:'fixed',commit:head,evidence:'test | passed'});
    if (noFixes) {
      findings.push({id:'F3', severity:'blocking'});
      triage.push({id:'F3', status:'already-fixed', evidence:'regression passed'});
      rows.push({...triage[2], commit:source});
      history.push(step('draft', {outcome:'CHALLENGE'}), step('settle', {}));
    }
    setup.findings_digest = hash(JSON.stringify(findings));
    history.push(step(noFixes ? 'settled' : 'draft', {
      outcome:noFixes ? 'NONE' : 'READY', vars:{triage_digest:hash(JSON.stringify(triage))},
    }));
    write('findings.json', JSON.stringify(findings));
    write('triage.json', JSON.stringify(triage));
    write('dispositions.json', JSON.stringify(rows));
  }
  if (!noFixes) history.push(step('checked', {vars:{verified_sha:sha}}));
  history.push({...step('report', {}), from:history.length - 1});
  const run = {id, variables:{mode, delivery:'auto'}, history};
  write('delivery.json', JSON.stringify(plan));
  write('pr-title.txt', 'feat(api): support batching');
  write('pr-body.md', '## Why\nEfficiency\n## What changed\nBatching\n## Verification\nAPI test.');
  write('dispositions.md', 'Unvalidated prose must never be posted');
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
  'GET /repos/org/repo/pulls?'*) echo '[]' ;;
  'POST /repos/org/repo/pulls') cat > feature; echo "$PR" ;;
  'GET /repos/org/repo/pulls/4') echo "$PR" ;;
  'GET /repos/org/repo/issues/4/comments?'*) if [ -f note ]; then printf '[%s]' "$(cat note)"; else echo '[]'; fi ;;
  'POST /repos/org/repo/issues/4/comments') cat > note; exit 1 ;;
  *) exit 2 ;;
esac
`, {mode:0o755});
  function deliver(env = {}, error) {
    write('../run.json', JSON.stringify(run));
    const result = spawnSync('bash', ['-c', deliveryScript], {cwd, encoding:'utf8', env:{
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
  const read = name => readFileSync(join(dir, name), 'utf8');
  return {deliver, run, rows, read, write, calls:() => read('calls')};
}

test('Master Loop III carries the verified handoff into feature PRs and fix dispositions', async t => {
  const {build} = await import('../master-loop-iii/build.mjs');
  const deliverScript = build().steps.find(s => s.id === 'deliver').script;
  const note = 'Unverified checks for the release owner — A7 (after upload)';
  for (const mode of ['feature','fixes']) {
    const {deliver,run,read,calls} = fixture(t,mode,false,deliverScript);
    run.history.find(s => s.stepId === 'checked').report.vars.verification_note = note;
    if (mode === 'fixes') {
      run.variables.delivery = 'local';
      deliver();
      assert.ok(read('dispositions.md').endsWith(note + '\n'));
    } else {
      assert.equal(deliver().pr_url,url);
      assert.equal(JSON.parse(read('../feature')).body,read('pr-body.md') + '\n\n' + note);
    }
    assert.doesNotMatch(calls(), /git push/);
  }
});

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
  const {deliver, calls, read} = fixture(t, 'fixes', true);
  deliver({REMOTE:other}, /branch moved/);
  deliver({}, /gh api POST failed/);
  assert.deepEqual(deliver(), {delivery_status:'commented', pr_url:url, delivered_sha:source});
  assert.equal(calls().match(/gh POST/g).length, 1);
  assert.doesNotMatch(calls(), /git push/);
  const table = read('dispositions.md');
  assert.match(table, /^0 fixed, 1 already-fixed, 1 disproved, 1 deferred/);
  assert.deepEqual(table.trim().split('\n').slice(4), [
    '| F1 | important | disproved | - | probe |',
    '| F2 | minor | deferred | - | below scope |',
    '| F3 | blocking | already-fixed | ' + source + ' | regression passed |',
  ]);
  assert.ok(JSON.parse(read('../note')).body.startsWith(table));
});

test('incomplete or reversed dispositions stop before a push or comment, including a zero-fix dismissal', t => {
  const {deliver, rows, write, calls} = fixture(t, 'fixes', true);
  for (const [bad, error] of [
    [rows.slice(1), /Missing finding/], [[...rows, rows[0]], /unique/],
    [[{...rows[0], status:'disproved'}, ...rows.slice(1)], /disagrees/],
    [[...rows.slice(0,2), {...rows[2], commit:'abc'}], /full fixing commit/],
  ]) {
    write('dispositions.json', JSON.stringify(bad));
    deliver({}, error);
  }
  write('triage.json', JSON.stringify(rows));
  deliver({}, /changed accepted triage/);
  write('findings.json', '[]');
  deliver({}, /findings changed/);
  assert.doesNotMatch(calls(), /git push|gh /);
});

test('only the verifier can disprove an active finding and local delivery still produces the table', t => {
  const {deliver, run, write, read, rows, calls} = fixture(t, 'fixes');
  run.variables.delivery = 'local';
  assert.deepEqual(deliver(), {delivery_status:'local'});
  assert.ok(read('dispositions.md').includes('| F1 | important | fixed | ' + head + ' | test \\| passed |'));
  write('dispositions.json', JSON.stringify([rows[0], {id:'F1',status:'disproved',evidence:'negative control'}]));
  deliver({}, /disagrees/);
  run.history.find(s => s.stepId === 'checked').report.vars.disproved_ids = '["F1"]';
  assert.deepEqual(deliver(), {delivery_status:'local'});
  assert.match(read('dispositions.md'), /disproved .*negative control/);
  write('dispositions.json', JSON.stringify(rows));
  deliver({}, /disagrees/);
  assert.equal(calls(), '');
});
