// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/CostPanel.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CostReport } from '../../../shared/broker';
import { CostPanel } from './CostPanel';

const report: CostReport = {
  since: '2026-10-27T10:00:00.000Z',
  until: '2026-11-03T10:00:00.000Z',
  accounts: [
    { id: 'claude-work', label: 'Claude (work)', attempts: 12, tokens: { input: 9_000_000, output: 200_000, cached: 8_000_000 }, usd: 41.5 },
    { id: 'chatgpt', label: 'ChatGPT', attempts: 3, tokens: { input: 1_234_567, output: 30_000 } },
  ],
  models: [
    { id: 'fable', label: 'Fable', attempts: 12, tokens: { input: 9_000_000, output: 200_000, cached: 8_000_000 }, usd: 41.5 },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', attempts: 3, tokens: { input: 1_234_567, output: 30_000 } },
  ],
};

/** The panel as the sidebar holds it, over the last 7 days. */
function render(props: Omit<Parameters<typeof CostPanel>[0], 'days'>): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<CostPanel days={7} {...props} />);
  return container;
}

/** The [label, value] lines of the list under the heading `title`. */
function lines(panel: ParentNode, title: string): [string, string][] {
  const heading = [...panel.querySelectorAll('h3')].find((h) => h.textContent === title);
  const list = heading?.nextElementSibling;
  assert.ok(list?.matches('ul'), `a list under ${title}`);
  return [...list.querySelectorAll('li')].map((li) => [
    li.querySelector('.cost-label')?.textContent ?? '',
    li.querySelector('.cost-value')?.textContent ?? '',
  ]);
}

test('the panel shows the last 7 days at list price, per account and per model; a line with an unpriced model shows its tokens', () => {
  const panel = render({ report });
  assert.equal(panel.querySelector('h2')?.textContent, 'Last 7 days, list price');
  assert.deepEqual(lines(panel, 'Accounts'), [
    ['Claude (work)', '≈ $41.50'],
    ['ChatGPT', '1.2M in / 30k out'],
  ]);
  assert.deepEqual(lines(panel, 'Models'), [
    ['Fable', '≈ $41.50'],
    ['GPT-6 Luna', '1.2M in / 30k out'],
  ]);
  // The hover text of a line has its attempts and exact counts.
  const fable = [...panel.querySelectorAll('li')].find((li) => li.textContent?.startsWith('Fable'));
  assert.equal(fable?.title, '12 succeeded attempts; 9,000,000 in / 200,000 out; 8,000,000 of the input read from cache');
});

test('before the first answer the panel says it is reading', () => {
  const panel = render({ report: undefined });
  assert.equal(panel.querySelector('.muted')?.textContent, 'Reading costs...');
  assert.equal(panel.querySelector('ul'), null);
});

test('an error shows over the last answer, which stays', () => {
  const panel = render({ report, error: 'broker down' });
  assert.equal(panel.querySelector('[role="alert"]')?.textContent, 'Could not read costs: broker down');
  assert.equal(lines(panel, 'Models').length, 2);
  // With no answer yet, the error alone.
  const first = render({ report: undefined, error: 'broker down' });
  assert.ok(first.querySelector('[role="alert"]'));
  assert.doesNotMatch(first.textContent ?? '', /Reading costs/);
});

test('a week with no counted attempt says so', () => {
  const panel = render({ report: { ...report, accounts: [], models: [] } });
  assert.equal(panel.querySelector('.muted')?.textContent, 'No succeeded attempts in the last 7 days.');
  assert.equal(panel.querySelector('ul'), null);
});
