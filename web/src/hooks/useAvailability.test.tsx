// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/hooks/useAvailability.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AccountAvailability } from '../../../shared/broker';
import { BrokerProvider } from '../BrokerContext';
import type { BrokerPort } from '../ports/broker';
import { fakeBroker, type FakeBroker } from '../testing/fakeBroker';
import { USAGE_INTERVAL_MS } from './availabilityStore';
import { useAvailability } from './useAvailability';

const WORK: AccountAvailability[] = [
  { accountId: 'claude-work', fetchedAt: '2026-11-03T00:00:00.000Z', windows: [], unavailableModels: [] },
];

/** How many times Usage rendered, so a test can see an update that should not happen. */
let renders = 0;

/** Shows what the hook gives, with its Refresh button. */
function Usage() {
  renders += 1;
  const { availability, reading, refresh } = useAvailability();
  return (
    <div>
      <p className="accounts">{availability ? availability.map((a) => a.accountId).join(',') : 'none yet'}</p>
      <p className="reading">{reading ? 'reading' : 'idle'}</p>
      <button onClick={refresh}>Refresh</button>
    </div>
  );
}

/** Lets the broker's answer reach the component. */
const settle = () => act(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** The component mounted on its own root, as a page would mount it; `strict` as main.tsx does. */
async function mount(broker: BrokerPort, { strict = false } = {}) {
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  const page = (
    <BrokerProvider port={broker}>
      <Usage />
    </BrokerProvider>
  );
  await act(async () => root.render(strict ? <StrictMode>{page}</StrictMode> : page));
  return {
    text: (selector: string) => container.querySelector(selector)?.textContent,
    // A sync act, not awaited: it renders the click but does not wait for the broker, so the read in flight shows.
    click: () => {
      act(() => {
        container.querySelector('button')?.click();
      });
    },
    unmount: () => act(() => root.unmount()),
  };
}

test('a page that leaves and comes back within the interval asks the broker once', async () => {
  const broker = fakeBroker(undefined, WORK);
  const first = await mount(broker);
  await settle();
  assert.equal(first.text('.accounts'), 'claude-work');
  await first.unmount();

  const second = await mount(broker);
  try {
    assert.equal(second.text('.accounts'), 'claude-work', 'the answer shows at once');
    assert.equal(second.text('.reading'), 'idle');
    await settle();
    assert.deepEqual(broker.availabilityReads(), { total: 1, refreshes: 0 });
  } finally {
    // Unmounting stops the store's 120 s timer, so the test process can end.
    await second.unmount();
  }
});

test('Refresh from the hook asks the broker with refresh = true', async () => {
  const broker = fakeBroker(undefined, WORK);
  const page = await mount(broker);
  try {
    await settle();
    assert.deepEqual(broker.availabilityReads(), { total: 1, refreshes: 0 });
    page.click();
    assert.equal(page.text('.reading'), 'reading');
    await settle();
    assert.equal(page.text('.reading'), 'idle');
    assert.deepEqual(broker.availabilityReads(), { total: 2, refreshes: 1 });
  } finally {
    await page.unmount();
  }
});

/** The store's 120 s timers on the window that were planned and are not cleared yet. */
function watchUsageTimers() {
  const set = window.setTimeout;
  const clear = window.clearTimeout;
  const planned = new Set<number>();
  const patched = window as unknown as {
    setTimeout: (fn: () => void, ms?: number) => number;
    clearTimeout: (handle?: number) => void;
  };
  patched.setTimeout = (fn, ms) => {
    const handle = set(fn, ms);
    if (ms === USAGE_INTERVAL_MS) planned.add(handle);
    return handle;
  };
  patched.clearTimeout = (handle) => {
    if (handle !== undefined) planned.delete(handle);
    clear(handle);
  };
  return {
    planned: () => planned.size,
    restore: () => {
      window.setTimeout = set;
      window.clearTimeout = clear;
    },
  };
}

test('under StrictMode, a page that leaves before the answer asks once and leaves no update or timer behind', async () => {
  // A broker that answers only when the test says.
  let asks = 0;
  let answer: ((value: AccountAvailability[]) => void) | undefined;
  const broker: BrokerPort = {
    ...fakeBroker(),
    availability: () => {
      asks += 1;
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
  };
  const timers = watchUsageTimers();
  const errors: unknown[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    // StrictMode subscribes, leaves and subscribes again: the second subscription shares the read.
    const page = await mount(broker, { strict: true });
    assert.equal(asks, 1);
    assert.equal(page.text('.reading'), 'reading');
    await page.unmount();
    const rendered = renders;

    answer?.(WORK);
    // Not inside act: an update to the unmounted component would show as a render or a warning.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(renders, rendered, 'no render after the unmount');
    assert.deepEqual(errors, [], 'no warning');
    assert.equal(timers.planned(), 0, 'no timer left: nobody looks');
    assert.equal(asks, 1);
  } finally {
    console.error = consoleError;
    timers.restore();
  }
});
