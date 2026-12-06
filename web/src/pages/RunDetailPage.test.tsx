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
    pending: [],
    joins: {},
    pauseRequested: false,
    history,
    requests: [],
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

const ideate: Workflow = {
  ...build,
  steps: [
    { id: 'a', name: 'Ideate A', kind: 'agent', model: 'fable', dispatch: 'Idea.', script: '', position: { x: 0, y: 0 } },
    { id: 'b', name: 'Ideate B', kind: 'agent', model: 'fable', dispatch: 'Idea.', script: '', position: { x: 0, y: 0 } },
    { id: 'c', name: 'Ideate C', kind: 'agent', model: 'fable', dispatch: 'Idea.', script: '', position: { x: 0, y: 0 } },
  ],
};

function asked(index: number, stepId: string, stepName: string): StepRecord {
  return { ...attempt(index, 'fable', 'succeeded'), stepId, stepName, asked: `q${index}` };
}

test('a running run with two open requests shows a waiting banner with an answer form for each', async () => {
  const run: Run = {
    ...runWith([asked(0, 'a', 'Ideate A'), asked(1, 'b', 'Ideate B'), { ...attempt(2, 'fable', 'running'), stepId: 'c', stepName: 'Ideate C' }]),
    workflow: ideate,
    status: 'running',
    requests: [0, 1].map((i) => ({
      id: `q${i}`, runId: 'r1', stepIndex: i, stepName: i === 0 ? 'Ideate A' : 'Ideate B', to: 'user',
      title: `Question ${i}`, options: [], status: 'open' as const, createdAt: at,
    })),
  };
  await openRun(run);
  const banners = [...document.querySelectorAll('.waiting-banner')];
  assert.deepEqual(
    banners.map((b) => b.querySelector('.request-title')?.textContent?.match(/Waiting for you: (Question \d)/)?.[1]),
    ['Question 0', 'Question 1'],
  );
  assert.equal(banners.filter((b) => b.querySelector('form')).length, 2);
  assert.equal(
    runFact('Current'),
    'Ideate C (running)Ideate A (waiting for an answer)Ideate B (waiting for an answer)',
  );
});

test('the run page sends ready reviews to Plannotator and shows the Rails form for an unavailable review', async () => {
  const history = ['Plan A', 'Plan B'].map((name, i) => ({
    ...asked(i, 's1', name), messageArtifact: `${i}-plan.md`,
  }));
  const run: Run = {
    ...runWith(history),
    status: 'waiting',
    requests: history.map((step, i) => ({
      id: `q${i}`, runId: 'r1', stepIndex: i, stepName: step.stepName, to: 'user',
      title: step.stepName, document: 'plan.md', options: [], status: 'open', createdAt: at,
      review: i === 0 ? { threadId: 'thread' } : { threadId: 'thread', error: 'Unavailable' },
    })),
  };
  await openRun(run);
  const [ready, unavailable] = document.querySelectorAll('.waiting-banner');
  assert.equal(ready.querySelector('a.review-link')?.getAttribute('href'), '/api/runs/r1/requests/q0/review');
  assert.equal(ready.querySelector('.request-message'), null);
  assert.ok(ready.querySelector('form')?.closest('[hidden]'));
  assert.ok(unavailable.querySelector('.request-message[open]'));
  assert.ok(unavailable.querySelector('form'));
  assert.equal(unavailable.querySelector('form')?.closest('[hidden]'), null);
});

test('two capacity retries waiting show two retry banners, and the current fact lists them as pending', async () => {
  const retry = (stepIndex: number, attemptNo: number) => ({ stepIndex, attempt: attemptNo, maxAttempts: 3, notBefore: at });
  const run: Run = {
    ...runWith([
      { ...attempt(0, 'fable', 'failed'), stepId: 'a', stepName: 'Ideate A' },
      { ...attempt(1, 'fable', 'failed'), stepId: 'b', stepName: 'Ideate B' },
    ]),
    workflow: ideate,
    status: 'running',
    pending: [
      { stepId: 'a', retry: retry(0, 1) },
      { stepId: 'b', retry: retry(1, 2) },
    ],
  };
  await openRun(run);
  const banners = [...document.querySelectorAll('.waiting-banner')].map((b) => b.textContent ?? '');
  assert.equal(banners.length, 2);
  assert.match(banners[0], /Ideate A: retry 1 of 3 is scheduled/);
  assert.match(banners[1], /Ideate B: retry 2 of 3 is scheduled/);
  assert.equal(runFact('Current'), 'Ideate A (pending)Ideate B (pending)');
});

test("a child run's header names the run that called it, with a link, and the tool", async () => {
  await openRun({ ...runWith([]), parent: { runId: 'parent-1', callId: 'call-1', tool: 'run app', chain: ['w0'] } });
  assert.equal(runFact('Called by'), 'parent-1 as tool run app');
  const link = document.querySelector('.run-header .facts a');
  assert.equal(link?.getAttribute('href'), '/runs/parent-1');
});

test('a run a person started names no caller', async () => {
  await openRun(runWith([]));
  assert.equal(runFact('Called by'), undefined);
});

test('the current fact names each step whose tool works', async () => {
  const call = (id: string, tool: string, status: 'working' | 'done') => ({
    id, tool, input: {}, stepIndex: 0, stepName: 'Implement', childRunId: `child-${id}`, status, answers: [], createdAt: at,
  });
  await openRun({
    ...runWith([attempt(0, 'fable', 'succeeded')]),
    status: 'running',
    calls: [call('c1', 'run app', 'working'), call('c2', 'echo', 'done')],
  });
  assert.equal(runFact('Current'), 'Implement (in tool: run app)');
});

test('after a later step answers a call, the current fact names that step', async () => {
  const records = [attempt(0, 'fable', 'succeeded'), { ...attempt(1, 'fable', 'succeeded'), stepName: 'Test' }];
  await openRun({
    ...runWith(records),
    status: 'running',
    calls: [{ id: 'c1', tool: 'run app', input: {}, stepIndex: 0, stepName: 'Implement', childRunId: 'child-c1', status: 'working', waiter: 1, answers: [], createdAt: at }],
  });
  assert.equal(runFact('Current'), 'Test (in tool: run app)');
});

test('a request to the caller says the run waits for its caller and offers no answer form', async () => {
  const run: Run = {
    ...runWith([asked(0, 's1', 'Implement')]),
    status: 'waiting',
    parent: { runId: 'parent-1', callId: 'call-1', tool: 'run app', chain: ['w0'] },
    requests: [{
      id: 'q0', runId: 'r1', stepIndex: 0, stepName: 'Implement', to: 'caller',
      title: 'Stop the app?', options: ['stop'], status: 'open', createdAt: at,
    }],
  };
  await openRun(run);
  const [banner] = document.querySelectorAll('.waiting-banner');
  assert.match(banner.querySelector('.request-title')?.textContent ?? '', /^Waiting for its caller: Stop the app\?/);
  assert.equal(banner.querySelector('form'), null);
  assert.equal(document.querySelector('.answer-form'), null);
  assert.equal(runFact('Current'), 'Implement (waiting for its caller)');
});
