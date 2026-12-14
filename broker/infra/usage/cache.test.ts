import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assignment, UsageWindow } from '../../../shared/broker';
import { createBroker } from '../../application/broker';
import type { UsageSource } from '../../application/ports';
import { FakeUsageSource, FixedClock, MemoryAssignmentStore, SequenceIds, TEST_NOW, exhaustedWindow, testConfig } from '../../testing/fakes';
import { createUsageReader } from './cache';

const TTL = 300_000;
const WEEK: UsageWindow = { kind: 'weekly', label: 'Week', percent: 43, severity: 'normal', exhausted: false };

function setup(timeoutMs = 5_000) {
  const clock = new FixedClock();
  const work = new FakeUsageSource({ windows: [exhaustedWindow()], unavailableModels: [] });
  const chatgpt = new FakeUsageSource({ windows: [WEEK], unavailableModels: ['gpt-6-astra'] });
  const reader = createUsageReader({ 'claude-work': work, chatgpt }, { ttlMs: TTL, timeoutMs, clock });
  return { clock, work, chatgpt, reader };
}

/** Lets queued promise callbacks run until `ready` holds. */
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ready(), 'the condition never held');
}

test('every account is read and returned in the order of the sources', async () => {
  const { reader } = setup();

  assert.deepEqual(await reader.read(), [
    { accountId: 'claude-work', fetchedAt: TEST_NOW, windows: [exhaustedWindow()], unavailableModels: [] },
    { accountId: 'chatgpt', fetchedAt: TEST_NOW, windows: [WEEK], unavailableModels: ['gpt-6-astra'] },
  ]);
});

test('the cache serves a young read without calling the source, and reads again after the TTL or on refresh', async () => {
  const { clock, work, chatgpt, reader } = setup();

  await reader.read();
  clock.advance(TTL - 1);
  const young = await reader.read();
  assert.equal(work.fetches, 1);
  assert.equal(chatgpt.fetches, 1);
  assert.deepEqual(
    young.map((a) => a.fetchedAt),
    [TEST_NOW, TEST_NOW],
  );

  work.result = { windows: [], unavailableModels: [] };
  clock.advance(1);
  const old = await reader.read();
  assert.equal(work.fetches, 2);
  assert.equal(chatgpt.fetches, 2);
  assert.deepEqual(old[0].windows, []);
  assert.equal(old[0].fetchedAt, new Date(Date.parse(TEST_NOW) + TTL).toISOString());

  await reader.read({ refresh: true });
  assert.equal(work.fetches, 3);
  assert.equal(chatgpt.fetches, 3);
});

test("a source that hangs is cut at the timeout and the account reads as unknown with the error, while the other account's usage is returned", async () => {
  const { work, reader } = setup(30);
  work.hold = true;

  const started = Date.now();
  const [claude, chatgpt] = await reader.read();

  assert.ok(Date.now() - started < 2_000, 'the read waited far past the timeout');
  assert.deepEqual(claude, {
    accountId: 'claude-work',
    fetchedAt: TEST_NOW,
    windows: [],
    unavailableModels: [],
    error: 'usage read timed out after 30 ms',
  });
  assert.equal(work.signals[0].aborted, true, 'the source was not told to stop');
  assert.equal(work.waiting, 0);
  assert.deepEqual(chatgpt.windows, [WEEK]);
  assert.equal(chatgpt.error, undefined);
});

test('a source that ignores its signal is still cut at the timeout', async () => {
  const deaf: UsageSource = { fetch: () => new Promise(() => {}) };
  const reader = createUsageReader({ 'claude-work': deaf }, { ttlMs: TTL, timeoutMs: 20, clock: new FixedClock() });

  const [claude] = await reader.read();

  assert.equal(claude.error, 'usage read timed out after 20 ms');
  assert.deepEqual(claude.windows, []);
});

test('a failed read gives a one-line error and is cached, so a dead source is not hit on every call', async () => {
  const { clock, work, reader } = setup();
  work.failure = 'claude: unexpected status 401\nsecond line';

  const [first] = await reader.read();
  clock.advance(TTL - 1);
  const [second] = await reader.read();

  assert.deepEqual(first, {
    accountId: 'claude-work',
    fetchedAt: TEST_NOW,
    windows: [],
    unavailableModels: [],
    error: 'claude: unexpected status 401',
  });
  assert.deepEqual(second, first);
  assert.equal(work.fetches, 1);
});

test('a source that throws at once still gives the account an error, never a thrown read', async () => {
  const broken: UsageSource = {
    fetch: () => {
      throw new Error('broken source');
    },
  };
  const reader = createUsageReader({ 'claude-work': broken }, { ttlMs: TTL, timeoutMs: 1_000, clock: new FixedClock() });

  const [claude] = await reader.read();

  assert.equal(claude.error, 'broken source');
});

test('two readers calling at once share one read per account', async () => {
  const { work, chatgpt, reader } = setup();
  work.hold = true;
  chatgpt.hold = true;

  const first = reader.read();
  const second = reader.read({ refresh: true });
  await until(() => work.waiting === 1 && chatgpt.waiting === 1);
  work.release();
  chatgpt.release();

  const [a, b] = await Promise.all([first, second]);
  assert.equal(work.fetches, 1);
  assert.equal(chatgpt.fetches, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a[1].windows, [WEEK]);
});

test('accounts are read in parallel: a slow account does not hold the start of the others', async () => {
  const { work, chatgpt, reader } = setup();
  work.hold = true;
  chatgpt.hold = true;

  const read = reader.read();
  await until(() => work.waiting === 1 && chatgpt.waiting === 1);
  chatgpt.release();
  work.release();

  assert.equal((await read).length, 2);
});

test('a caller changing what it got never changes the cache', async () => {
  const { reader } = setup();

  const [claude] = await reader.read();
  claude.windows.length = 0;
  claude.error = 'changed';

  const [again] = await reader.read();
  assert.deepEqual(again.windows, [exhaustedWindow()]);
  assert.equal(again.error, undefined);
});

test('a read whose exhausted window resets inside the TTL is read again once the reset has passed, and only that account', async () => {
  const { clock, work, chatgpt, reader } = setup();
  const reset = new Date(Date.parse(TEST_NOW) + 120_000).toISOString();
  work.result = { windows: [exhaustedWindow({ resetsAt: reset })], unavailableModels: [] };

  await reader.read();
  clock.advance(119_999);
  await reader.read();
  assert.equal(work.fetches, 1);

  work.result = { windows: [], unavailableModels: [] };
  clock.advance(1);
  const [claude] = await reader.read();
  assert.equal(work.fetches, 2);
  assert.deepEqual(claude.windows, []);
  assert.equal(chatgpt.fetches, 1);

  clock.advance(60_000);
  await reader.read();
  assert.equal(work.fetches, 2);
});

test('a provider that still says exhausted with the passed reset time is not read again until the TTL', async () => {
  const { clock, work, reader } = setup();
  const reset = new Date(Date.parse(TEST_NOW) + 120_000).toISOString();
  work.result = { windows: [exhaustedWindow({ resetsAt: reset })], unavailableModels: [] };

  await reader.read();
  clock.advance(120_000);
  await reader.read();
  clock.advance(60_000);
  await reader.read();
  assert.equal(work.fetches, 2);

  clock.advance(TTL);
  await reader.read();
  assert.equal(work.fetches, 3);
});

test('callers that come in together after a reset share one new read', async () => {
  const { clock, work, reader } = setup();
  work.result = { windows: [exhaustedWindow({ resetsAt: new Date(Date.parse(TEST_NOW) + 60_000).toISOString() })], unavailableModels: [] };
  await reader.read();
  clock.advance(60_000);
  work.hold = true;

  const first = reader.read();
  const second = reader.read();
  await until(() => work.waiting === 1);
  work.release();

  await Promise.all([first, second]);
  assert.equal(work.fetches, 2);
});

test('with the broker: after a reset inside the TTL a new key runs on the login, and a provider still out past its reset gets a check, never a past time', async () => {
  const clock = new FixedClock();
  const work = new FakeUsageSource({ windows: [exhaustedWindow({ resetsAt: '2026-11-02T09:05:00.000Z' })], unavailableModels: [] });
  const usage = createUsageReader({ 'claude-work': work }, { ttlMs: TTL, timeoutMs: 1_000, clock });
  const broker = createBroker({ config: testConfig(), usage, assignments: new MemoryAssignmentStore(), clock, ids: new SequenceIds() });
  const pinned = { model: 'opus', pin: { harness: 'claude', account: 'claude-work' } };
  const answer = (a: Assignment) => (a.kind === 'runner' ? a.runner.account : `none until ${a.retryAt}`);

  clock.advance(180_000);
  assert.equal(answer(await broker.requestRunner({ key: 'x', ...pinned })), 'none until 2026-11-02T09:05:00.000Z');

  clock.advance(180_000);
  assert.equal(answer(await broker.requestRunner({ key: 'y', ...pinned })), 'none until 2026-11-02T09:11:00.000Z');
  assert.equal(work.fetches, 2);

  work.result = { windows: [], unavailableModels: [] };
  clock.advance(120_000);
  assert.equal(answer(await broker.requestRunner({ key: 'z', ...pinned })), 'none until 2026-11-02T09:13:00.000Z');
  assert.equal(work.fetches, 2);
  clock.advance(TTL);
  assert.equal(answer(await broker.requestRunner({ key: 'w', ...pinned })), 'claude-work');
  assert.equal(work.fetches, 3);
});
