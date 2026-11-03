// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/AccountUsage.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountAvailability, CostReport } from '../../../shared/broker';
import { BrokerProvider } from '../BrokerContext';
import type { BrokerPort } from '../ports/broker';
import { button, click, waitFor } from '../testing/app';
import { CATALOG, fakeBroker } from '../testing/fakeBroker';
import { AccountUsage } from './AccountUsage';

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  mock.restoreAll();
});

test('the reset time counts down on its own clock, with no new read of the broker', async () => {
  // A clock the test moves, and the timers the panel starts, run by hand.
  let clock = Date.parse('2026-11-03T10:00:00.000Z');
  mock.method(Date, 'now', () => clock);
  const ticks: (() => void)[] = [];
  mock.method(globalThis, 'setInterval', (tick: () => void) => ticks.push(tick));

  const session: AccountAvailability = {
    accountId: 'claude-work',
    fetchedAt: new Date(clock).toISOString(),
    windows: [
      {
        kind: 'session',
        label: 'Session',
        percent: 40,
        severity: 'normal',
        exhausted: false,
        resetsAt: new Date(clock + 90_000).toISOString(),
      },
    ],
    unavailableModels: [],
  };
  const broker = fakeBroker(CATALOG, [session]);
  const { container } = await mountUsage(broker);

  const reset = () => container.querySelector('.usage-reset')?.textContent;
  await waitFor(() => reset(), 'the reset time');
  assert.equal(reset(), '~ 1m');

  // The window resets while nothing else on the page changes.
  clock += 91_000;
  assert.ok(ticks.length > 0, 'the panel keeps a clock');
  act(() => ticks.forEach((tick) => tick()));
  assert.equal(reset(), 'now');
  assert.equal(broker.availabilityReads().total, 1, 'the countdown asks the broker nothing');
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** What the broker counted in a range: Fable on the work account, priced. */
function week(range: { since: string; until: string }, usd: number): CostReport {
  const line = { attempts: 2, tokens: { input: 1_000_000, output: 10_000 }, usd };
  return { ...range, accounts: [{ id: 'claude-work', label: 'Claude (work)', ...line }], models: [{ id: 'fable', label: 'Fable', ...line }] };
}

/** AccountUsage under a BrokerProvider, in a fresh container. */
async function mountUsage(broker: BrokerPort, { strict = false } = {}) {
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  // New elements each time, so React renders AccountUsage again instead of skipping the same subtree.
  const tree = () => (
    <BrokerProvider port={broker}>
      <AccountUsage />
    </BrokerProvider>
  );
  const render = () => act(async () => root!.render(strict ? <StrictMode>{tree()}</StrictMode> : tree()));
  await render();
  return {
    container,
    /** Renders the same tree again, as any change above it would. */
    render,
    costs: () => container.querySelector<HTMLElement>('section[aria-label="Costs"]'),
    /** The value of each cost line, accounts then models. */
    values: () => [...container.querySelectorAll('.cost-value')].map((v) => v.textContent),
  };
}

test('the costs of the last 7 days show under the usage', async () => {
  const asked: { since: string; until: string }[] = [];
  const broker = fakeBroker(CATALOG, [], [], {
    costs: async (range) => {
      asked.push(range);
      return week(range, 12.3);
    },
  });
  const start = Date.now();
  const usage = await mountUsage(broker);
  await waitFor(() => usage.values().length > 0, 'the cost lines');
  const end = Date.now();
  assert.deepEqual(usage.values(), ['≈ $12.30', '≈ $12.30']);
  const panel = usage.container.querySelector('section[aria-label="Account usage"]')!;
  assert.ok(panel.compareDocumentPosition(usage.costs()!) & Node.DOCUMENT_POSITION_FOLLOWING, 'the costs are under the usage');
  // One ask, for the 7 days up to the moment it was made.
  assert.equal(asked.length, 1);
  const [since, until] = [Date.parse(asked[0].since), Date.parse(asked[0].until)];
  assert.ok(start <= until && until <= end, 'until is now');
  assert.equal(until - since, WEEK_MS);
});

test('the costs are asked once per usage read, never because something rendered, even under StrictMode', async () => {
  const broker = fakeBroker();
  const usage = await mountUsage(broker, { strict: true });
  await waitFor(() => usage.costs()?.textContent?.includes('No succeeded attempts'), 'the first costs');
  assert.deepEqual(broker.availabilityReads(), { total: 1, refreshes: 0 });
  assert.equal(broker.costReads(), 1);

  for (let i = 0; i < 3; i += 1) await usage.render();
  assert.equal(broker.costReads(), 1, 'renders ask nothing');

  // A new usage read brings a new ask of the costs.
  await click(button('Refresh', usage.container)!);
  await waitFor(() => broker.costReads() > 1, 'the costs of the new read');
  assert.deepEqual(broker.availabilityReads(), { total: 2, refreshes: 1 });
  assert.equal(broker.costReads(), 2);

  // The sidebar comes back (after the editor) within the usage interval: no usage read, so no costs.
  act(() => root!.unmount());
  const again = await mountUsage(broker, { strict: true });
  await waitFor(() => again.costs()?.textContent?.includes('No succeeded attempts'), 'the costs again');
  assert.deepEqual(broker.availabilityReads(), { total: 2, refreshes: 1 });
  assert.equal(broker.costReads(), 2);
});

test('while new costs load the last ones stay, and a failed ask keeps them under its error', async () => {
  let fail: ((err: Error) => void) | undefined;
  const answers = [
    async (range: { since: string; until: string }) => week(range, 12.3),
    () =>
      new Promise<CostReport>((_resolve, reject) => {
        fail = reject;
      }),
  ];
  const broker = fakeBroker(CATALOG, [], [], { costs: (range) => answers.shift()!(range) });
  const usage = await mountUsage(broker);
  await waitFor(() => usage.values().length > 0, 'the first costs');

  await click(button('Refresh', usage.container)!);
  await waitFor(() => fail, 'the second ask');
  assert.deepEqual(usage.values(), ['≈ $12.30', '≈ $12.30'], 'the last answer stays while the next loads');

  await act(async () => fail!(new Error('broker down')));
  assert.equal(usage.costs()?.querySelector('[role="alert"]')?.textContent, 'Could not read costs: broker down');
  assert.deepEqual(usage.values(), ['≈ $12.30', '≈ $12.30'], 'the last answer stays under the error');
});

test('when the usage cannot be read the costs are asked anyway, and do not wait for it', async () => {
  const fake = fakeBroker(CATALOG, [], [], { costs: async (range) => week(range, 12.3) });
  const broker: BrokerPort = {
    ...fake,
    availability: async () => {
      throw new Error('broker down');
    },
  };
  const usage = await mountUsage(broker);
  await waitFor(() => usage.values().length > 0, 'the costs');
  assert.deepEqual(usage.values(), ['≈ $12.30', '≈ $12.30']);
  assert.equal(fake.costReads(), 1);
});

test('each failed usage read asks the costs again, while the last usage answer stays', async () => {
  const fake = fakeBroker(CATALOG, [], [], { costs: async (range) => week(range, 12.3) });
  let reads = 0;
  const broker: BrokerPort = {
    ...fake,
    availability: async () => {
      reads += 1;
      if (reads > 1) throw new Error('broker down');
      return [];
    },
  };
  const usage = await mountUsage(broker);
  await waitFor(() => fake.costReads() === 1, 'the costs of the first read');
  for (const read of [2, 3]) {
    await click(button('Refresh', usage.container)!);
    await waitFor(() => fake.costReads() === read, `the costs of read ${read}`);
  }
  assert.equal(reads, 3);
  assert.deepEqual(usage.values(), ['≈ $12.30', '≈ $12.30']);
});
