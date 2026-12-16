import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { asListed, bootSession, listProcesses, MARK, markOf, mentionsStep, treeOf, workOf, type Process } from './processes.mjs';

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
    assert.equal(mentionsStep(found, stepDir), true);
    assert.equal(mentionsStep(found, '/in/args'), false, 'an argument is not the environment');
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
  assert.equal(mentionsStep(p, '/runs/r/steps/1'), true);
  assert.equal(mentionsStep(p, '/runs/r/steps/10'), false);
  assert.equal(mentionsStep(p, '/runs/r/steps'), false);
  assert.equal(mentionsStep(proc({ environment: 'OLD_WF_STEP_DIR=/runs/r/steps/1' }), '/runs/r/steps/1'), false);
});

const SECRET = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const sorted = (processes: Process[], known: number[] = [], suspect: number[] = []) => {
  const work = workOf(processes, { leader: 10, claimedAt: 5000, mark: markOf(SECRET), stepDir: '/runs/1' }, (p) => known.includes(p.pid), (p) => suspect.includes(p.pid));
  const pids = (list: Process[]) => list.map((p) => p.pid);
  return {
    supervisor: work.supervisor?.pid, targets: pids(work.targets), detached: pids(work.detached), unproven: pids(work.unproven), orphans: pids(work.orphans), mentions: pids(work.mentions),
  };
};
const NONE = { supervisor: undefined, targets: [], detached: [], unproven: [], orphans: [], mentions: [] };
const other = (environment: string | undefined, args = 'node') => proc({ pid: 20, pgid: 20, environment, args });

test('only the mark proves that a process belongs to the attempt, never a quoted path', () => {
  assert.deepEqual(sorted([other(`A=1 ${MARK}=${SECRET} B=2`)]), { ...NONE, detached: [20] });
  assert.deepEqual(sorted([proc({ pid: 20, environment: `A=1 ${MARK}=${SECRET} B=2` })]), { ...NONE, targets: [20] }, 'in the group of the attempt');
  assert.deepEqual(sorted([other('WF_REQUEST=look at WF_STEP_DIR=/runs/1 please')]), { ...NONE, mentions: [20] });
  assert.deepEqual(sorted([other('WF_STEP_DIR=/runs/1')]), { ...NONE, mentions: [20] });
  assert.deepEqual(sorted([other(`WF_REQUEST=had ${MARK}=${SECRET} set ${MARK}=${OTHER}`)]), { ...NONE, mentions: [20] }, 'a step that quotes the mark has its own');
  assert.deepEqual(sorted([other(undefined, `node ${MARK}=${SECRET}`)]), { ...NONE, mentions: [20] }, 'it could be an argument');
  assert.deepEqual(sorted([other(`WF_REQUEST=WF_STEP_DIR=/runs/1 ${MARK}=${OTHER}`)]), NONE, 'it works for another attempt');
  assert.deepEqual(sorted([other(`WF_REQUEST=the claim says ${MARK}=${markOf(SECRET)}`)]), NONE, 'our files do not hold the mark');
});

test('a group proves it only while its supervisor leads it', () => {
  const leader = proc({ startedAt: 4000 }), member = proc({ pid: 11, startedAt: 6000 }), child = proc({ pid: 12, ppid: 11, pgid: 12 });
  assert.deepEqual(sorted([leader, member, child]), { ...NONE, supervisor: 10, targets: [11], detached: [12] }, 'a child that left the group may serve others');
  assert.deepEqual(sorted([member]), { ...NONE, orphans: [11] }, 'its number could have been given out twice since');
  assert.deepEqual(sorted([proc({ startedAt: 6000 }), member]), NONE, 'it was given out again, so the old group has ended');
  assert.deepEqual(sorted([proc({ pid: 13, environment: `${MARK}=${SECRET}` }), member]), { ...NONE, targets: [13], orphans: [11] });
});

test('a lock holder may be signalled only with proof of origin and while it stays in the group', () => {
  const inherited = proc({ pid: 11 }), outside = proc({ pid: 12, pgid: 12 }), stranger = proc({ pid: 13, pgid: 13 }), below = proc({ pid: 14, ppid: 13, pgid: 13 });
  assert.deepEqual(sorted([inherited, outside], [11, 12]), { ...NONE, targets: [11], detached: [12] });
  assert.deepEqual(sorted([stranger, below], [], [13]), { ...NONE, unproven: [13, 14] }, 'a later locker, and what it started');
  assert.deepEqual(sorted([proc({ pid: 15 })], [], [15]), { ...NONE, unproven: [15] }, 'in the group, but without the position of the original');
});

test('a tree holds every generation, in any listing order', () => {
  const list = [proc({ pid: 4, ppid: 3 }), proc({ pid: 3, ppid: 2 }), proc({ pid: 2 }), proc({ pid: 5 })];
  assert.deepEqual(treeOf(list, [2]).map((p) => p.pid).sort(), [2, 3, 4]);
});
