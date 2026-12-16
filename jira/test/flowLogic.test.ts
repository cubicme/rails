// The flow check's decisions on synthetic data (unit 5, acceptance 1 and 2).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertIsolatedRails, checkPages, comparePages, GuardRefusal, type Row } from '../checks/flowLogic';

const refusal = (reason: string) => (err: unknown) => err instanceof GuardRefusal && err.reason === reason;

/** A reader that only reads, and records what it was asked. */
const reading = (answers: Record<string, unknown>, asked: string[] = []) => async (url: string) => {
  asked.push(url);
  const list = url.slice(url.lastIndexOf('/') + 1);
  if (!(list in answers)) throw new Error('unreachable');
  return answers[list];
};

test('U05.1 a Rails that already has a run is refused after reading both lists', async () => {
  const asked: string[] = [];
  await assert.rejects(assertIsolatedRails('http://127.0.0.1:3391/api', reading({ runs: [{ id: 'r1' }], contexts: [] }, asked)), refusal('has_runs'));
  assert.deepEqual(asked, ['http://127.0.0.1:3391/api/runs', 'http://127.0.0.1:3391/api/contexts']);
});

test('U05.1 a Rails with a context is refused, an empty one is accepted', async () => {
  await assert.rejects(assertIsolatedRails('http://127.0.0.1:3391/api', reading({ runs: [], contexts: [{ id: 'c1' }] })), refusal('has_contexts'));
  await assertIsolatedRails('http://127.0.0.1:3391/api', reading({ runs: [], contexts: [] }));
  await assertIsolatedRails('http://localhost:3391/api/', reading({ runs: [], contexts: [] }));
});

test('U05.1 port 3001 is refused before any request, whatever the host spelling', async () => {
  for (const url of ['http://127.0.0.1:3001/api', 'http://localhost:3001/api', 'http://[::1]:3001/api', 'http://127.0.0.1:3001']) {
    const asked: string[] = [];
    await assert.rejects(assertIsolatedRails(url, reading({ runs: [], contexts: [] }, asked)), refusal('real_rails_port'), url);
    assert.deepEqual(asked, [], url);
  }
});

test('U05.1 a host that is not loopback, an address that is not a URL, an unreadable or odd answer is refused', async () => {
  const asked: string[] = [];
  await assert.rejects(assertIsolatedRails('http://192.0.2.1:3391/api', reading({ runs: [], contexts: [] }, asked)), refusal('not_loopback'));
  await assert.rejects(assertIsolatedRails('not a url', reading({}, asked)), refusal('not_loopback'));
  assert.deepEqual(asked, []);
  await assert.rejects(assertIsolatedRails('http://127.0.0.1:3391/api', reading({ contexts: [] })), refusal('unreachable'));
  await assert.rejects(assertIsolatedRails('http://127.0.0.1:3391/api', reading({ runs: { runs: [] }, contexts: [] })), refusal('not_a_list'));
  await assert.rejects(assertIsolatedRails('http://127.0.0.1:3391/api', reading({ runs: [], contexts: null })), refusal('not_a_list'));
});

test('U05.2 the same pages are equal; the same IDs reordered or split differently fail; other IDs are drift', () => {
  const app = [['3', '2'], ['1', '0']];
  assert.equal(comparePages(app, [['3', '2'], ['1', '0']]), 'equal');
  assert.equal(comparePages(app, [['2', '3'], ['1', '0']]), 'reordered');
  assert.equal(comparePages(app, [['3', '1'], ['2', '0']]), 'reordered');
  assert.equal(comparePages(app, [['3'], ['2', '1', '0']]), 'reordered');
  assert.equal(comparePages(app, [['9', '2'], ['1', '0']]), 'drift');
  assert.equal(comparePages(app, [['3', '2']]), 'drift');
  assert.equal(comparePages([], []), 'equal');
});

const row = (n: number, key = `UMP-${n}`, created = `2026-01-${String(30 - n).padStart(2, '0')}T00:00:00.000Z`): Row => ({ id: String(n), key, created });

test('U05.3 two full ordered pages pass; duplicates, wrong order, another project and short pages are named', () => {
  assert.equal(checkPages([[row(1), row(2)], [row(3), row(4)]], 2, 'UMP').outcome, 'pass');
  assert.equal(checkPages([[row(1), row(2)], [row(2), row(4)]], 2, 'UMP').outcome, 'fail');
  assert.equal(checkPages([[row(2), row(1)], [row(3), row(4)]], 2, 'UMP').outcome, 'fail');
  assert.equal(checkPages([[row(1), row(2)], [row(3), row(4, 'OTHER-4')]], 2, 'UMP').outcome, 'fail');
  assert.equal(checkPages([[row(1), row(2)]], 2, 'UMP').outcome, 'short');
  assert.equal(checkPages([[row(1), row(2)], [row(3)]], 2, 'UMP').outcome, 'short');
  assert.equal(checkPages([], 2, 'UMP').outcome, 'short');
});
