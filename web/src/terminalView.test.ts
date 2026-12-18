// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/terminalView.test.ts
// The run page keeps the newer of two terminal views, whichever arrived last. The views here are made by the real terminal access
// service and record store (server/terminal) on a temporary directory, with a terminal that answers as each case says.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { TerminalView } from '../../shared/api';
import type { Run } from '../../shared/types';
import { accessSeen, bindingFound, emptyRecord } from '../../server/domain/terminal';
import type { RenameAnswer, TerminalAccess, TerminalHost, TerminalSession } from '../../server/interfaces';
import { createTerminalAccess } from '../../server/terminal/access';
import { createTerminalRecords } from '../../server/terminal/records';
import { until } from '../../server/testing/contracts';
import { reconcileTerminal } from './terminalView';

const T0 = Date.parse('2026-12-18T09:00:00.000Z');
const first: TerminalSession = { server: { boot: 'B', pid: 123, startedAt: 12, path: '/private/fixture' }, session: '$1' };
const second: TerminalSession = { ...first, session: '$2' };

function stage(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rails-terminal-view-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = new Date(T0).toISOString();
  const run = { id: 'r', status: 'running', history: [], createdAt: at, updatedAt: at } as unknown as Run;
  const store = { runDir: () => dir, stepDir: () => dir, runs: { get: async () => run, list: async () => [run] } };
  let now = T0;
  const clock = () => now;
  let rename: RenameAnswer = { kind: 'applied' };
  let access: TerminalAccess = { kind: 'connected' };
  const host: Pick<TerminalHost, 'probe' | 'repair' | 'rename' | 'find' | 'attachCommand'> = {
    probe: async () => access,
    repair: async () => access,
    rename: async () => rename,
    find: async () => ({ kind: 'missing' }),
    attachCommand: (b) => `attach ${b.session}`,
  };
  const workload = { closeOf: async () => undefined, wakeClose: () => undefined, terminalOf: async () => ({ kind: 'none' as const }) };
  const open = () => {
    const records = createTerminalRecords({ store, now: clock });
    return { records, service: createTerminalAccess({ store: store as never, records, host, workload, terminalSocket: 'fixture', now: clock }) };
  };
  return {
    dir, ...open(), open,
    answer: (r: RenameAnswer) => { rename = r; },
    see: (a: TerminalAccess) => { access = a; },
    // Checks of the same run follow each other with distinct times, unless a case keeps the time still.
    tick: (ms = 1) => { now += ms; },
  };
}

/** Connected at `first`, as after a launch and its first check. */
async function connected(s: ReturnType<typeof stage>) {
  await s.records.decide('r', () => accessSeen(bindingFound(emptyRecord(), first, T0), { kind: 'connected' }, T0));
}

/** The view that `older` and `newer` give in either order of arrival. */
function bothOrders(older: TerminalView, newer: TerminalView) {
  assert.ok(newer.revision > older.revision, `control: ${newer.revision} is saved after ${older.revision}`);
  return [reconcileTerminal(older, newer), reconcileTerminal(newer, older)];
}

test('the first view, and a view of another run, are taken as they are; of the same saved record the later arrival', () => {
  const view = (over: Partial<TerminalView>): TerminalView => ({ runId: 'r1', revision: 1, state: 'connected', actions: ['attach'], closes: [], ...over });
  const a = view({ name: { text: 'A', revision: 3, applied: true } });
  assert.equal(reconcileTerminal(undefined, a), a);
  const other = view({ runId: 'r2', revision: 0 });
  assert.equal(reconcileTerminal(a, other), other);
  // Closes are read beside the record: of the same revision, the one that arrived last.
  const closed = view({ closes: [] }), waiting = view({ closes: [{ index: 0, stepName: 'A', attemptId: 'a', state: 'waiting', since: 'x', actions: ['cancel'] }] });
  assert.equal(reconcileTerminal(closed, waiting), waiting);
  assert.equal(reconcileTerminal(waiting, closed), closed);
});

test('pending then applied by the name-only check, without Reconnect: applied in both orders, also at the same check time', async (t) => {
  const s = stage(t);
  await connected(s);
  const pending = await s.service.rename('r', 'Latest');
  assert.equal(pending.name?.applied, false);
  await until(async () => (await s.records.load('r')).applied === 1, 'the name to be shown');
  const applied = await s.service.view('r');
  assert.equal(applied.checkedAt, pending.checkedAt, 'control: no new check, so the check time cannot order them');
  assert.equal(applied.name?.revision, pending.name?.revision, 'control: the same name revision');
  for (const shown of bothOrders(pending, applied)) {
    assert.deepEqual(shown.name, { text: 'Latest', revision: 1, applied: true });
    assert.equal(shown.attachCommand, 'attach $1');
  }
});

test('pending then applied by Reconnect: applied in both orders, with the newer check', async (t) => {
  const s = stage(t);
  await connected(s);
  s.see({ kind: 'disconnected', why: 'the socket is gone', repairable: true });
  s.answer({ kind: 'failed', why: 'no answer' });
  s.tick();
  await s.service.reconnect('r').catch(() => undefined);
  const pending = await s.service.rename('r', 'Latest');
  s.see({ kind: 'connected' });
  s.answer({ kind: 'applied' });
  s.tick();
  const applied = await s.service.reconnect('r');
  assert.equal(applied.name?.applied, true);
  for (const shown of bothOrders(pending, applied)) {
    assert.deepEqual([shown.state, shown.name?.applied, shown.name?.problem, shown.checkedAt], ['connected', true, undefined, applied.checkedAt]);
  }
});

test('pending then failed at the same check time: the problem stays in both orders', async (t) => {
  const s = stage(t);
  await connected(s);
  s.answer({ kind: 'failed', why: 'fixture refusal' });
  const pending = await s.service.rename('r', 'Latest');
  await until(async () => (await s.records.load('r')).nameProblem !== undefined, 'the refusal to be saved');
  const failed = await s.service.view('r');
  assert.equal(failed.checkedAt, pending.checkedAt, 'control: the same check time');
  for (const shown of bothOrders(pending, failed)) {
    assert.equal(shown.name?.applied, false);
    assert.equal(shown.name?.problem, 'not shown yet: fixture refusal. Rails tries again');
  }
});

test('applied, then a new session before its first check: pending and unchecked in both orders', async (t) => {
  const s = stage(t);
  await connected(s);
  await s.service.rename('r', 'Latest');
  await until(async () => (await s.records.load('r')).applied === 1, 'the name to be shown');
  const applied = await s.service.view('r');
  assert.equal(applied.name?.applied, true);
  // A launch binds the run to another session; nothing was checked there yet.
  await s.records.decide('r', (r) => bindingFound(r, second, T0 + 5));
  const reset = await s.service.view('r');
  assert.equal(reset.checkedAt, undefined, 'control: no check time to order by');
  for (const shown of bothOrders(applied, reset)) {
    assert.deepEqual([shown.state, shown.name?.applied, shown.attachCommand, shown.checkedAt], ['disconnected', false, undefined, undefined]);
  }
});

test('the revision goes on across a restart and only with a saved change; a record from before it counts as 0', async (t) => {
  const s = stage(t);
  writeFileSync(path.join(s.dir, 'terminal.json'), JSON.stringify({ applied: 0, name: { text: 'Old', revision: 4, at: new Date(T0).toISOString() } }));
  const legacy = await s.service.view('r');
  assert.deepEqual([legacy.revision, legacy.name?.text], [0, 'Old']);
  await connected(s);
  const before = await s.service.view('r');
  assert.equal(before.revision, 1);
  assert.equal((await s.records.decide('r', (r) => r)).revision, 1, 'nothing changed, nothing saved');
  // Another process reads the same directory, as after a restart.
  const fresh = s.open();
  assert.equal((await fresh.service.view('r')).revision, 1, 'a fresh reader sees the same revision');
  const renamed = await fresh.service.rename('r', 'New');
  assert.ok(renamed.revision > before.revision, 'later than any view made before the restart');
  assert.equal(reconcileTerminal(renamed, before).name?.text, 'New');
});
