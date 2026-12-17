import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TerminalView } from '../../shared/api';
import { reconcileTerminal } from './terminalView';

const view = (over: Partial<TerminalView>): TerminalView => ({ runId: 'r1', state: 'connected', actions: ['attach'], closes: [], ...over });
const name = (text: string, revision: number, applied = true) => ({ text, revision, applied });
const t1 = '2026-12-18T09:00:10.000Z';
const t2 = '2026-12-18T09:00:20.000Z';

test('the first view, and a view of another run, are taken as they are', () => {
  const a = view({ name: name('A', 3) });
  assert.equal(reconcileTerminal(undefined, a), a);
  const other = view({ runId: 'r2', name: name('B', 1) });
  assert.equal(reconcileTerminal(a, other), other);
});

test('the name with the higher revision stays, whatever the order', () => {
  const older = view({ checkedAt: t2, name: name('First', 1) });
  const newer = view({ checkedAt: t1, name: name('Latest', 2, false) });
  assert.deepEqual(reconcileTerminal(newer, older).name, name('Latest', 2, false));
  assert.deepEqual(reconcileTerminal(older, newer).name, name('Latest', 2, false));
  assert.deepEqual(reconcileTerminal(newer, view({ checkedAt: t2 })).name, name('Latest', 2, false), 'an unnamed view keeps the name');
  assert.deepEqual(reconcileTerminal(view({ name: name('Latest', 2, false) }), view({ name: name('Latest', 2, true) })).name, name('Latest', 2, true), 'the same revision: the view that came last says whether it is applied');
});

test('the access facts and closes of the later check stay; without check times the arriving view wins', () => {
  const connected = view({ checkedAt: t2, attachCommand: 'tmux attach', name: name('A', 1) });
  const disconnected = view({ state: 'disconnected', checkedAt: t1, actions: ['reconnect'], reason: 'gone', name: name('B', 2) });
  assert.deepEqual(reconcileTerminal(connected, disconnected), { ...connected, name: name('B', 2) });
  assert.deepEqual(reconcileTerminal(disconnected, connected), { ...connected, name: name('B', 2) });
  const unchecked = view({ state: 'disconnected', actions: ['reconnect'] });
  assert.deepEqual(reconcileTerminal(connected, unchecked), { ...unchecked, name: name('A', 1) });
});
