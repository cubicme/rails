// How the delivery is saved around typing, with a terminal and an attempt that the test plays. With real ones: execution.journey.test.ts.

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Observation } from '../../shared/attempt';
import type { CloseDelivery, CloseUnreadable } from '../../shared/close';
import type { TerminalAccess, TerminalHost } from '../interfaces';
import { attemptDir } from './attemptFiles';
import { createTerminalRecords } from '../terminal/records';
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
  const records = createTerminalRecords({ store: { runDir: (id) => path.join(root, 'runs', id) }, now: () => s.now });
  const s = {
    root, records, locatedSession: '$1',
    ref, typed, now: T0, seen: ALIVE as Observation, access: { kind: 'connected' } as TerminalAccess, located: async () => {},
    sendExit: (async (window) => { typed.push(window.pane); return { kind: 'sent' }; }) as TerminalHost['sendExit'],
    request: (id: string, attempt = 'a1', file = path.join(attemptDir(ref), 'close.json')) =>
      writeFile(file, JSON.stringify({ attempt, id, at: new Date(s.now).toISOString(), notBefore: new Date(s.now + 1000).toISOString() })),
    saved: (): CloseDelivery => JSON.parse(readFileSync(path.join(attemptDir(ref), 'close-delivery.json'), 'utf8')),
    closer: () => createTurnCloser({
      now: () => s.now, observe: async () => s.seen, terminalOf: async () => ({ kind: 'known', terminal: { server: SERVER, session: '$1' } }), replacements: records,
      host: {
        probe: async (server) => { assert.deepEqual(server, SERVER); return s.access; },
        locate: async (server, { id, pid }) => {
          await s.located();
          if (s.access.kind === 'replaced') return s.access;
          return { kind: 'found', window: { server, session: s.locatedSession, window: '@1', pane: id, panePid: pid } };
        },
        sendExit: (window) => s.sendExit(window),
      },
    }),
    close: (mayClose = true) => s.closer().closeTurn(ref, { runId: 'r1', mayClose: async () => mayClose }),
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
    await s.closer().closeTurn(s.ref, { runId: 'r1', mayClose: async () => { asked++; if (when === 'while Rails asks whether the step may be closed') await again(); return true; } });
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

test('a matching pane found outside its bound session receives no input', async (t) => {
  const s = await stage(t);
  s.locatedSession = '$9';
  await s.request('r1');
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().state], [[], 'waiting']);
  assert.match(s.saved().reason!, /original session/);
});

test('a terminal record from before shared replacement decisions still prevents automatic input', async (t) => {
  const s = await stage(t);
  const file = path.join(s.root, 'runs', 'r1', 'terminal.json');
  await mkdir(path.dirname(file), { recursive: true });
  const at = new Date(T0).toISOString();
  await writeFile(file, JSON.stringify({
    binding: { server: SERVER, session: '$1' }, applied: 0,
    access: { state: 'replaced', since: at, checkedAt: at, tries: 0 },
  }));
  await s.request('r1');
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().state], [[], 'refused']);
});

test('replacement saved while the engine authorizes close prevents the pending send', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  const mayClose = async () => {
    assert.equal(s.saved().state, 'sending');
    await s.records.recordReplacement('r1', { server: SERVER, session: '$1' }, 'new server');
    return true;
  };
  await s.closer().closeTurn(s.ref, { runId: 'r1', mayClose });
  assert.deepEqual([s.typed, s.saved().state, s.saved().tries], [[], 'refused', 0]);
});

// Unit 7 check 10 (replacement-decision-split): one durable fact per binding, in the run's terminal record, whoever saw it first.
test('a replacement that the owner\'s view saved refuses the close, also when the original answers again; another binding is not affected', async (t) => {
  const s = await stage(t);
  await s.records.recordReplacement('r1', { server: SERVER, session: '$9' }, 'another session of that server');
  await s.records.recordReplacement('r2', { server: SERVER, session: '$1' }, 'the same binding in another run');
  await s.request('r1');
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().state], [['%3'], 'sent'], 'what is known of other bindings changes nothing');

  const t2 = await stage(t);
  await t2.records.recordReplacement('r1', { server: SERVER, session: '$1' }, 'another server listens at /s');
  await t2.request('r1');
  t2.now += 1000;
  await t2.close();
  assert.deepEqual([t2.typed, t2.saved().state, t2.saved().action], [[], 'refused', 'cancel']);
  assert.match(t2.saved().reason!, /Rails cannot close it: another server listens at \/s$/, 'the reason claims nothing about the message');
});

test('a replacement during pane lookup is saved even after a successful probe', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  s.located = async () => { s.access = { kind: 'replaced', why: 'other listener' }; };
  await s.close();
  assert.deepEqual([s.typed, s.saved().state, await s.records.replacementReason('r1', { server: SERVER, session: '$1' })], [[], 'refused', 'other listener']);
});

test('a replacement seen here is saved for the owner\'s view before the refusal; a record that cannot be read types nothing', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  s.access = { kind: 'replaced', why: 'another server listens' };
  await s.close();
  assert.deepEqual([s.typed, s.saved().state, await s.records.replacementReason('r1', { server: SERVER, session: '$1' })], [[], 'refused', 'another server listens']);
  assert.equal((await s.records.load('r1')).access, undefined, 'the view had no binding yet: it shows it once it finds that one');

  const u = await stage(t);
  await u.request('r1');
  u.now += 1000;
  const file = path.join(u.root, 'runs', 'r1', 'terminal.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{ broken');
  await u.close();
  assert.deepEqual([u.typed, u.saved().state], [[], 'waiting']);
  assert.match(u.saved().reason!, /cannot check whether this terminal server was replaced/);
});

// Unit 5 check 10 (close-request-read-error): the hook's request is there, but cannot be read now. That is not the same as no request.
const deny = (s: { ref: { stepDir: string; attemptId: string } }) => chmodSync(path.join(attemptDir(s.ref), 'close.json'), 0);
const allow = (s: { ref: { stepDir: string; attemptId: string } }) => chmodSync(path.join(attemptDir(s.ref), 'close.json'), 0o600);
const hold = (s: { saved: () => unknown }) => s.saved() as CloseUnreadable;

test('a request that cannot be read types nothing, says why with a retry time that backs off, and goes on once it can be read', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  deny(s);
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, hold(s).state, hold(s).tries, hold(s).nextTryAt, hold(s).action, hold(s).held], [[], 'unreadable', 1, new Date(s.now + 2000).toISOString(), 'exit-by-hand', undefined]);
  assert.match(hold(s).reason, /cannot read .*EACCES.*close\.json/);
  assert.deepEqual(await s.closer().closeOf(s.ref), s.saved(), 'closeOf shows it');
  const first = s.saved();
  s.now += 1999;
  await s.close();
  assert.deepEqual(s.saved(), first, 'not looked at again before the retry time');
  s.now += 1;
  await s.close();
  assert.deepEqual([hold(s).tries, hold(s).nextTryAt, hold(s).since], [2, new Date(s.now + 4000).toISOString(), first.since], 'the retry backs off');
  allow(s);
  await s.close();
  assert.deepEqual(s.typed, [], 'not before the retry time, also once it can be read');
  s.now += 4000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state], [['%3'], 'r1', 'sent']);
  for (let n = 0; n < 3; n++) { s.now += 20_000; await s.close(); }
  assert.deepEqual([s.typed, s.saved().action], [['%3'], 'exit-by-hand'], 'and only once');
});

for (const when of ['after the lookup', 'after Rails was allowed to close the step'] as const) {
  test(`a request that cannot be read ${when} types nothing, and what was under way goes on when it can be read`, async (t) => {
    const s = await stage(t);
    await s.request('r1');
    s.now += 1000;
    if (when === 'after the lookup') s.located = async () => { s.located = async () => {}; deny(s); };
    await s.closer().closeTurn(s.ref, { runId: 'r1', mayClose: async () => { if (when !== 'after the lookup') deny(s); return true; } });
    assert.deepEqual([s.typed, hold(s).state, hold(s).held?.request, hold(s).held?.state], [[], 'unreadable', 'r1', 'waiting']);
    allow(s);
    s.now += 2000;
    await s.close();
    assert.deepEqual([s.typed, s.saved().request, s.saved().state], [['%3'], 'r1', 'sent']);
  });
}

test('keys that the terminal took still count when the request cannot be read again after them, also after a restart', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  const { sendExit } = s;
  s.sendExit = async (window) => { s.sendExit = sendExit; const answer = await sendExit(window); deny(s); return answer; };
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state, s.saved().tries], [['%3'], 'r1', 'sent', 1]);
  await s.close();
  assert.deepEqual([hold(s).state, hold(s).held?.state], ['unreadable', 'sent'], 'what was typed is kept while it cannot be read');
  allow(s);
  for (let n = 0; n < 3; n++) { s.now += 11_000; await s.close(); }
  assert.deepEqual([s.typed, s.saved().request, s.saved().state, s.saved().action], [['%3'], 'r1', 'sent', 'exit-by-hand'], 'the same request is not typed again');
  assert.match(s.saved().reason ?? '', /still runs/);
  deny(s);
  s.now += 1000;
  await s.close();
  s.now += 2000;
  allow(s);
  await s.request('r2');
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state, s.saved().nextTryAt], [['%3'], 'r2', 'waiting', new Date(s.now + 1000).toISOString()], 'another turn waits for its own delay');
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state], [['%3', '%3'], 'r2', 'sent']);
});

test('a request of another turn that can be read again waits for its own delay', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  s.now += 1000;
  await s.close();
  deny(s);
  await s.close();
  assert.equal(hold(s).held?.state, 'sent');
  allow(s);
  s.now += 2000;
  await s.request('r2');
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state], [['%3'], 'r2', 'waiting'], 'not before its delay');
  s.now += 1000;
  await s.close();
  assert.deepEqual([s.typed, s.saved().request, s.saved().state], [['%3', '%3'], 'r2', 'sent']);
});

test('that Rails cannot save why it waits is not swallowed', async (t) => {
  const s = await stage(t);
  await s.request('r1');
  deny(s);
  chmodSync(attemptDir(s.ref), 0o500);
  s.now += 1000;
  try {
    await assert.rejects(s.close(), { code: 'EACCES' });
  } finally {
    chmodSync(attemptDir(s.ref), 0o700);
  }
  assert.deepEqual(s.typed, []);
});

test('a wake after its terminal was found again tries a waiting close at once, but never before the hook\'s own delay', async (t) => {
  const s = await stage(t);
  const closer = s.closer();
  const close = () => closer.closeTurn(s.ref, { runId: 'r1', mayClose: async () => true });
  await s.request('r1');
  closer.wakeClose(s.ref);
  await close();
  assert.deepEqual([s.typed, s.saved().tries], [[], 0], 'a new request waits for its delay');
  s.access = { kind: 'disconnected', why: 'socket gone', repairable: true };
  for (let n = 0; n < 4; n++) { s.now += 70_000; await close(); }
  const waiting = s.saved();
  assert.deepEqual([waiting.state, waiting.tries, waiting.action], ['waiting', 4, 'repair']);
  s.access = { kind: 'connected' };
  s.now += 1000;
  await close();
  assert.deepEqual(s.typed, [], 'not yet due without a wake');
  closer.wakeClose(s.ref);
  await close();
  assert.deepEqual([s.typed, s.saved().state], [['%3'], 'sent']);
  closer.wakeClose(s.ref);
  await close();
  assert.deepEqual(s.typed, ['%3'], 'a wake types nothing again');
});
