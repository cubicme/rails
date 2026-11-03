// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/hooks/availabilityStore.test.ts
// The store's rules (PLAN.md, "Round 8: the usage sidebar"). The clock and the timers are fakes the
// test moves by hand, and the broker answers only when the test says, so nothing here waits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountAvailability } from '../../../shared/broker';
import type { BrokerPort } from '../ports/broker';
import { availabilityStore, createAvailabilityStore, type AvailabilityStore } from './availabilityStore';

const INTERVAL = 120_000;
const SECOND = 1000;

const usage = (accountId: string, percent: number): AccountAvailability => ({
  accountId,
  fetchedAt: '2026-11-03T00:00:00.000Z',
  windows: [{ kind: 'session', label: 'Session', percent, severity: 'normal', exhausted: false }],
  unavailableModels: [],
});
const WORK = [usage('claude-work', 40)];
const LATER = [usage('claude-work', 55)];

/** A clock and timers the test moves by hand. */
function fakeTime(start = Date.parse('2026-11-03T09:00:00.000Z')) {
  let time = start;
  let next = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  return {
    now: () => time,
    setTimeout: (fn: () => void, ms: number): unknown => {
      const id = next++;
      timers.set(id, { due: time + ms, fn });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      timers.delete(handle as number);
    },
    /** How many timers wait to run. */
    pending: () => timers.size,
    /** Moves the clock by `ms`, running each timer that falls due on the way, in order. */
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].due;
        due[1].fn();
        await settle();
      }
      time = end;
      await settle();
    },
  };
}

/** Lets the promise callbacks that are ready run. No time passes. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Ask {
  refresh: boolean;
  answer(value: AccountAvailability[]): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/** A broker whose availability answers only when the test says. `asks` lists every call, oldest first. */
function slowBroker() {
  const asks: Ask[] = [];
  const port: BrokerPort = {
    catalog: () => Promise.reject(new Error('the store does not read the catalog')),
    assignments: () => Promise.reject(new Error('the store does not read assignments')),
    availability: (refresh?: boolean) =>
      new Promise<AccountAvailability[]>((resolve, reject) => {
        asks.push({
          refresh: refresh === true,
          answer: async (value) => {
            resolve(value);
            await settle();
          },
          fail: async (error) => {
            reject(error);
            await settle();
          },
        });
      }),
  };
  /** The last call, which the test answers. */
  const last = (): Ask => {
    const ask = asks.at(-1);
    assert.ok(ask, 'the broker was asked');
    return ask;
  };
  return { port, asks, last };
}

function setup() {
  const time = fakeTime();
  const broker = slowBroker();
  const store = createAvailabilityStore(broker.port, {
    intervalMs: INTERVAL,
    now: time.now,
    setTimeout: time.setTimeout,
    clearTimeout: time.clearTimeout,
  });
  return { time, broker, store };
}

/** A listener that counts its calls. */
function listen(store: AvailabilityStore) {
  let calls = 0;
  const leave = store.subscribe(() => {
    calls += 1;
  });
  return { leave, calls: () => calls };
}

test('the first listener starts a read; a second listener joining during it starts none and gets the same answer', async () => {
  const { time, broker, store } = setup();
  assert.equal(broker.asks.length, 0, 'no read before anyone listens');
  assert.equal(store.snapshot().reading, false);

  const first = listen(store);
  assert.equal(broker.asks.length, 1);
  assert.equal(broker.last().refresh, false, 'a plain read uses the broker cache');
  assert.equal(store.snapshot().reading, true);

  const second = listen(store);
  assert.equal(broker.asks.length, 1, 'the second listener shares the read in flight');

  await time.advance(2 * SECOND);
  await broker.last().answer(WORK);
  assert.ok(first.calls() > 0 && second.calls() > 0, 'both listeners hear the answer');
  assert.deepEqual(store.snapshot(), { availability: WORK, error: undefined, reading: false, answeredAt: time.now() });
  first.leave();
  second.leave();
});

test('while someone listens the store reads again one interval after each answer; after the last listener leaves, no read happens', async () => {
  const { time, broker, store } = setup();
  const first = listen(store);
  // The answer takes 5 s: the interval counts from the answer, not from the ask.
  await time.advance(5 * SECOND);
  await broker.last().answer(WORK);

  await time.advance(INTERVAL - 1);
  assert.equal(broker.asks.length, 1);
  await time.advance(1);
  assert.equal(broker.asks.length, 2);
  assert.equal(broker.last().refresh, false);
  await broker.last().answer(LATER);
  assert.equal(store.snapshot().availability, LATER);

  const second = listen(store);
  first.leave();
  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 3, 'one listener left is enough to keep reading');
  await broker.last().answer(WORK);

  second.leave();
  assert.equal(time.pending(), 0, 'no timer is left behind');
  await time.advance(10 * INTERVAL);
  assert.equal(broker.asks.length, 3, 'nothing reads when nobody looks');
});

test('a listener that leaves and comes back within the interval gets the last answer and starts no read', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  await broker.last().answer(WORK);
  const answeredAt = time.now();
  page.leave();

  // Moving to the next page: the old one stops listening, the new one starts.
  await time.advance(INTERVAL - 10 * SECOND);
  const next = listen(store);
  assert.equal(broker.asks.length, 1, 'no read');
  assert.equal(store.snapshot().availability, WORK);
  assert.equal(store.snapshot().reading, false);
  assert.equal(store.snapshot().answeredAt, answeredAt);

  // The next read still comes one interval after that answer.
  await time.advance(10 * SECOND - 1);
  assert.equal(broker.asks.length, 1);
  await time.advance(1);
  assert.equal(broker.asks.length, 2);
  await broker.last().answer(LATER);
  next.leave();
});

test('a listener that comes back after the interval, or before any answer, gets a read at once', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  await broker.last().answer(WORK);
  page.leave();

  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 1, 'nobody looked, so nothing read');
  const back = listen(store);
  assert.equal(broker.asks.length, 2);
  assert.equal(broker.last().refresh, false);
  assert.equal(store.snapshot().availability, WORK, 'the old answer shows while the new one comes');
  await broker.last().answer(LATER);
  back.leave();

  // A store whose first read failed has no answer to give, so a listener that comes back reads again.
  const fresh = setup();
  const first = listen(fresh.store);
  await fresh.broker.last().fail(new Error('broker unreachable'));
  first.leave();
  await fresh.time.advance(SECOND);
  const again = listen(fresh.store);
  assert.equal(fresh.broker.asks.length, 2);
  await fresh.broker.last().answer(WORK);
  again.leave();
});

test('refresh() asks with refresh = true and the next scheduled read is one interval after its answer', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  await broker.last().answer(WORK);

  await time.advance(30 * SECOND);
  store.refresh();
  assert.equal(broker.asks.length, 2);
  assert.equal(broker.last().refresh, true, 'the broker reads the providers, not its cache');
  assert.equal(store.snapshot().reading, true);
  await time.advance(2 * SECOND);
  await broker.last().answer(LATER);
  assert.equal(store.snapshot().availability, LATER);
  assert.equal(store.snapshot().answeredAt, time.now());

  // The read that was due an interval after the first answer moved to an interval after the refresh.
  await time.advance(INTERVAL - 1);
  assert.equal(broker.asks.length, 2);
  await time.advance(1);
  assert.equal(broker.asks.length, 3);
  assert.equal(broker.last().refresh, false);
  await broker.last().answer(WORK);
  page.leave();
});

test('refresh() during a read does not overlap: it waits for the answer and then reads fresh', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  store.refresh();
  store.refresh();
  assert.equal(broker.asks.length, 1, 'one read at a time');

  await broker.last().answer(WORK);
  assert.equal(broker.asks.length, 2, 'the refresh starts when the read ends, once for both clicks');
  assert.equal(broker.last().refresh, true);
  assert.equal(store.snapshot().availability, WORK);
  assert.equal(store.snapshot().reading, true);

  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 2, 'no timer runs while the refresh is out');
  await broker.last().answer(LATER);
  assert.equal(store.snapshot().availability, LATER);
  assert.equal(store.snapshot().reading, false);
  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 3);
  await broker.last().answer(WORK);
  page.leave();
});

test('a refresh queued during a read is dropped when the last listener leaves before the answer', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  store.refresh();
  page.leave();

  await broker.last().answer(WORK);
  assert.equal(broker.asks.length, 1, 'nobody looks, so the refresh does not run');
  assert.equal(store.snapshot().availability, WORK, 'the answer of the read already out is kept');
  assert.equal(store.snapshot().reading, false);
  assert.equal(time.pending(), 0, 'and nothing is planned');
  await time.advance(10 * INTERVAL);
  assert.equal(broker.asks.length, 1);
});

for (const [outcome, settleRead] of [
  ['answers', (ask: Ask) => ask.answer(WORK)],
  ['fails', (ask: Ask) => ask.fail(new Error('broker unreachable'))],
] as const) {
  test(`a refresh dropped when everyone left stays dropped when a listener returns before the read ${outcome}`, async () => {
    const { time, broker, store } = setup();
    const page = listen(store);
    store.refresh();
    page.leave();
    const back = listen(store);
    assert.equal(broker.asks.length, 1, 'the returning listener joins the read already out');

    await settleRead(broker.last());
    assert.equal(broker.asks.length, 1, 'the dropped refresh does not run for the new listener');
    assert.equal(store.snapshot().reading, false);
    assert.equal(time.pending(), 1, 'the next timed read is planned for the listener');
    await time.advance(INTERVAL);
    assert.equal(broker.asks.length, 2);
    assert.equal(broker.last().refresh, false, 'a plain timed read, not a provider read');
    back.leave();
  });
}

test('refresh with no listeners reads nothing', async () => {
  const { time, broker, store } = setup();
  const idle = store.snapshot();
  store.refresh();
  assert.equal(broker.asks.length, 0, 'before anyone listened');
  assert.equal(store.snapshot(), idle, 'and nothing changed');

  const page = listen(store);
  assert.equal(broker.last().refresh, false, 'the first listener reads the broker cache as usual');
  await broker.last().answer(WORK);
  page.leave();
  store.refresh();
  assert.equal(broker.asks.length, 1, 'after everyone left');
  assert.equal(time.pending(), 0);
  await time.advance(10 * INTERVAL);
  assert.equal(broker.asks.length, 1);
});

test('a failed read keeps the last answer and sets the error; the next good read clears it; a failure before any answer leaves availability undefined', async () => {
  const { time, broker, store } = setup();
  const page = listen(store);
  await broker.last().fail(new Error('broker unreachable'));
  assert.deepEqual(store.snapshot(), {
    availability: undefined,
    error: 'broker unreachable',
    reading: false,
    answeredAt: undefined,
  });

  // A failure does not stop the clock: the store tries again an interval later.
  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 2);
  await broker.last().answer(WORK);
  const answeredAt = time.now();
  assert.deepEqual(store.snapshot(), { availability: WORK, error: undefined, reading: false, answeredAt });

  await time.advance(INTERVAL);
  await broker.last().fail(new Error('usage read timed out'));
  assert.deepEqual(store.snapshot(), { availability: WORK, error: 'usage read timed out', reading: false, answeredAt });

  await time.advance(INTERVAL);
  await broker.last().answer(LATER);
  assert.equal(store.snapshot().error, undefined);
  assert.equal(store.snapshot().availability, LATER);
  page.leave();
});

test('the snapshot object is the same between changes and new after each change', async () => {
  const { time, broker, store } = setup();
  const idle = store.snapshot();
  assert.equal(store.snapshot(), idle);

  const page = listen(store);
  const asking = store.snapshot();
  assert.notEqual(asking, idle, 'a read started');
  assert.equal(page.calls(), 1, 'the listener hears of each change');
  assert.equal(idle.reading, false, 'an old snapshot never changes');

  const other = listen(store);
  await time.advance(SECOND);
  assert.equal(store.snapshot(), asking, 'a new listener and the passing time change nothing');
  assert.equal(page.calls(), 1);

  await broker.last().answer(WORK);
  const answered = store.snapshot();
  assert.notEqual(answered, asking);
  assert.equal(answered, store.snapshot());
  assert.equal(page.calls(), 2);
  assert.equal(other.calls(), 1);

  other.leave();
  await time.advance(INTERVAL);
  const again = store.snapshot();
  assert.notEqual(again, answered);
  assert.equal(page.calls(), 3);
  assert.equal(other.calls(), 1, 'a listener that left hears nothing');

  await broker.last().fail(new Error('broker unreachable'));
  assert.notEqual(store.snapshot(), again);
  assert.equal(page.calls(), 4);
  page.leave();
});

test('leaving twice does not stop the reads for the listeners that stay', async () => {
  const { time, broker, store } = setup();
  // Two subscriptions with one callback count as two, as two components would.
  const hear = () => {};
  const leaveFirst = store.subscribe(hear);
  store.subscribe(hear);
  const other = listen(store);
  await broker.last().answer(WORK);

  leaveFirst();
  leaveFirst();
  other.leave();
  other.leave();
  await time.advance(INTERVAL);
  assert.equal(broker.asks.length, 2, 'the second subscription still listens');
  await broker.last().answer(LATER);
});

test('two ports have two stores; the same port has one', () => {
  const one = slowBroker().port;
  const two = slowBroker().port;
  assert.equal(availabilityStore(one), availabilityStore(one));
  assert.notEqual(availabilityStore(one), availabilityStore(two));
});
