import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CloseDelivery, CloseRequest } from '../../shared/close';
import { decideClose, deliveryOf, exitAnswered, isCloseDue, requestUnreadable } from './close';

const T0 = Date.parse('2026-12-16T09:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const request: CloseRequest = { attempt: 'a1', id: 'r1', at: iso(0), notBefore: iso(1000) };
const fresh = deliveryOf(request, undefined);
const sending = decideClose(fresh, { kind: 'ready' }, T0 + 1000).delivery;
const answerTo = ({ request: id, revision }: CloseDelivery, answer: Parameters<typeof exitAnswered>[1]['answer']) => ({ request: id, revision, answer });

test('nothing is typed before the delay of the hook has passed', () => {
  assert.deepEqual([isCloseDue(fresh, T0 + 999), isCloseDue(fresh, T0 + 1000)], [false, true]);
  assert.deepEqual([fresh.state, fresh.since, fresh.tries], ['waiting', iso(0), 0]);
  assert.equal(deliveryOf(request, sending), sending, 'the same request goes on where it was');
});

test('keys that the terminal took are not typed again; when the agent still runs, the owner is told', () => {
  const sent = exitAnswered(sending, answerTo(sending, { kind: 'sent' }), T0 + 1100)!;
  assert.deepEqual([sent.state, sent.reason, isCloseDue(sent, T0 + 11_099)], ['sent', undefined, false]);
  const later = decideClose(sent, { kind: 'ready' }, T0 + 11_100);
  assert.deepEqual([later.type, later.delivery.state, later.delivery.action, isCloseDue(later.delivery, T0 + 1e9)], [false, 'sent', 'exit-by-hand', false]);
  assert.match(later.delivery.reason ?? '', /typed \/exit .* still runs/);
});

test('an unreachable terminal is tried again, later each time, with the reason and what helps', () => {
  let d = fresh, now = T0 + 1000;
  const waits: number[] = [];
  for (let n = 0; n < 8; n++) {
    const next = decideClose(d, { kind: 'unreachable', why: 'its socket is missing', repairable: true }, now);
    assert.equal(next.type, false);
    d = next.delivery;
    waits.push((Date.parse(d.nextTryAt!) - now) / 1000);
    now = Date.parse(d.nextTryAt!);
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 32, 60, 60, 60]);
  assert.deepEqual([d.state, d.action, d.since], ['waiting', 'repair', iso(0)]);
  assert.match(d.reason!, /its socket is missing/);
  assert.equal(decideClose(d, { kind: 'unreachable', why: 'no answer', repairable: false }, now).delivery.action, undefined, 'it can only be waited for');
  assert.equal(decideClose(d, { kind: 'ready' }, now).type, true);
});

test('R7: a terminal that was replaced is final for this request, and nothing is ever typed', () => {
  const { type, delivery } = decideClose(fresh, { kind: 'replaced', why: 'another server listens' }, T0 + 1000);
  assert.deepEqual([type, delivery.state, delivery.action, isCloseDue(delivery, T0 + 1e12)], [false, 'refused', 'cancel', false]);
});

test('found half done after a restart, or without an answer, it is typed again only once the first keys had time to arrive', () => {
  assert.deepEqual([isCloseDue(sending, T0 + 10_999), isCloseDue(sending, T0 + 11_000)], [false, true]);
  assert.equal(decideClose(sending, { kind: 'ready' }, T0 + 11_000).type, true);
  const doubtful = exitAnswered(sending, answerTo(sending, { kind: 'unknown', why: 'timed out' }), T0 + 1100)!;
  assert.deepEqual([doubtful.state, doubtful.tries], ['waiting', 1]);
  assert.match(doubtful.reason!, /cannot tell whether it arrived: timed out/);
});

test('an answer for an earlier state or an earlier turn changes nothing', () => {
  const again = decideClose(sending, { kind: 'ready' }, T0 + 11_000).delivery;
  assert.equal(exitAnswered(again, answerTo(sending, { kind: 'sent' }), T0 + 12_000), undefined);
  const turn2 = deliveryOf({ ...request, id: 'r2', at: iso(9000), notBefore: iso(10_000) }, sending);
  assert.deepEqual([turn2.state, turn2.revision, turn2.nextTryAt], ['waiting', sending.revision + 1, iso(10_000)]);
  assert.equal(exitAnswered(turn2, answerTo(sending, { kind: 'sent' }), T0 + 12_000), undefined);
});

// Unit 5 check 10 (close-request-read-error).
test('a request that cannot be read holds what was under way, backs off, and never stands for a request', () => {
  const sent = exitAnswered(sending, answerTo(sending, { kind: 'sent' }), T0 + 1100)!;
  const first = requestUnreadable({ attempt: 'a1', saved: sent }, 'close.json: EACCES', T0 + 2000);
  assert.deepEqual([first.state, first.revision, first.held, first.since, first.tries, first.action], ['unreadable', sent.revision + 1, sent, iso(2000), 1, 'exit-by-hand']);
  let hold = first, now = T0 + 2000;
  const waits: number[] = [];
  for (let n = 0; n < 7; n++) {
    waits.push((Date.parse(hold.nextTryAt) - now) / 1000);
    now = Date.parse(hold.nextTryAt);
    hold = requestUnreadable({ attempt: 'a1', saved: hold }, 'close.json: EACCES', now);
  }
  assert.deepEqual([waits, hold.held, hold.since], [[2, 4, 8, 16, 32, 60, 60], sent, iso(2000)]);
  assert.match(hold.reason, /cannot read .*EACCES/);
  const back = deliveryOf(request, hold);
  assert.deepEqual(back, { ...sent, revision: hold.revision + 1 }, 'the same request goes on as it was, with a newer revision');
  assert.equal(exitAnswered(hold, answerTo(sending, { kind: 'sent' }), now), undefined, 'no answer counts for it');
  assert.equal(exitAnswered(back, answerTo(sending, { kind: 'sent' }), now), undefined, 'nor for what it held');
  const other = deliveryOf({ ...request, id: 'r2', at: iso(9000), notBefore: iso(10_000) }, hold);
  assert.deepEqual([other.request, other.state, other.revision, other.tries, other.nextTryAt], ['r2', 'waiting', hold.revision + 1, 0, iso(10_000)]);
  const none = requestUnreadable({ attempt: 'a1', saved: undefined }, 'close.json: EACCES', T0);
  assert.deepEqual([none.revision, 'held' in none, deliveryOf(request, none).state, deliveryOf(request, none).revision], [1, false, 'waiting', 2]);
});

test('a delivery keeps whether the hook of its own request saved the message, through every change; another turn starts from its own request', () => {
  const saved = deliveryOf({ ...request, messageSaved: true }, undefined);
  assert.equal(saved.messageSaved, true);
  const typing = decideClose(saved, { kind: 'ready' }, T0 + 1000).delivery;
  const refused = decideClose(saved, { kind: 'replaced', why: 'another server listens' }, T0 + 1000).delivery;
  const later = exitAnswered(typing, answerTo(typing, { kind: 'unknown', why: 'timeout' }), T0 + 2000)!;
  assert.deepEqual([typing.messageSaved, refused.messageSaved, later.messageSaved], [true, true, true]);
  assert.doesNotMatch(refused.reason!, /saved/, 'the reason claims nothing about the message');
  for (const messageSaved of [false, undefined]) {
    assert.equal('messageSaved' in deliveryOf({ ...request, id: 'r2', messageSaved }, saved), false, `a request with ${messageSaved} proves no save`);
  }
  assert.equal('messageSaved' in deliveryOf(request, undefined), false, 'an older hook proves nothing');
});
