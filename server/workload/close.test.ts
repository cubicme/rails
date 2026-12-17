// How the delivery is saved around typing, with a terminal and an attempt that the test plays. With real ones: execution.journey.test.ts.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Observation } from '../../shared/attempt';
import type { CloseDelivery } from '../../shared/close';
import type { TerminalAccess, TerminalHost } from '../interfaces';
import { attemptDir } from './attemptFiles';
import { createTurnCloser } from './close';

const T0 = Date.parse('2026-12-16T09:00:00.000Z');
const SERVER = { path: '/s', boot: 'b', pid: 7, startedAt: 1 };
const ALIVE: Observation = { kind: 'alive', claimedAt: new Date(T0).toISOString(), orphaned: false, pane: { id: '%3', pid: 42 } };

async function stage(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'close-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ref = { stepDir: path.join(root, '0'), attemptId: 'a1' };
  await mkdir(attemptDir(ref), { recursive: true });
  const typed: string[] = [];
  const s = {
    ref, typed, now: T0, seen: ALIVE as Observation, access: { kind: 'connected' } as TerminalAccess, located: async () => {},
    sendExit: (async (window) => { typed.push(window.pane); return { kind: 'sent' }; }) as TerminalHost['sendExit'],
    request: (id: string, attempt = 'a1', file = path.join(attemptDir(ref), 'close.json')) =>
      writeFile(file, JSON.stringify({ attempt, id, at: new Date(s.now).toISOString(), notBefore: new Date(s.now + 1000).toISOString() })),
    saved: (): CloseDelivery => JSON.parse(readFileSync(path.join(attemptDir(ref), 'close-delivery.json'), 'utf8')),
    closer: () => createTurnCloser({
      now: () => s.now, observe: async () => s.seen, terminalOf: async () => ({ kind: 'known', terminal: { server: SERVER, session: '$1' } }),
      host: {
        probe: async (server) => { assert.deepEqual(server, SERVER); return s.access; },
        locate: async (server, { id, pid }) => {
          await s.located();
          return { kind: 'found', window: { server, session: '$1', window: '@1', pane: id, panePid: pid } };
        },
        sendExit: (window) => s.sendExit(window),
      },
    }),
    close: (mayClose = true) => s.closer().closeTurn(ref, async () => mayClose),
  };
  return s;
}

test('without a request of this attempt nothing is typed', async (t) => {
  const s = await stage(t);
  await s.close();
  await s.request('r1', 'another');
  s.now += 5000;
  await s.close();
  assert.deepEqual([s.typed, await s.closer().closeOf(s.ref)], [[], undefined]);
});

test('it is typed once, in the pane of the claim, also when Rails restarts in between', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  await s.close();
  assert.deepEqual([s.typed, s.saved().state], [[], 'waiting']);
  for (let n = 0; n < 4; n++) { s.now += 20_000; await s.close(); }
  assert.deepEqual([s.typed, s.saved().state, s.saved().action], [['%3'], 'sent', 'exit-by-hand']);
  await s.request('r2');
  for (let n = 0; n < 3; n++) { s.now += 2_000; await s.close(); }
  assert.deepEqual(s.typed, ['%3', '%3'], 'another turn is closed again');
});

test('the intent is on disk before the keys; a crash between them is made up for later', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  let seen: CloseDelivery | undefined;
  s.sendExit = async () => { seen = s.saved(); return new Promise(() => {}); };
  void s.close();
  while (!seen) await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.state, 'sending');
  s.sendExit = async (window) => { s.typed.push(window.pane); return { kind: 'sent' }; };
  await s.close();
  assert.deepEqual(s.typed, [], 'the first keys can still arrive');
  s.now += 10_000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().state], [['%3'], 'sent']);
});

test('nothing is typed for a step that is to stop since, or that has ended', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  await s.close(false);
  s.now += 20_000;
  s.seen = { kind: 'completed', claimedAt: ALIVE.kind === 'alive' ? ALIVE.claimedAt : '', at: new Date(s.now).toISOString(), code: 0, stopped: false };
  await s.close();
  assert.deepEqual(s.typed, []);
});

test('an answer that comes after another turn ended does not count for that turn', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  let answer!: (a: { kind: 'sent' }) => void;
  let typing!: () => void;
  const entered = new Promise<void>((r) => { typing = r; });
  s.sendExit = () => new Promise((r) => { answer = r; typing(); });
  const first = s.close();
  await entered;
  await s.request('r2');
  await s.close();
  answer({ kind: 'sent' });
  await first;
  assert.deepEqual([s.saved().request, s.saved().state], ['r2', 'waiting']);
});

// Unit 5 check 9 (superseded-turn-close): the hook asks again while a pass is under way, and no other pass has seen that yet.
for (const when of ['while the pane is looked up', 'while Rails asks whether the step may be closed', 'while the keys are typed'] as const) {
  test(`a turn that the agent ended again ${when} is closed after the delay of the new request, and an answer for the old one does not count`, async (t) => {
    const s = await stage(t);
    await s.request('r1');
    s.now += 1000;
    const again = () => s.request('r2');
    if (when === 'while the pane is looked up') s.located = async () => { s.located = async () => {}; await again(); };
    const { sendExit } = s;
    if (when === 'while the keys are typed') s.sendExit = async (window) => { s.sendExit = sendExit; await again(); return sendExit(window); };
    let asked = 0;
    await s.closer().closeTurn(s.ref, async () => { asked++; if (when === 'while Rails asks whether the step may be closed') await again(); return true; });
    const early = when === 'while the keys are typed' ? ['%3'] : [];
    assert.deepEqual(s.typed, early, 'nothing is typed for a request that was replaced before the keys');
    assert.equal(asked, when === 'while the pane is looked up' ? 0 : 1, 'a request replaced during the lookup is not authorized');
    const due = new Date(s.now + 1000).toISOString();
    assert.deepEqual([s.saved().request, s.saved().state, s.saved().nextTryAt], ['r2', 'waiting', due], 'the new request waits for its own delay');
    s.now += 999;
    await s.close();
    assert.deepEqual(s.typed, early, 'not before the new delay');
    s.now += 1;
    await s.close();
    assert.deepEqual([s.typed, s.saved().request, s.saved().state], [[...early, '%3'], 'r2', 'sent']);
  });
}

test('a terminal in the way is saved with the reason, and a replaced one is never typed in', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  s.access = { kind: 'disconnected', why: 'its socket is missing', repairable: true };
  await s.close();
  assert.deepEqual([s.saved().state, s.saved().action, s.saved().nextTryAt], ['waiting', 'repair', new Date(s.now + 2000).toISOString()]);
  s.access = { kind: 'replaced', why: 'another server listens' };
  for (let n = 0; n < 3; n++) { s.now += 60_000; await s.close(); }
  s.access = { kind: 'connected' };
  s.now += 60_000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().state, s.saved().action], [[], 'refused', 'cancel']);
});
