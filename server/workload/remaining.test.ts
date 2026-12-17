import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { tick } from './attemptProtocol.mjs';
import { isUnchanged, listProcesses, type Process } from './processes.mjs';
import { judge, signalTarget } from './remaining.mjs';

const proc: Process = { pid: 10, ppid: 1, pgid: 10, startedAt: 0, args: 'node' };
const NOTHING = { supervisor: undefined, targets: [], detached: [], unproven: [], orphans: [], mentions: [] };
const LOCKS = ['free', 'held', 'missing', 'own'] as const;

test('only a lock that answers "free" ends an attempt, and only when no process shows otherwise', () => {
  assert.deepEqual(LOCKS.map((lock) => judge({ work: NOTHING, lock }).kind), ['over', 'remains', 'unprovable', 'remains']);
  for (const lock of LOCKS) {
    for (const part of ['targets', 'detached', 'unproven'] as const) assert.equal(judge({ work: { ...NOTHING, [part]: [proc] }, lock }).kind, 'remains', `${part}, ${lock}`);
    assert.equal(judge({ work: NOTHING, unseen: [{ pid: 10 }], lock }).kind, 'remains');
  }
  assert.equal(judge({ work: { ...NOTHING, orphans: [proc] }, lock: 'free' }).kind, 'remains');
  assert.equal(judge({ work: { ...NOTHING, mentions: [proc] }, lock: 'free' }).kind, 'suspected');
  assert.equal(judge({ work: { ...NOTHING, mentions: [proc] }, lock: 'missing' }).kind, 'suspected');
});

test('a process is unchanged only with the same start and in the same group', async () => {
  const self = (await listProcesses()).find((p) => p.pid === process.pid)!;
  assert.equal(await isUnchanged(self), true);
  assert.equal(await isUnchanged({ ...self, startedAt: self.startedAt - 1000 }), false, 'the PID was given out again');
  assert.equal(await isUnchanged({ ...self, pgid: self.pgid + 1 }), false, 'it left the group');
  assert.equal(await isUnchanged({ ...self, pid: 99_999_999 }).catch(() => 'refused'), 'refused', 'a PID that ps does not take is no answer');
});

test('a target is signalled only after it was asked again, and the moment of the send is taken in between', async () => {
  const sent: string[] = [];
  let checked = 0, answered = 0;
  const returned = new Map<string, number>();
  const send = (isUnchanged: () => Promise<boolean>, accepts = (_name: string) => true) =>
    signalTarget(proc, ['SIGTERM', 'SIGHUP'], {
      isUnchanged: async () => { const same = await isUnchanged(); await sleep(5); checked = tick(); return same; },
      signal: async (pid, name) => { sent.push(`${pid} ${name}`); answered ||= tick(); await sleep(5); returned.set(name, tick()); return accepts(name); },
    });
  assert.deepEqual(await send(async () => false), {});
  const failed = await send(async () => { throw new Error('ps failed'); });
  assert.equal(failed.sent, undefined);
  assert.match(failed.why ?? '', /process 10 is not stopped.*ps failed/);
  assert.deepEqual(sent, []);
  const both = await send(async () => true);
  assert.ok(both.sent !== undefined && both.sent >= checked && both.sent <= answered, 'the first of the two, at its call');
  assert.deepEqual(sent, ['10 SIGTERM', '10 SIGHUP']);
  const second = await send(async () => true, (name) => name === 'SIGHUP');
  // Taken before the accepted call, so after the refused one returned. A timer of 5 ms can end a little early on the
  // clock of tick(), so the gap itself is no measure.
  assert.ok(second.sent !== undefined && second.sent >= returned.get('SIGTERM')! && second.sent > checked, 'the one that was accepted, not the refused one before it');
  assert.deepEqual(await send(async () => true, () => false), {});
});
