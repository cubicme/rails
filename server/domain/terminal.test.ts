// Which session a launch belongs to, and which servers it must not bring back. Without any terminal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TerminalServer, TerminalSession } from '../interfaces';
import { accessSeen, bindingFound, checkDue, emptyRecord, launchBound, launchPlace, nameAnswered, nameDue, nameRequested, replacementOf, replacementSeen, type TerminalRecord } from './terminal';

const server = (pid: number): TerminalServer => ({ path: '/s', boot: 'b', pid, startedAt: pid });
const on = (pid: number, session = '$1'): TerminalSession => ({ server: server(pid), session });
const bound = (to: TerminalSession, record: TerminalRecord = emptyRecord()) => bindingFound(record, to, 0);
const replaced = (what: TerminalSession, record: TerminalRecord = emptyRecord()) => replacementSeen(record, what, 'another server listens', 0);

test('a launch goes to its own session, else to the one that the latest launch of the run went to', () => {
  const record = bound(on(3));
  assert.deepEqual(launchPlace(record, on(1)).binding, on(1));
  assert.deepEqual(launchPlace(record, undefined).binding, on(3));
  assert.equal('binding' in launchPlace(emptyRecord(), undefined), false);
});

test('a launch takes the run to its session before it is opened: a session that ended or was replaced says nothing about the new one', () => {
  for (const last of ['ended', 'replaced'] as const) {
    let before = nameAnswered(nameRequested(bound(on(1)), 'n', 0), 1, { kind: 'applied' });
    before = accessSeen(before, { kind: last, why: 'x' }, 0);
    assert.equal(checkDue(before, 1), false, 'control: nothing more is asked about the old one');
    const moved = launchBound(before, on(2), launchPlace(before, undefined), 1)!;
    assert.deepEqual([moved.binding, moved.access, checkDue(moved, 1), nameDue(moved)?.text], [on(2), undefined, true, 'n']);
    assert.equal(replacementOf(moved, on(1))?.why, last === 'replaced' ? 'x' : undefined, 'what was refused stays refused');
    // Late words about the old one.
    for (const late of [{ kind: 'ended', why: 'x' }, { kind: 'connected' }, { kind: 'replaced', why: 'x' }] as const) {
      const after = accessSeen(moved, late, 2, on(1));
      assert.deepEqual([after.binding, after.access, nameDue(after)?.text], [on(2), undefined, 'n'], late.kind);
    }
  }
});

test('a launch that another one has overtaken cannot take the run back', () => {
  const first = emptyRecord(), place = launchPlace(first, undefined), overtaken = launchBound(first, on(2), place, 0)!;
  assert.equal(launchBound(overtaken, on(1), place, 1), undefined, 'it found a server that ended since');
  assert.equal(launchBound(overtaken, on(2), place, 1), overtaken, 'both found the same one');
  const old = bound(on(1)), stale = launchPlace(old, on(1)), moved = launchBound(old, on(2), stale, 0)!;
  assert.equal(launchBound(moved, on(1), stale, 1), undefined);
  assert.deepEqual(launchBound(moved, on(3), launchPlace(moved, on(1)), 1)?.binding, on(3), 'one that knows where the run is can');
});

test('a replacement refuses repair however the launch came to the server, also when another server is bound now', () => {
  for (const record of [replaced(on(1)), replaced(on(1), bound(on(1))), replaced(on(1), bound(on(9)))]) {
    for (const own of [on(1), on(9), undefined]) {
      assert.match(launchPlace(record, own).repairRefusal(server(1)) ?? '', /another server listens/, JSON.stringify({ record, own }));
    }
  }
});

test('a replacement says nothing about another server, or about another session that is known on the same one', () => {
  const record = replaced(on(1));
  assert.equal(launchPlace(record, undefined).repairRefusal(server(2)), undefined);
  assert.equal(launchPlace(record, undefined).repairRefusal({ ...server(1), boot: 'next' }), undefined);
  assert.equal(launchPlace(record, on(1, '$5')).repairRefusal(server(1)), undefined);
  assert.equal(launchPlace(bound(on(1, '$5'), record), undefined).repairRefusal(server(1)), undefined);
});

test('ordinary loss refuses nothing', () => {
  const lost = accessSeen(bound(on(1)), { kind: 'disconnected', why: 'no socket', repairable: true }, 0);
  for (const record of [lost, emptyRecord()]) for (const own of [undefined, on(1)]) assert.equal(launchPlace(record, own).repairRefusal(server(1)), undefined);
});
