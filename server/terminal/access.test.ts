// The terminal access service against a terminal that answers when the test says so. Real tmux is in ../terminal.journey.test.ts.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CloseState } from '../../shared/close';
import type { Run, StepRecord } from '../../shared/types';
import { accessSeen, bindingFound, emptyRecord, isFinal, nameAnswered, nameDue, nameRequested, replacementOf, replacementSeen, validName } from '../domain/terminal';
import type { AttemptRef, TerminalAccess, TerminalHost, TerminalServer, TerminalSession, WorkloadPort } from '../interfaces';
import { createStore } from '../store';
import { until } from '../testing/contracts';
import { createTerminalAccess } from './access';
import { createTerminalRecords } from './records';

const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const server = (pid: number): TerminalServer => ({ path: '/tmp/t/s', boot: 'b', pid, startedAt: 100 });
const session = (pid = 1, id = '$0'): TerminalSession => ({ server: server(pid), session: id });

function held<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** A host whose answers the test gives, one per call, or at once by default. */
function fakeHost() {
  type RenameResult = Awaited<ReturnType<TerminalHost['rename']>>;
  const renames: { terminal: TerminalSession; text: string; revision: number; answer: ReturnType<typeof held<RenameResult>> }[] = [];
  const probes: TerminalServer[] = [], repairs: TerminalServer[] = [];
  const finds: unknown[] = [];
  let access: TerminalAccess = { kind: 'connected' };
  let hold = false;
  const host: Pick<TerminalHost, 'probe' | 'repair' | 'rename' | 'find' | 'attachCommand'> = {
    probe: async (s) => { probes.push(s); return access; },
    repair: async (s) => { repairs.push(s); return access; },
    rename: (terminal, { text, revision }) => {
      const answer = held<RenameResult>();
      renames.push({ terminal, text, revision, answer });
      if (!hold) answer.resolve(access.kind === 'connected' ? { kind: 'applied' } : { kind: 'failed', why: 'no answer' });
      return answer.promise;
    },
    find: async (run) => { finds.push(run); return { kind: 'found', terminal: session(9, '$4') }; },
    attachCommand: ({ session: id }) => `attach ${id}`,
  };
  return {
    host, renames, probes, repairs, finds,
    set access(a: TerminalAccess) { access = a; },
    set hold(h: boolean) { hold = h; },
  };
}

function setup(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rails-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const fake = fakeHost();
  const closes = new Map<string, CloseState>();
  const woken: string[] = [];
  /** Where each attempt was started, as its claim says. */
  const bound = new Map<string, TerminalSession>();
  const workload: Pick<WorkloadPort, 'closeOf' | 'wakeClose' | 'terminalOf'> = {
    closeOf: async (ref) => closes.get(ref.attemptId),
    wakeClose: (ref: AttemptRef) => void woken.push(ref.attemptId),
    terminalOf: async (ref) => {
      const terminal = bound.get(ref.attemptId);
      return terminal ? { kind: 'known', terminal } : { kind: 'none' };
    },
  };
  let now = T0;
  const records = createTerminalRecords({ store, now: () => now });
  const make = (shared = createTerminalRecords({ store, now: () => now })) => createTerminalAccess({ store, records: shared, host: fake.host, workload, terminalSocket: 'rails-test', now: () => now });
  /** What a launch does before it opens its window. */
  const launched = async (runId: string, terminal: TerminalSession) => assert.ok(await records.bindLaunch(runId, terminal, await records.launchPlace(runId, undefined)));
  return { store, fake, launched, closes, bound, woken, records, make, access: make(records), tick: (ms: number) => { now += ms; }, file: (id: string) => path.join(store.runDir(id), 'terminal.json') };
}

function record(index: number, over: Partial<StepRecord> = {}): StepRecord {
  return {
    index, stepId: 's', stepName: 'Work', kind: 'agent', context: { vars: {}, artifacts: [] }, protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: new Date(T0).toISOString(), status: 'running', artifactsOut: [],
    attempt: { id: `att-${index}`, revision: 1, host: 'supervised', intent: { kind: 'run' }, lifecycle: { kind: 'running' } as never, knowledge: { kind: 'known' } },
    ...over,
  };
}
function run(id: string, history: StepRecord[] = [record(0)], over: Partial<Run> = {}): Run {
  const at = new Date(T0).toISOString();
  return {
    id, workflowId: 'w', workflow: { id: 'w', name: 'w', version: 1, initialStepId: 's', variables: [], steps: [], edges: [], createdAt: at, updatedAt: at },
    contextId: 'c', context: { id: 'c', name: 'c', cwd: '/', text: '', createdAt: at, updatedAt: at }, request: '', variables: {},
    current: { vars: {}, artifacts: [] }, status: 'running', pending: [], joins: {}, pauseRequested: false, history, requests: [], createdAt: at, updatedAt: at, ...over,
  };
}
/** For what must not happen. */
const settle = () => new Promise((r) => setTimeout(r, 50));

test('names: trimmed, at most 80 characters, no control characters or line breaks', () => {
  assert.deepEqual(validName('  Fix #12: login  '), { ok: true, text: 'Fix #12: login' });
  assert.deepEqual(validName('x'.repeat(80)), { ok: true, text: 'x'.repeat(80) });
  assert.deepEqual(validName('é'.repeat(80)), { ok: true, text: 'é'.repeat(80) });
  for (const bad of ['x'.repeat(81), '   ', 'a\nb', 'a\u001bb', 'a\u0085b', 'a\u2028b', 3, undefined]) assert.equal(validName(bad).ok, false, JSON.stringify(bad));
});

test('a name answer counts for its own revision only, and a late one for an older name changes nothing', () => {
  let r = nameRequested(emptyRecord(), 'one', T0);
  r = nameRequested(r, 'two', T0);
  r = nameRequested(r, 'three', T0);
  assert.deepEqual(nameDue(r), { text: 'three', revision: 3 });
  const late = nameAnswered(r, 1, { kind: 'applied' });
  assert.deepEqual([late.applied, nameDue(late)], [1, { text: 'three', revision: 3 }], 'the first name was shown, the third is still due');
  r = nameAnswered(late, 3, { kind: 'applied' });
  assert.deepEqual([r.applied, nameDue(r)], [3, undefined]);
  assert.equal(nameAnswered(r, 2, { kind: 'applied' }), r, 'an answer for the second, after the third, changes nothing');
  assert.equal(nameAnswered(r, 2, { kind: 'failed', why: 'x' }), r);
  assert.equal(nameRequested(r, 'four', T0).name?.revision, 4);
});

test('replaced is final for its binding: only ended follows; a new binding starts over and gets the name again', () => {
  let r = bindingFound(emptyRecord(), session(1), T0);
  r = accessSeen(r, { kind: 'replaced', why: 'another one listens' }, T0);
  for (const seen of [{ kind: 'connected' }, { kind: 'disconnected', why: 'x', repairable: true }] as TerminalAccess[]) assert.equal(accessSeen(r, seen, T0 + 1).access?.state, 'replaced');
  r = accessSeen(r, { kind: 'ended', why: 'gone' }, T0 + 2);
  assert.equal(accessSeen(r, { kind: 'connected' }, T0 + 3).access?.state, 'ended');
  r = { ...nameAnswered(nameRequested(r, 'n', T0), 1, { kind: 'applied' }) };
  const moved = bindingFound(r, session(2), T0);
  assert.deepEqual([moved.access, moved.applied, nameDue(moved)?.text], [undefined, 0, 'n']);
});

test('a replacement is kept for its own binding, whoever saw it: another binding, also on the same server, stands on what is seen of it', () => {
  const first = session(1, '$0'), sibling = session(1, '$1'), next = session(2, '$0');
  let r = replacementSeen(bindingFound(emptyRecord(), first, T0), first, 'another one listens', T0);
  assert.deepEqual([r.access?.state, isFinal(r), replacementOf(r, first)?.why, replacementOf(r, sibling), replacementOf(r, next)], ['replaced', true, 'another one listens', undefined, undefined]);
  assert.equal(replacementSeen(r, first, 'seen again', T0 + 1), r, 'saved once, with the first reason');
  // The run's next launch went elsewhere: that binding starts over, and a late word about the old one leaves it as it is.
  const moved = accessSeen(bindingFound(r, next, T0 + 2), { kind: 'connected' }, T0 + 2);
  assert.deepEqual([moved.access?.state, isFinal(moved), replacementOf(moved, first)?.why], ['connected', false, 'another one listens']);
  const late = replacementSeen(moved, first, 'late', T0 + 3);
  assert.deepEqual([late.access, late.replaced], [moved.access, moved.replaced]);
  // A replacement of the binding that comes back is still known, and shown at once.
  const again = bindingFound(late, first, T0 + 4);
  assert.deepEqual([again.access?.state, isFinal(again), again.access?.reason?.startsWith('another one listens.')], ['replaced', true, true]);
  // Neither a late success nor an absence undoes it.
  for (const seen of [{ kind: 'connected' }, { kind: 'disconnected', why: 'x', repairable: true }] as TerminalAccess[]) assert.equal(isFinal(accessSeen(again, seen, T0 + 5)), true);
});

test('a late replacement for an older session cannot retire the current session or apply its name', () => {
  const old = session(1), current = session(2);
  const record = nameRequested(accessSeen(bindingFound(emptyRecord(), current, T0), { kind: 'connected' }, T0), 'new', T0);
  const late = accessSeen(record, { kind: 'replaced', why: 'different server' }, T0 + 1, old);
  assert.equal(replacementOf(late, old)?.why, 'different server');
  assert.equal(replacementOf(late, current), undefined);
  assert.deepEqual([late.access, late.binding, nameDue(late)], [record.access, current, { text: 'new', revision: 1 }]);
});

test('a replacement that the close of an interactive agent saved is the view\'s too: no probe, no repair, 409, also after a restart', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1', [record(0, { runner: { driver: 'interactive' } as never })]));
  await s.launched('r1', session());
  await s.access.sync();
  assert.equal((await s.access.view('r1')).state, 'connected');
  // The close saw another server, which then went aside: the socket is gone, and the original would answer a repair.
  await s.records.recordReplacement('r1', session(), 'another one listens');
  s.fake.access = { kind: 'disconnected', why: 'socket gone', repairable: true };
  const restarted = s.make();
  s.tick(60_000);
  await restarted.sync();
  const probes = s.fake.probes.length;
  const view = await restarted.view('r1');
  assert.deepEqual([view.state, view.actions, view.attachCommand], ['replaced', [], undefined]);
  await assert.rejects(restarted.reconnect('r1'), (err: { status?: number }) => err.status === 409);
  await settle();
  assert.deepEqual([s.fake.probes.length, s.fake.repairs.length], [probes, 0]);
});

test('a refusal recorded before access discovers the binding blocks a direct reconnect after restart', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1'));
  await s.launched('r1', session());
  await s.records.recordReplacement('r1', session(), 'other server');
  const restarted = s.make();
  await assert.rejects(restarted.reconnect('r1'), (err: { status?: number }) => err.status === 409);
  assert.deepEqual([(await restarted.view('r1')).state, s.fake.repairs, s.fake.probes], ['replaced', [], []]);
});

test('what is saved while an old run is looked up by name stands: a replacement stops Reconnect, and a launch keeps the run', async (t) => {
  for (const meanwhile of ['replacement', 'launch'] as const) {
    const s = setup(t);
    await s.store.runs.put(run('r1', [record(0, { attempt: undefined })]));
    const { find } = s.fake.host;
    s.fake.host.find = async (wanted) => {
      if (meanwhile === 'launch') await s.launched('r1', session(2));
      else await s.records.recordReplacement('r1', session(9, '$4'), 'new server');
      return find(wanted);
    };
    const { state } = await s.access.reconnect('r1');
    if (meanwhile === 'replacement') assert.deepEqual([state, s.fake.repairs], ['replaced', []]);
    else assert.deepEqual([(await s.records.load('r1')).binding, s.fake.repairs], [session(2), [server(2)]]);
  }
});

test('the session that a launch saved is found by sync, without any word of the launch, although the one before has ended', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1', [record(0), record(1)]));
  await s.launched('r1', session(1));
  s.fake.access = { kind: 'ended', why: 'gone' };
  await s.access.sync();
  await s.access.rename('r1', 'incoming');
  await settle();
  assert.deepEqual([(await s.access.view('r1')).state, s.fake.renames.length], ['ended', 0]);
  await s.launched('r1', session(2, '$7'));
  s.fake.access = { kind: 'connected' };
  const restarted = s.make();
  await restarted.sync();
  const view = await restarted.view('r1');
  assert.deepEqual([view.state, view.attachCommand, view.name?.applied], ['connected', 'attach $7', true]);
  assert.deepEqual([s.fake.probes, s.fake.renames.map((r) => r.terminal)], [[server(1), server(2)], [session(2, '$7')]], 'the old one is asked once, and never again');
});

test('answers about the session before, which arrive after the next launch, neither demote the new one nor count as its name', async (t) => {
  for (const late of [{ kind: 'applied' }, { kind: 'gone' }, { kind: 'failed', why: 'x' }, { kind: 'replaced', why: 'x' }] as const) {
    const s = setup(t);
    await s.store.runs.put(run('r1'));
    await s.launched('r1', session(1));
    await s.access.sync();
    s.fake.hold = true;
    await s.access.rename('r1', 'n');
    await until(() => s.fake.renames.length === 1, 'the name to be sent to the old session');
    await s.launched('r1', session(2));
    s.fake.hold = false;
    s.fake.renames[0].answer.resolve(late);
    await until(async () => { await s.access.sync(); return (await s.access.view('r1')).name?.applied; }, `the name in the new session after ${late.kind}`);
    assert.deepEqual(s.fake.renames.map((r) => r.terminal.server.pid), [1, 2], late.kind);
    const saved = await s.records.load('r1');
    assert.deepEqual([saved.binding, saved.access?.state, saved.nameProblem], [session(2), 'connected', undefined], late.kind);
  }
});

test('rename is saved first: an answer that arrives after later names leaves the latest shown, and only the latest is sent next', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1'));
  await s.launched('r1', session());
  await s.access.sync();
  assert.equal((await s.access.view('r1')).state, 'connected');
  s.fake.hold = true;
  await s.access.rename('r1', 'one');
  await until(() => s.fake.renames.length === 1, 'the first rename to be sent');
  await s.access.rename('r1', 'two');
  await s.access.rename('r1', 'three');
  assert.deepEqual(s.fake.renames.map((r) => r.text), ['one'], 'one rename at a time');
  const saved = readFileSync(s.file('r1'), 'utf8');
  assert.match(saved, /"text": "three"/);
  s.fake.hold = false;
  s.fake.renames[0].answer.resolve({ kind: 'applied' });
  await until(async () => (await s.access.view('r1')).name?.applied, 'the latest name to be shown');
  assert.deepEqual(s.fake.renames.map((r) => [r.text, r.revision]), [['one', 1], ['three', 3]], 'the second is never sent');
  const view = await s.access.view('r1');
  assert.deepEqual(view.name, { text: 'three', revision: 3, applied: true });
});

test('a late rename can prove replacement even after the desired name changed', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1'));
  await s.launched('r1', session());
  await s.access.sync();
  s.fake.hold = true;
  await s.access.rename('r1', 'one');
  await until(() => s.fake.renames.length === 1, 'the first rename');
  await s.access.rename('r1', 'two');
  s.fake.renames[0].answer.resolve({ kind: 'replaced', why: 'different listener' });
  await until(async () => (await s.access.view('r1')).state === 'replaced' || s.fake.renames.length > 1, 'the answer');
  const restarted = await s.make().view('r1');
  assert.deepEqual([restarted.state, restarted.attachCommand, s.fake.renames.length], ['replaced', undefined, 1]);
  assert.deepEqual(restarted.name, { text: 'two', revision: 2, applied: false });
  assert.equal(await s.records.replacementReason('r1', session()), 'different listener');
});

test('a name given before any terminal is sent once, as the latest, when the first launch is told; a restart keeps it', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1'));
  await s.access.rename('r1', 'early');
  await s.access.rename('r1', 'late');
  await settle();
  assert.deepEqual([(await s.access.view('r1')).state, s.fake.renames.length], ['none', 0]);
  const restarted = s.make();
  await s.launched('r1', session());
  restarted.opened('r1');
  await until(async () => (await restarted.view('r1')).name?.applied, 'the name to be shown');
  assert.deepEqual(s.fake.renames.map((r) => [r.text, r.revision]), [['late', 2]]);
  assert.equal((await restarted.view('r1')).name?.applied, true);
});

test('reconnect repairs the binding\'s own server and wakes the run\'s waiting closes; replaced refuses with 409 and asks nothing', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1', [record(0, { runner: { driver: 'interactive' } as never })]));
  await s.launched('r1', session());
  s.closes.set('att-0', { attempt: 'att-0', request: 'q', revision: 3, state: 'waiting', since: 'then', tries: 2, nextTryAt: 'later', reason: 'cannot be reached', action: 'repair' });
  s.fake.access = { kind: 'disconnected', why: 'socket gone', repairable: true };
  await s.access.sync();
  const lost = await s.access.view('r1');
  assert.deepEqual([lost.state, lost.actions, lost.closes[0].actions, lost.attachCommand], ['disconnected', ['reconnect'], ['repair', 'cancel'], undefined]);
  s.fake.access = { kind: 'connected' };
  const back = await s.access.reconnect('r1');
  assert.deepEqual([back.state, back.attachCommand, s.fake.repairs.length, s.woken], ['connected', 'attach $0', 1, ['att-0']]);

  s.fake.access = { kind: 'replaced', why: 'another one' };
  s.tick(60_000);
  await s.access.sync();
  const probes = s.fake.probes.length;
  const replaced = await s.access.view('r1');
  assert.deepEqual([replaced.state, replaced.actions, replaced.closes[0].actions, replaced.attachCommand], ['replaced', [], ['cancel'], undefined]);
  await assert.rejects(s.access.reconnect('r1'), (err: { status?: number }) => err.status === 409);
  await s.access.rename('r1', 'not there');
  s.tick(60_000);
  await s.access.sync();
  await settle();
  assert.deepEqual([s.fake.repairs.length, s.fake.probes.length, s.fake.renames.length], [1, probes, 0], 'nothing is asked of a replaced binding');
});

test('a runner refusal before the first launch cannot bind a new run to a session by name', async (t) => {
  const s = setup(t);
  const refused = record(0, { attempt: undefined, status: 'failed', exitCode: 1, error: 'no runner: unavailable' });
  await s.store.runs.put(run('r1', [refused], { execution: 'supervised', status: 'failed' }));
  await s.access.rename('r1', 'Waiting');
  await s.access.sync();
  await settle();
  assert.deepEqual([s.fake.finds, s.fake.renames], [[], []]);
  const view = await s.access.view('r1');
  assert.deepEqual([view.state, view.name?.applied], ['none', false]);
});

test('an old run without bindings is found by name once; later checks never look by name again', async (t) => {
  const s = setup(t);
  const legacy = record(0, { attempt: undefined });
  await s.store.runs.put(run('r1', [legacy], { sessionNamespace: 'old-socket' }));
  await s.access.sync();
  assert.deepEqual(s.fake.finds, [{ socket: 'old-socket', runId: 'r1' }]);
  for (let n = 0; n < 3; n++) { s.tick(60_000); await s.access.sync(); }
  assert.equal(s.fake.finds.length, 1);
  assert.equal((await s.access.view('r1')).attachCommand, 'attach $4');
});

test('a rename that waits on one run\'s terminal holds up no other run', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('a'));
  await s.store.runs.put(run('b', [record(0, { attempt: { ...record(0).attempt!, id: 'att-b' } })]));
  await s.launched('a', session(1, '$0'));
  await s.launched('b', session(1, '$1'));
  await s.access.sync();
  s.fake.hold = true;
  await s.access.rename('a', 'stuck');
  await until(() => s.fake.renames.length === 1, 'the rename to be sent');
  s.fake.hold = false;
  await s.access.rename('b', 'free');
  await until(async () => (await s.access.view('b')).name?.applied, 'the other run\'s name to be shown');
  assert.deepEqual((await s.access.view('a')).name?.applied, false);
  s.fake.renames[0].answer.resolve({ kind: 'failed', why: 'the terminal server does not answer' });
  await until(async () => (await s.access.view('a')).name?.problem, 'the problem to be saved');
  assert.match((await s.access.view('a')).name?.problem ?? '', /does not answer\. Rails tries again/);
});

test('nothing here writes a run', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1'));
  const file = path.join(s.store.runDir('r1'), 'run.json');
  const before = readFileSync(file);
  await s.launched('r1', session());
  await s.access.sync();
  await s.access.rename('r1', 'n');
  s.fake.access = { kind: 'disconnected', why: 'x', repairable: true };
  await s.access.reconnect('r1');
  await settle();
  assert.ok(readFileSync(file).equals(before));
  await assert.rejects(s.access.view('missing'), (err: { status?: number }) => err.status === 404);
  await assert.rejects(s.access.rename('r1', ''), (err: { status?: number }) => err.status === 400);
});

test('polling a finished run coalesces slow checks and respects the next check time', async (t) => {
  const s = setup(t);
  await s.store.runs.put(run('r1', [record(0)], { status: 'done' }));
  await s.launched('r1', session());
  const answer = held<TerminalAccess>();
  let calls = 0;
  s.fake.host.probe = async () => { calls++; return answer.promise; };
  const view = () => s.access.view('r1');
  await view();
  await until(() => calls === 1, 'first check');
  await Promise.all([view(), view(), view()]);
  answer.resolve({ kind: 'disconnected', why: 'unreachable', repairable: false });
  await until(async () => (await view()).nextCheckAt, 'retry time');
  const delay = Date.parse((await view()).nextCheckAt!) - T0;
  s.tick(delay - 1);
  await view();
  await settle();
  assert.equal(calls, 1);
  s.tick(1);
  await view();
  await until(async () => (await view()).checkedAt === new Date(T0 + delay).toISOString(), 'due check');
  assert.equal(calls, 2);
});
