// Which session a launch belongs to, and which servers it must not bring back. Without any terminal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TerminalServer, TerminalSession } from '../interfaces';
import type { CloseDelivery, CloseUnreadable } from '../../shared/close';
import { accessSeen, bindingFound, checkDue, emptyRecord, launchBound, launchPlace, nameAnswered, nameDue, nameRequested, replacementOf, replacementSeen, waitingClose, type TerminalRecord } from './terminal';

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

// ---- waiting closes (C1, R7) --------------------------------------------------------------------------------------------------

const delivery = (over: Partial<CloseDelivery> = {}): CloseDelivery => ({
  attempt: 'a0', request: 'q1', revision: 2, state: 'waiting', since: 'T', tries: 1, nextTryAt: 'T2', reason: 'cannot be reached', action: 'exit-by-hand', ...over,
});
const unreadable = (held?: CloseDelivery): CloseUnreadable => ({
  attempt: 'a0', state: 'unreadable', revision: 3, since: 'T', tries: 1, nextTryAt: 'T2', reason: 'cannot read the request', action: 'exit-by-hand', ...(held ? { held } : {}),
});
const disconnectedRecord = (to: TerminalSession) => accessSeen(bound(to), { kind: 'disconnected', why: 'socket gone', repairable: true }, 0);

test('a close of a step whose own binding was replaced offers only Cancel and says R7, whatever the delivery is doing; after restart too, since it is all saved', () => {
  const mine = on(7);
  const record = replaced(mine, bound(mine));
  for (const close of [delivery(), delivery({ state: 'sent', action: 'exit-by-hand' }), delivery({ action: 'repair' }), unreadable(delivery({ messageSaved: true })), delivery({ state: 'refused', action: 'cancel' })]) {
    const shown = waitingClose(close, record, mine)!;
    assert.deepEqual([shown.actions, shown.replaced, shown.reason], [['cancel'], true, close.reason], close.state);
  }
  // A replacement that the close itself saw (refused) is R7 even when the attempt's binding cannot be read now.
  assert.equal(waitingClose(delivery({ state: 'refused', action: 'cancel' }), emptyRecord())!.replaced, true);
});

test('a replacement of another binding of the run, or none, leaves the close its own advice; Reconnect is offered only for the binding it repairs', () => {
  const old = on(7), later = on(8, '$2');
  const record = replaced(old, bound(later, bound(old)));
  assert.deepEqual(waitingClose(delivery(), record, later), { state: 'waiting', since: 'T', reason: 'cannot be reached', nextTryAt: 'T2', actions: ['exit-by-hand', 'cancel'] });
  assert.deepEqual(waitingClose(delivery({ action: 'repair' }), disconnectedRecord(later), later)!.actions, ['repair', 'cancel']);
  assert.deepEqual(waitingClose(delivery({ action: 'repair' }), disconnectedRecord(later), old)!.actions, ['cancel'], 'Reconnect repairs another session');
  assert.deepEqual(waitingClose(delivery({ action: 'repair' }), disconnectedRecord(later))!.actions, ['repair', 'cancel'], 'unknown binding: as before');
});

test('without the step\'s binding, a replacement that the run saw withholds typing and repair: Cancel only, with mayBeReplaced and not replaced', () => {
  const old = on(7), later = on(8, '$2');
  const closes = [delivery({ messageSaved: true }), delivery({ state: 'sent', action: 'exit-by-hand' }), delivery({ action: 'repair' }), unreadable(delivery({ messageSaved: true }))];
  // The replaced binding is the current one; or it was, and the run went on to a later session that can be repaired now.
  const records = { current: replaced(old, bound(old)), retained: accessSeen(bound(later, replaced(old, bound(old))), { kind: 'disconnected', why: 'socket gone', repairable: true }, 0) };
  for (const [which, record] of Object.entries(records)) for (const close of closes) {
    const shown = waitingClose(close, record)!;
    assert.deepEqual([shown.actions, shown.mayBeReplaced, shown.replaced, shown.reason, shown.since, shown.nextTryAt], [['cancel'], true, undefined, close.reason, 'T', 'T2'], `${which} ${close.state} ${close.action}`);
    assert.equal(shown.messageSaved, close.state === 'unreadable' ? undefined : (close.messageSaved || undefined), 'the saved evidence stays as it is');
    // The same record with the step's binding known: R7 for the replaced one, its own advice for the later one.
    assert.deepEqual([waitingClose(close, record, old)!.replaced, waitingClose(close, record, old)!.mayBeReplaced, waitingClose(close, record, old)!.actions], [true, undefined, ['cancel']]);
    const own = waitingClose(close, record, later)!;
    assert.equal(own.mayBeReplaced, undefined);
    assert.equal(own.replaced, undefined);
  }
  assert.deepEqual(waitingClose(delivery({ action: 'repair' }), records.retained, later)!.actions, ['repair', 'cancel'], 'a known later session is repaired');
  // A close that saw the replacement itself (refused) is proven: replaced, not mayBeReplaced.
  const refused = waitingClose(delivery({ state: 'refused', action: 'cancel' }), records.current)!;
  assert.deepEqual([refused.replaced, refused.mayBeReplaced], [true, undefined]);
});

test('the message counts as saved only for the request being delivered, never while the request cannot be read', () => {
  const record = bound(on(7));
  assert.equal(waitingClose(delivery({ messageSaved: true }), record, on(7))!.messageSaved, true);
  assert.equal(waitingClose(delivery(), record, on(7))!.messageSaved, undefined);
  assert.equal(waitingClose(unreadable(delivery({ messageSaved: true })), record, on(7))!.messageSaved, undefined, 'the agent may have ended another turn');
  assert.equal(waitingClose(delivery({ state: 'refused', action: 'cancel', messageSaved: true }), record, on(7))!.messageSaved, true);
});
