// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/AvailabilityPanel.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccountAvailability, UsageWindow } from '../../../shared/broker';
import { button, click, mountApp, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';
import { CATALOG, fakeBroker } from '../testing/fakeBroker';
import { AvailabilityPanel } from './AvailabilityPanel';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** An ISO time `ms` from now. */
const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();

const fetchedAt = '2026-11-02T00:00:00.000Z';
const usage = (accountId: string, windows: UsageWindow[], extra: Partial<AccountAvailability> = {}): AccountAvailability => ({
  accountId,
  fetchedAt,
  windows,
  unavailableModels: [],
  ...extra,
});
const session = (percent: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
  kind: 'session',
  label: 'Session',
  percent,
  severity: 'normal',
  exhausted: false,
  resetsAt: fromNow(2 * HOUR + 5 * MINUTE),
  ...extra,
});
const week = (percent: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
  kind: 'weekly_all',
  label: 'Week',
  percent,
  severity: 'normal',
  exhausted: false,
  resetsAt: fromNow(4 * DAY + 3 * HOUR),
  ...extra,
});

/** The panel as a browser shows it. */
function show(props: Partial<ComponentProps<typeof AvailabilityPanel>>): HTMLElement {
  const panel = document.createElement('div');
  panel.innerHTML = renderToStaticMarkup(
    <AvailabilityPanel availability={undefined} catalog={CATALOG} onRefresh={() => {}} {...props} />,
  );
  return panel;
}

const text = (scope: ParentNode, selector: string) => scope.querySelector(selector)?.textContent ?? undefined;

/** The used share of a window's bar, as the width of its fill. */
const fill = (w: Element) => w.querySelector<HTMLElement>('.usage-fill')?.style.width;

/** Each account by its shown name, with its windows as [label, fill width, percent, reset]. */
function accounts(panel: HTMLElement) {
  return [...panel.querySelectorAll('.usage-account')].map((account) => ({
    name: text(account, '.usage-account-name'),
    windows: [...account.querySelectorAll('.usage-window')].map((w) => [
      text(w, '.usage-label'),
      fill(w),
      text(w, '.usage-percent'),
      text(w, '.usage-reset'),
    ]),
  }));
}

test('the panel shows one bar per window per account, in catalog order, with the percent and the reset time', () => {
  // The broker's order is not the catalog's; an account the catalog does not know comes last, by its id.
  const availability = [
    usage('chatgpt', [week(90, { kind: 'weekly' })]),
    usage('spare', [session(0, { resetsAt: undefined })]),
    usage('claude-personal', [session(5, { resetsAt: fromNow(45 * MINUTE + 30_000) })]),
    usage('claude-work', [session(40), week(72.4)]),
  ];
  assert.deepEqual(accounts(show({ availability })), [
    {
      name: 'Claude (work)',
      windows: [
        ['Session', '40%', '40%', 'resets in 2h'],
        ['Week', '72.4%', '72%', 'resets in 4d'],
      ],
    },
    { name: 'Claude (personal)', windows: [['Session', '5%', '5%', 'resets in 45m']] },
    { name: 'ChatGPT', windows: [['Week', '90%', '90%', 'resets in 4d']] },
    { name: 'spare', windows: [['Session', '0%', '0%', undefined]] },
  ]);

  // Before the catalog loads, the ids stand in, in the broker's order.
  assert.deepEqual(
    accounts(show({ availability, catalog: undefined })).map((a) => a.name),
    ['chatgpt', 'spare', 'claude-personal', 'claude-work'],
  );
});

test('an exhausted window is marked, and a scoped window keeps its model label', () => {
  const fable: UsageWindow = {
    kind: 'weekly_scoped',
    label: 'Week (Fable)',
    percent: 100,
    severity: 'critical',
    exhausted: true,
    scopeModel: 'Fable',
    resetsAt: fromNow(-MINUTE),
  };
  const panel = show({ availability: [usage('claude-work', [session(30), week(64, { severity: 'warning' }), fable])] });
  const windows = [...panel.querySelectorAll('.usage-window')];
  assert.deepEqual(
    windows.map((w) => [text(w, '.usage-label'), w.classList.contains('exhausted'), text(w, '.usage-exhausted')]),
    [
      ['Session', false, undefined],
      ['Week', false, undefined],
      ['Week (Fable)', true, 'exhausted'],
    ],
  );
  assert.ok(windows[1].classList.contains('severity-warning'), 'the bar takes the severity for its colour');
  assert.equal(text(windows[2], '.usage-reset'), 'resets now', 'a reset time already passed');
});

test('a login whose usage could not be read says usage unknown with the reason', () => {
  const panel = show({
    availability: [
      usage('claude-work', [session(10)]),
      usage('chatgpt', [], { error: 'usage endpoint answered 401' }),
    ],
  });
  const [work, chatgpt] = [...panel.querySelectorAll('.usage-account')];
  assert.equal(text(chatgpt, '.usage-account-name'), 'ChatGPT');
  assert.equal(text(chatgpt, '.usage-unknown'), 'usage unknown: usage endpoint answered 401');
  assert.equal(chatgpt.querySelectorAll('.usage-window').length, 0, 'no empty bars for a login nobody could read');
  assert.equal(work.querySelector('.usage-unknown'), null);
});

test('a model the provider refuses on an account is listed under it', () => {
  const availability = [
    usage('chatgpt', [week(10, { kind: 'weekly' })], { unavailableModels: ['gpt-6-astra', 'gpt-6-luna'] }),
    usage('claude-work', [session(10)], { unavailableModels: ['opus-next'] }),
    usage('claude-personal', [session(10)]),
  ];
  const lines = (panel: HTMLElement) =>
    Object.fromEntries(
      [...panel.querySelectorAll('.usage-account')].map((a) => [
        text(a, '.usage-account-name'),
        text(a, '.usage-unavailable'),
      ]),
    );
  // Low usage, yet the broker will not run these models there: the catalog's labels, else the ids.
  assert.deepEqual(lines(show({ availability })), {
    'Claude (work)': 'not available: opus-next',
    'Claude (personal)': undefined,
    ChatGPT: 'not available: GPT-6 Astra, GPT-6 Luna',
  });
  assert.deepEqual(lines(show({ availability, catalog: undefined })).chatgpt, 'not available: gpt-6-astra, gpt-6-luna');
});

test('the panel says it is reading until the first answer, and keeps the last bars when a read fails', () => {
  assert.equal(text(show({ availability: undefined }), 'p'), 'Reading usage...');

  const failedFirst = show({ availability: undefined, error: 'broker unreachable' });
  assert.equal(text(failedFirst, '.error-banner'), 'Could not read usage: broker unreachable');
  assert.doesNotMatch(failedFirst.textContent ?? '', /Reading usage/);

  const failedLater = show({ availability: [usage('claude-work', [session(40)])], error: 'broker unreachable' });
  assert.equal(text(failedLater, '.error-banner'), 'Could not read usage: broker unreachable');
  assert.equal(accounts(failedLater)[0].windows[0][2], '40%');

  assert.equal(text(show({ availability: [] }), 'p'), 'No accounts.');
});

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

test('Refresh asks the broker to read again', async () => {
  serveFakeApi({ 'GET /api/runs': () => [], 'GET /api/workflows': () => [], 'GET /api/contexts': () => [] });
  // The broker answers from its cache unless asked to read the providers again.
  const asked: boolean[] = [];
  const broker = {
    ...fakeBroker(),
    availability: async (refresh?: boolean) => {
      asked.push(refresh === true);
      return [usage('claude-work', [session(refresh ? 55 : 40)])];
    },
  };
  app = await mountApp('/runs', { broker });

  const percent = () => document.querySelector('.usage-panel .usage-percent')?.textContent;
  await waitFor(() => percent() === '40%', 'the cached usage');
  assert.equal(document.querySelector('.usage-account-name')?.textContent, 'Claude (work)');
  assert.deepEqual(asked, [false], 'the page reads the cache when it opens');

  await click(button('Refresh')!);
  await waitFor(() => percent() === '55%', 'the usage read again');
  assert.deepEqual(asked, [false, true]);
});
