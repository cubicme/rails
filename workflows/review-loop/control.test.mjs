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
