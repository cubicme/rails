import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = readFileSync(new URL('./control.mjs', import.meta.url), 'utf8');

// Exercise the embedded script via stdin, including how Rails carries string variables forward.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  const vars = { phase: 'plan', units: '3', pending_ends: '2,3' };
  for (const name of ['brief', 'unit-1', 'unit-2', 'unit-3']) write(name + '.md', name);
  function run(action, error) {
    const env = { PATH: process.env.PATH, WF_ARTIFACTS_DIR: dir, WF_CWD: process.cwd() };
    for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
    const result = spawnSync(process.execPath, ['--input-type=module', '-', action],
      { input: script, env, cwd: dir, encoding: 'utf8' });
    if (error) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, error);
      assert.equal(result.stdout, '');
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const [, json, outcome] = result.stdout.match(/^VARS: (.+)\nOUTCOME: (\w+)\n$/);
    const updates = JSON.parse(json);
    for (const value of Object.values(updates)) assert.equal(typeof value, 'string');
    Object.assign(vars, updates);
    return outcome;
  }
  return { vars, run, write, dir };
}

test('next covers each unit in order, resets the plan check and reaches whole verification', t => {
  const { vars, run } = fixture(t);
  assert.equal(run('next'), 'MORE');
  assert.equal(vars.batch_base, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.deepEqual([vars.batch, vars.batch_first, vars.batch_last, vars.pending_ends], ['1', '1', '2', '3']);
  run('next', /Missing plan check/);
  vars.plan_check = 'adjust';
  assert.equal(run('next'), 'MORE');
  assert.deepEqual([vars.batch, vars.batch_first, vars.batch_last, vars.pending_ends], ['2', '3', '3', '']);
  run('next', /Missing plan check/);
  vars.plan_check = 'keep';
  assert.equal(run('next'), 'DONE');
  assert.equal(vars.phase, 'whole');
});

test('next rejects missing units, malformed boundaries and empty cards', t => {
  const { vars, run, write } = fixture(t);
  for (const ends of ['2,2,3', '2', '2,1,3', '1,0,3', '1,2,4']) {
    vars.pending_ends = ends;
    run('next', /[Bb]atch end/);
  }
  vars.pending_ends = vars.units = '4';
  run('next', /unit-4.md/);
  write('unit-4.md', '  ');
  run('next', /Empty unit-4/);
});

const open = {
  id: 'duplicate-work', outcome: 'Resume repeats completed work', status: 'open',
  evidence: 'A completed before the restart and ran twice', directive: 'Preserve the recorded completion'
};
const risk = { id: 'slow-start', outcome: 'Startup delay', status: 'risk', evidence: 'One extra read' };
const fixed = { ...open, status: 'fixed', evidence: 'Restart probe ran A once' };
const verdict = (...issues) => ({
  decision: issues.some(i => i.status === 'open') ? 'rework' : 'accept', plan_check: 'keep', issues
});

function review(t) {
  const f = fixture(t);
  assert.equal(f.run('next'), 'MORE');
  f.vars.lap = '1';
  f.ledger = () => JSON.parse(readFileSync(f.vars.ledger, 'utf8'));
  return f;
}

test('the reviewer must explicitly decide a raised concern and a changed plan gets a panel', t => {
  const { run, write, ledger, vars } = review(t);
  write('concerns-1.json', [{ id: open.id, outcome: open.outcome, evidence: open.evidence }]);
  write('verdict-1.json', verdict());
  run('route', /Missing resolution for duplicate-work/);
  write('verdict-1.json', verdict({ ...open, status:'risk' }));
  run('route', /Cannot defer/);
  write('verdict-1.json', { ...verdict(open), plan_check:'adjust' });
  assert.equal(run('route'), 'REWORK');
  assert.equal(vars.contested, 'yes');
  assert.equal(ledger().reviews[0].concerns[0].evidence, open.evidence);
});

test('repeated outcome escalates once even if renamed, final review binds the next correction', t => {
  const { vars, run, write, ledger } = review(t);
  write('verdict-1.json', verdict(open, risk));
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK'); // replay after restart
  assert.equal(ledger().reviews.length, 1);
  write('verdict-1.json', verdict());
  run('route', /Already recorded/);
  vars.lap = '2';
  write('verdict-2.json', verdict({ ...open, id: 'renamed', outcome: ' RESUME  repeats completed work ' }));
  assert.equal(run('route'), 'OPINION');
  assert.equal(run('route'), 'OPINION');
  assert.equal(vars.dispute_ids, open.id);
  vars.lap = '3';
  write('verdict-3.json', verdict(open));
  run('route', /out of sequence/);
  vars.lap = vars.opinion_lap = '2';
  write('verdict-2-final.json', verdict(open));
  run('route', /opinion-2.md/);
  write('opinion-2.md', 'Replay is unsafe. Apply the recorded completion.');
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK');
  assert.equal(ledger().issues[0].binding, true);
  vars.lap = '3';
  run('route', /Binding decision.*duplicate-work.*verdict-3.json/);
  assert.equal(ledger().reviews.length, 3);
  write('verdict-3.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues.find(i => i.id === risk.id).status, 'risk');
  assert.equal(run('next'), 'MORE');
  vars.lap = '4';
  write('verdict-4.json', verdict({ ...risk, status: 'fixed', evidence: 'Cached result' }));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues.find(i => i.id === risk.id).status, 'fixed');
  assert.equal(run('next'), 'DONE');
});

test('whole-change review can reject a dispute after independent advice and verify again', t => {
  const { vars, run, write } = review(t);
  Object.assign(vars, { phase: 'whole', batch_last: '3', pending_ends: '' });
  write('verdict-1.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  write('verdict-2.json', verdict({ ...open, outcome: 'Step ran twice' }));
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '2';
  write('opinion-2.md', 'The trace covers two different run IDs.');
  write('verdict-2-final.json', verdict({ ...open, status: 'rejected', evidence: 'Different run IDs' }));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(vars.dispute_ids, '');
  assert.equal(run('next'), 'DONE');
});

test('required work cannot disappear, become a risk, or pass without a resolution', t => {
  const { vars, run, write } = review(t);
  write('verdict-1.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  for (const [bad, message] of [
    [verdict(), /Missing resolution/],
    [verdict({ ...open, status: 'risk' }), /Cannot defer/],
    [verdict({ ...open, status: 'deferred' }), /Invalid status/],
    [verdict({ ...open, directive: '' }), /Missing directive/],
    [verdict({ ...fixed, evidence: ' ' }), /Missing outcome or evidence/],
    [verdict(fixed, fixed), /Duplicate issue/],
    [{ ...verdict(open), decision: 'accept' }, /Decision must match/],
    [{ ...verdict(fixed), decision: 'rework' }, /Decision must match/]
  ]) {
    write('verdict-2.json', bad);
    run('route', message);
  }
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
});

test('review may regroup remaining units only and must record a plan adjustment', t => {
  const { vars, run, write } = fixture(t);
  Object.assign(vars, { pending_ends: '1,3', lap: '1' });
  assert.equal(run('next'), 'MORE');
  write('verdict-1.json', { ...verdict(), pending_ends: '2,3' });
  run('route', /requires adjust/);
  for (const invalid of ['1,3', '2,4', '2']) {
    write('verdict-1.json', { ...verdict(), plan_check: 'adjust', pending_ends: invalid });
    run('route', /Batch ends/);
  }
  write('verdict-1.json', { ...verdict(), plan_check: 'adjust', pending_ends: '2,3' });
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(run('next'), 'MORE');
  assert.deepEqual([vars.batch_first, vars.batch_last, vars.pending_ends], ['2', '2', '3']);
});

function whole(t) {
  const f = review(t);
  Object.assign(f.vars, { phase: 'whole', batch_last: '3', pending_ends: '' });
  f.write('verdict-1.json', verdict());
  assert.equal(f.run('route'), 'ACCEPT');
  f.repair = (lap, overrides = {}) => {
    f.vars.lap = String(lap);
    f.vars.directive = `repair-${lap - 1}.json`;
    const { id, outcome, evidence, directive } = open;
    f.write(f.vars.directive, { issues: [{ id, outcome, evidence, directive, ...overrides }] });
  };
  return f;
}

test('two external rejections across accepted repairs force an opinion and a binding decision', t => {
  const { vars, repair, write, run, ledger } = whole(t);
  repair(2);
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 1);
  repair(3, { id: 'repeated-write', outcome: 'RESUME repeats completed work' });
  write('verdict-3.json', verdict({ ...fixed, id: 'repeated-write', status: 'rejected' }));
  assert.equal(run('route'), 'OPINION');
  assert.equal(vars.dispute_ids, open.id);
  assert.equal(run('route'), 'OPINION');
  assert.equal(ledger().reviews.at(-1).repair.issues[0].directive, open.directive);
  vars.opinion_lap = '3';
  write('opinion-3.md', 'The restart repeated completed work.');
  write('verdict-3-final.json', verdict());
  run('route', /Missing resolution/);
  write('verdict-3-final.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '4'; // The stale directive must not be counted again.
  write('verdict-4.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 2);
  repair(5);
  write('verdict-5.json', verdict(fixed));
  run('route', /Binding decision.*duplicate-work/);
});

test('an unrelated repair remains independent and an accepted final verdict also limits further repairs', t => {
  const { repair, write, run, vars } = whole(t);
  repair(2);
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  repair(3, { id: risk.id, outcome: risk.outcome });
  write('verdict-3.json', verdict({ ...risk, status: 'fixed' }));
  assert.equal(run('route'), 'ACCEPT');
  repair(4);
  write('verdict-4.json', verdict(fixed));
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '4';
  write('opinion-4.md', 'Both attempts used different input.');
  write('verdict-4-final.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  repair(5);
  write('verdict-5.json', verdict(fixed));
  run('route', /Binding decision.*duplicate-work/);
});

test('review explicitly resolves every external rejection and ignores old directives on rework', t => {
  const { vars, repair, run, write, ledger } = whole(t);
  repair(2, { directive: '' });
  write('verdict-2.json', verdict());
  run('route', /Missing directive/);
  repair(2);
  run('route', /Missing resolution/);
  write('verdict-2.json', verdict({ ...fixed, status: 'risk' }));
  run('route', /Cannot defer/);
  write('verdict-2.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '3';
  write('verdict-3.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 1);
});
