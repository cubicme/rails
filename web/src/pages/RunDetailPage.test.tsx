// The run page's token facts: the counted total of the run and its list-price cost, and each
// attempt's own cost in the history.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/pages/RunDetailPage.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { TokenUsage } from '../../../shared/broker';
import type { Run, StepRecord, Workflow } from '../../../shared/types';
import { mountApp, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';

const at = '2026-11-03T00:00:00.000Z';
const build: Workflow = {
  id: 'w1',
  name: 'build',
  version: 1,
  initialStepId: 's1',
  variables: [],
  steps: [{ id: 's1', name: 'Implement', kind: 'agent', model: 'fable', dispatch: 'Ship it.', script: '', position: { x: 0, y: 0 } }],
  edges: [],
  createdAt: at,
  updatedAt: at,
};

/** An attempt of Implement on `model`, which ended with `status` and spent `tokens`. */
function attempt(index: number, model: string, status: StepRecord['status'], tokens?: TokenUsage): StepRecord {
  return {
    index,
    stepId: 's1',
    stepName: 'Implement',
    kind: 'agent',
    runner: { assignmentId: `as${index}`, harness: 'h', kind: 'claude', account: 'claude-work', model, harnessModel: model, driver: 'batch', reason: '' },
    tokens,
    context: { vars: {}, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: at,
    finishedAt: at,
    exitCode: status === 'succeeded' ? 0 : 1,
    status,
    artifactsOut: [],
  };
}

function runWith(history: StepRecord[]): Run {
  return {
    id: 'r1',
    workflowId: 'w1',
    workflow: build,
    contextId: 'c1',
    context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
    request: 'Ship it',
    variables: {},
    current: { vars: {}, artifacts: [] },
    status: 'done',
    pendingStepId: null,
    pauseRequested: false,
    history,
    requests: [],
    pendingAnswer: null,
    createdAt: at,
    updatedAt: at,
  };
}

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

async function openRun(run: Run): Promise<void> {
  serveFakeApi({
    'GET /api/runs/r1': () => run,
    'GET /api/runs/r1/steps/0/log': () => ({ text: '', bytes: 0 }),
    'GET /api/requests': () => [],
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => document.querySelector('.run-header'), 'the run page');
}

/** The text of a fact of the run (`.facts`) or of an attempt (`.history-facts`). */
function fact(term: string, scope: ParentNode): string | undefined {
  const dt = [...scope.querySelectorAll('dt')].find((d) => d.textContent === term);
  return dt?.nextElementSibling?.textContent ?? undefined;
}
const runFact = (term: string) => fact(term, document.querySelector('.run-header .facts')!);
const attemptFacts = () => [...document.querySelectorAll('.history-item')].map((item) => fact('Tokens', item));

// The test catalog's prices, USD per million: fable 10 in, 0.25 cache read, 20 cache write, 50 out;
// gpt-6-astra 1 in, 5 out; gpt-6-luna none.
// 300k fresh, 600k cache reads, 100k cache writes, 10k out: 3 + 0.15 + 2 + 0.5 = $5.65.
const onFable: TokenUsage = { input: 1_000_000, output: 10_000, cached: 600_000, cacheWrite: 100_000 };
// 1M fresh, 100k out: 1 + 0.5 = $1.50.
const onAstra: TokenUsage = { input: 1_000_000, output: 100_000 };

test('the facts show the counted tokens of the run and their cost, each attempt priced at its own model', async () => {
  await openRun(
    runWith([
      attempt(0, 'fable', 'succeeded', onFable),
      attempt(1, 'gpt-6-astra', 'failed', { input: 3_000_000, output: 200_000 }),
      attempt(2, 'gpt-6-astra', 'succeeded', onAstra),
    ]),
  );
  // The catalog arrives after the run: wait for the money.
  await waitFor(() => runFact('Tokens')?.includes('$'), 'the run cost');
  // The failed attempt is left out: 5.65 + 1.50.
  assert.equal(runFact('Tokens'), '2M in / 110k out · ≈ $7.15');
  assert.deepEqual(attemptFacts(), [
    '1M in / 10k out · ≈ $5.65',
    '3M in / 200k out · ≈ $4.00 · not counted',
    '1M in / 100k out · ≈ $1.50',
  ]);
});

test('a counted attempt on an unpriced model leaves the run with tokens and no cost', async () => {
  await openRun(runWith([attempt(0, 'fable', 'succeeded', onFable), attempt(1, 'gpt-6-luna', 'succeeded', onAstra)]));
  await waitFor(() => attemptFacts()[0]?.includes('$'), 'the catalog prices');
  assert.equal(runFact('Tokens'), '2M in / 110k out');
  assert.equal(attemptFacts()[1], '1M in / 100k out', 'the unpriced attempt shows its tokens alone');
});

test('a run with no counted attempt shows no tokens', async () => {
  await openRun(runWith([attempt(0, 'fable', 'failed', onFable)]));
  await waitFor(() => attemptFacts()[0]?.includes('$'), 'the catalog prices');
  assert.equal(runFact('Tokens'), '-');
});
