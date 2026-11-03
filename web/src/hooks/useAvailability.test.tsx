// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/hooks/useAvailability.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { AccountAvailability } from '../../../shared/broker';
import { BrokerProvider } from '../BrokerContext';
import { fakeBroker, type FakeBroker } from '../testing/fakeBroker';
import { useAvailability } from './useAvailability';

const WORK: AccountAvailability[] = [
  { accountId: 'claude-work', fetchedAt: '2026-11-03T00:00:00.000Z', windows: [], unavailableModels: [] },
];

/** Shows what the hook gives, with its Refresh button. */
function Usage() {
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

/** The component mounted on its own root, as a page would mount it. */
async function mount(broker: FakeBroker) {
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <BrokerProvider port={broker}>
        <Usage />
      </BrokerProvider>,
    ),
  );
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
