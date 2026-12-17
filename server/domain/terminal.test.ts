// Which session a launch belongs to, and which servers it must not bring back. Without any terminal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TerminalLookup, TerminalServer, TerminalSession } from '../interfaces';
import { accessSeen, bindingFound, emptyRecord, launchPlace, replacementSeen, type TerminalRecord } from './terminal';

const server = (pid: number): TerminalServer => ({ path: '/s', boot: 'b', pid, startedAt: pid });
const on = (pid: number, session = '$1'): TerminalSession => ({ server: server(pid), session });
const none: TerminalLookup = { kind: 'none' }, unknown: TerminalLookup = { kind: 'unknown', why: 'EACCES' };
const known = (terminal: TerminalSession): TerminalLookup => ({ kind: 'known', terminal });
const bound = (to: TerminalSession, record: TerminalRecord = emptyRecord()) => bindingFound(record, to, 0);
const replaced = (what: TerminalSession, record: TerminalRecord = emptyRecord()) => replacementSeen(record, what, 'another server listens', 0);

test('a launch goes to its own session, else to that of the latest other attempt, else to the one of the run', () => {
  const record = bound(on(3));
  assert.deepEqual(launchPlace(record, on(1), known(on(2))).binding, on(1));
  assert.deepEqual(launchPlace(record, undefined, known(on(2))).binding, on(2));
  for (const last of [none, unknown]) assert.deepEqual(launchPlace(record, undefined, last).binding, on(3));
  assert.equal('binding' in launchPlace(emptyRecord(), undefined, none), false);
});

test('a replacement refuses repair however the launch came to the server, also when another server is bound now', () => {
  for (const record of [replaced(on(1)), replaced(on(1), bound(on(1))), replaced(on(1), bound(on(9)))]) {
    for (const [own, last] of [[on(1), none], [undefined, known(on(1))], [undefined, known(on(9))], [on(9), none], [undefined, none], [undefined, unknown]] as const) {
      assert.match(launchPlace(record, own, last).repairRefusal(server(1)) ?? '', /another server listens/, JSON.stringify({ record, own, last }));
    }
  }
});

test('a replacement says nothing about another server, or about another session that is known on the same one', () => {
  const record = replaced(on(1));
  assert.equal(launchPlace(record, undefined, none).repairRefusal(server(2)), undefined);
  assert.equal(launchPlace(record, undefined, none).repairRefusal({ ...server(1), boot: 'next' }), undefined);
  assert.equal(launchPlace(record, on(1, '$5'), none).repairRefusal(server(1)), undefined);
  assert.equal(launchPlace(bound(on(1, '$5'), record), undefined, none).repairRefusal(server(1)), undefined);
});

test('ordinary loss refuses nothing. An attempt that cannot be read does, for a server that the run is not known to have used', () => {
  const lost = accessSeen(bound(on(1)), { kind: 'disconnected', why: 'no socket', repairable: true }, 0);
  for (const last of [none, unknown, known(on(1))]) assert.equal(launchPlace(lost, undefined, last).repairRefusal(server(1)), undefined);
  assert.equal(launchPlace(emptyRecord(), undefined, none).repairRefusal(server(1)), undefined, 'a first launch');
  assert.equal(launchPlace(emptyRecord(), on(1), unknown).repairRefusal(server(1)), undefined, 'its own session is known');
  assert.match(launchPlace(emptyRecord(), undefined, unknown).repairRefusal(server(1)) ?? '', /EACCES/);
  assert.match(launchPlace(lost, undefined, unknown).repairRefusal(server(2)) ?? '', /EACCES/);
});
