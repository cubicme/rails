// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/AccountUsage.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountAvailability } from '../../../shared/broker';
import { BrokerProvider } from '../BrokerContext';
import { waitFor } from '../testing/app';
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
  let reads = 0;
  const counted = {
    ...broker,
    availability: (refresh?: boolean) => {
      reads += 1;
      return broker.availability(refresh);
    },
  };

  const container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <BrokerProvider port={counted}>
        <AccountUsage />
      </BrokerProvider>,
    ),
  );

  const reset = () => container.querySelector('.usage-reset')?.textContent;
  await waitFor(() => reset(), 'the reset time');
  assert.equal(reset(), 'resets in 1m');

  // The window resets while nothing else on the page changes.
  clock += 91_000;
  assert.ok(ticks.length > 0, 'the panel keeps a clock');
  act(() => ticks.forEach((tick) => tick()));
  assert.equal(reset(), 'resets now');
  assert.equal(reads, 1, 'the countdown asks the broker nothing');
});
