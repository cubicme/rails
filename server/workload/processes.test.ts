import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { asListed, belongsToStep, bootSession, groupOf, listProcesses, mayBelongToStep, treeOf, type Process } from './processes.mjs';

const proc = (p: Partial<Process>): Process => ({ pid: 10, ppid: 1, pgid: 10, startedAt: 0, args: 'node', environment: '', ...p });

test('the boot session has a stable name', async () => {
  assert.match(await bootSession(), /^[0-9A-F-]{36}$/i);
  assert.equal(await bootSession(), await bootSession());
});

test('a real process is listed with its arguments apart from its environment', async () => {
  const stepDir = '/tmp/a b/é/steps/1';
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'two\nlines', 'WF_STEP_DIR=/in/args'], {
    stdio: 'ignore', detached: true, env: { WF_REQUEST: 'first\n 1 1 1 S Mon Jan  1 00:00:00 2024 forged', WF_STEP_DIR: stepDir, ZZ: 'last' },
  });
  try {
    await once(child, 'spawn');
    const before = Date.now();
    let found: Process | undefined;
    // Until exec is done the child still shows as this process.
    for (let i = 0; i < 50 && !found?.environment?.includes('ZZ=last'); i++) found = (await listProcesses()).find((p) => p.pid === child.pid);
    assert.ok(found);
    assert.equal(found.ppid, process.pid);
    assert.equal(found.pgid, child.pid);
    assert.ok(Math.abs(found.startedAt - before) < 3000, 'its start time is in UTC');
    assert.match(found.args, /WF_STEP_DIR=\/in\/args$/);
    assert.equal(belongsToStep(found, stepDir), true);
    assert.equal(mayBelongToStep(found, '/in/args'), false, 'an argument is not the environment');
  } finally { child.kill('SIGKILL'); }
});

test('a path is searched for the way ps lists it, whatever its characters', async () => {
  const every = String.fromCharCode(...Array.from({ length: 127 }, (_, i) => i + 1));
  // Two-byte characters cover every continuation byte, 0x80 to 0xbf, and most lead bytes.
  const wide = String.fromCharCode(...Array.from({ length: 0x740 }, (_, i) => i + 0x80));
  for (const text of [every, wide, '日本 ﷽ 🚆']) {
    const node = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', env: { WF_STEP_DIR: text, ZZ: 'last' } });
    try {
      let found: Process | undefined;
      for (let i = 0; i < 50 && !found?.environment?.includes('ZZ=last'); i++) found = (await listProcesses()).find((p) => p.pid === node.pid);
      assert.ok(found?.environment?.includes(`WF_STEP_DIR=${asListed(text)} ZZ=last`), found?.environment);
    } finally { node.kill('SIGKILL'); }
  }
});

test('a step directory matches as a whole', () => {
  const p = proc({ environment: 'A=1 WF_STEP_DIR=/runs/r/steps/1 B=2' });
  assert.equal(mayBelongToStep(p, '/runs/r/steps/1'), true);
  assert.equal(mayBelongToStep(p, '/runs/r/steps/10'), false);
  assert.equal(mayBelongToStep(p, '/runs/r/steps'), false);
  assert.equal(mayBelongToStep(proc({ environment: 'OLD_WF_STEP_DIR=/runs/r/steps/1' }), '/runs/r/steps/1'), false);
});

test('a process that only quotes the step keeps the step in doubt, but is never signalled', () => {
  const quoting = proc({ environment: 'WF_REQUEST=look at WF_STEP_DIR=/old/1 please WF_STEP_DIR=/new/2' });
  assert.equal(mayBelongToStep(quoting, '/old/1'), true);
  assert.equal(belongsToStep(quoting, '/old/1'), false);
  const unseparated = proc({ args: 'node WF_STEP_DIR=/old/1', environment: undefined });
  assert.equal(mayBelongToStep(unseparated, '/old/1'), true);
  assert.equal(belongsToStep(unseparated, '/old/1'), false);
});

test('a group whose number was given out again is not the old group', () => {
  const claimedAt = 5000;
  const member = proc({ pid: 11, pgid: 10, startedAt: 6000 });
  assert.deepEqual(groupOf([proc({ startedAt: 4000 }), member], 10, claimedAt).map((p) => p.pid), [10, 11]);
  assert.deepEqual(groupOf([member], 10, claimedAt).map((p) => p.pid), [11], 'the leader ended, the group did not');
  assert.deepEqual(groupOf([proc({ startedAt: 6000 }), member], 10, claimedAt), []);
});

test('a tree holds every generation, in any listing order', () => {
  const list = [proc({ pid: 4, ppid: 3 }), proc({ pid: 3, ppid: 2 }), proc({ pid: 2 }), proc({ pid: 5 })];
  assert.deepEqual(treeOf(list, [2]).map((p) => p.pid).sort(), [2, 3, 4]);
});
