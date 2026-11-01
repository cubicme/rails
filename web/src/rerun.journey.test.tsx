// Journey: re-run a failed run, in the mounted app.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerun.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { RunSummary } from '../../shared/api';
import type { Run, Workflow } from '../../shared/types';
import { button, click, mountApp, row, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

const at = '2026-10-22T00:00:00.000Z';
const build: Workflow = {
  id: 'w1',
  name: 'build',
  version: 2,
  initialStepId: 's1',
  variables: [{ name: 'ticket', type: 'string', default: '' }],
  steps: [],
  edges: [],
  createdAt: at,
  updatedAt: at,
};
const failed: Run = {
  id: 'r1',
  workflowId: 'w1',
  workflow: { ...build, version: 1 },
  contextId: 'c1',
  context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
  request: 'Fix #12',
  variables: { ticket: 'T-1' },
  current: { vars: { ticket: 'T-1', cwd: '/work/rails/wt' }, artifacts: [] },
  status: 'failed',
  error: 'step Implement failed',
  pendingStepId: null,
  pauseRequested: false,
  history: [],
  requests: [],
  pendingAnswer: null,
  createdAt: at,
  updatedAt: at,
};
const summary = (run: Run): RunSummary => ({
  id: run.id,
  workflowId: run.workflowId,
  workflowName: run.workflow.name,
  workflowVersion: run.workflow.version,
  contextName: run.context.name,
  status: run.status,
  stepsCompleted: 0,
  createdAt: run.createdAt,
  updatedAt: run.updatedAt,
});
const done: Run = { ...failed, id: 'r2', status: 'done', error: undefined, request: 'Ship #11' };
const cancelled: Run = { ...done, id: 'r3', status: 'cancelled' };
const sameRun = { workflowId: 'w1', contextId: 'c1', request: 'Fix #12', variables: { ticket: 'T-1' } };

/** A non-200 answer for a route, with the server's `{ error }` body. */
interface Refusal {
  status: number;
  error: string;
}

/** A second failed run, of another workflow name, for the row-overlap journey. */
const otherFailed: Run = { ...failed, id: 'r4', request: 'Fix #14', workflow: { ...failed.workflow, name: 'deploy' } };

/**
 * The runs API with two failed runs and a done run. `POST /api/runs` starts `r9`. A route in
 * `refusals` answers with that status instead; delete the entry to let the next request through.
 * While `held` is set, `POST /api/runs` waits for it.
 */
function fakeRuns(refusals: Record<string, Refusal> = {}, gate: { held?: Promise<void> } = {}) {
  const api = serveFakeApi({
    'GET /api/runs': () => [summary(failed), summary(otherFailed), summary(done)],
    'GET /api/runs/r1': () => failed,
    'GET /api/runs/r2': () => done,
    'GET /api/runs/r3': () => cancelled,
    'GET /api/runs/r4': () => otherFailed,
    'GET /api/runs/r9': () => ({ ...failed, id: 'r9', status: 'running', error: undefined }),
    'GET /api/workflows/w1': () => build,
    'GET /api/workflows': () => [build],
    'GET /api/contexts': () => [failed.context],
    'POST /api/runs': () => ({ id: 'r9' }),
  });
  // The fake answers 200 to every route it knows; a refusal needs its own status.
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const route = `${init?.method ?? 'GET'} ${new URL(String(input), 'http://rails.test').pathname}`;
    if (route === 'POST /api/runs' && gate.held) await gate.held;
    const answer = await fetch(input, init);
    const refusal = refusals[route];
    return refusal
      ? new Response(JSON.stringify({ error: refusal.error }), { status: refusal.status, headers: answer.headers })
      : answer;
  };
  return api;
}

/** The error banner that mentions `text`. */
const bannerWith = (text: string) => () =>
  [...document.querySelectorAll('.error-banner')].find((b) => b.textContent?.includes(text));

const isAt = (path: string) => () => (app?.location() === path ? path : undefined);

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

test('Re-run on a failed row starts the same run again and opens it', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs');

  const failedRow = await waitFor(() => row('build'), 'the failed row');
  assert.equal(button('Re-run', row('done')!), undefined, 'a done run offers no Re-run');
  await click(button('Re-run', failedRow)!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun]);
});

test('a refused re-run shows why, keeps the user on the list, and can be tried again', async () => {
  const refusals = { 'POST /api/runs': { status: 409, error: 'Workflow "build" has no initial step' } };
  const api = fakeRuns(refusals);
  app = await mountApp('/runs');

  await click(button('Re-run', await waitFor(() => row('build'), 'the failed row'))!);
  const banner = await waitFor(() => document.querySelector('.error-banner'), 'the error banner');
  assert.match(banner.textContent ?? '', /Workflow "build" has no initial step/);
  assert.equal(app.location(), '/runs');
  const again = button('Re-run', row('build')!);
  assert.ok(again && !again.disabled, 'the button can be clicked again');

  delete (refusals as Record<string, Refusal>)['POST /api/runs'];
  await click(again);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun, sameRun]);
});

for (const [route, error] of [
  ['GET /api/runs/r1', 'Run r1 not found'],
  ['GET /api/workflows/w1', 'Workflow w1 not found'],
] as const) {
  test(`a re-run whose ${route} read fails shows why and starts nothing`, async () => {
    const api = fakeRuns({ [route]: { status: 404, error } });
    app = await mountApp('/runs');

    await click(button('Re-run', await waitFor(() => row('build'), 'the failed row'))!);
    const banner = await waitFor(() => document.querySelector('.error-banner'), 'the error banner');
    assert.match(banner.textContent ?? '', new RegExp(error));
    assert.equal(app.location(), '/runs');
    assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [], 'no run is started');
    assert.equal(button('Re-run', row('build')!)?.disabled, false, 'the button can be clicked again');
  });
}

test('while one row starts its re-run, no row can start another', async () => {
  let release = () => {};
  const gate = { held: new Promise<void>((resolve) => (release = resolve)) };
  const api = fakeRuns({ 'POST /api/runs': { status: 409, error: 'refused' } }, gate);
  app = await mountApp('/runs');

  await click(button('Re-run', await waitFor(() => row('build'), 'the build row'))!);
  await waitFor(() => api.sent.length > 0 && button('Re-running...', row('build')!), 'the build re-run to start');
  assert.equal(button('Re-running...', row('build')!)?.disabled, true);
  assert.equal(button('Re-run', row('deploy')!)?.disabled, true, 'the other failed row waits');

  release();
  await waitFor(() => document.querySelector('.error-banner'), 'the refusal');
  assert.equal(button('Re-run', row('build')!)?.disabled, false);
  assert.equal(button('Re-run', row('deploy')!)?.disabled, false);
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun], 'one start request');
});

test('Re-run in the header of a failed run starts the same run again and opens it', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs/r1');

  await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun]);
});

test('a refused re-run on the run page shows why, stays on the page, and can be tried again', async () => {
  const refusals: Record<string, Refusal> = { 'POST /api/runs': { status: 404, error: 'Context c1 not found' } };
  const api = fakeRuns(refusals);
  app = await mountApp('/runs/r1');

  await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
  await waitFor(bannerWith('Context c1 not found'), 'the refusal banner');
  assert.equal(app.location(), '/runs/r1');

  delete refusals['POST /api/runs'];
  await click(await waitFor(() => (button('Re-run')?.disabled ? undefined : button('Re-run')), 'the button to be enabled'));
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun, sameRun]);
});

test('a re-run on the run page whose workflow read fails shows why and starts nothing', async () => {
  const api = fakeRuns({ 'GET /api/workflows/w1': { status: 404, error: 'Workflow w1 not found' } });
  app = await mountApp('/runs/r1');

  await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
  await waitFor(bannerWith('Workflow w1 not found'), 'the refusal banner');
  assert.equal(app.location(), '/runs/r1');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [], 'no run is started');
});

for (const run of [done, cancelled]) {
  test(`the page of a ${run.status} run offers no Re-run`, async () => {
    fakeRuns();
    app = await mountApp(`/runs/${run.id}`);
    await waitFor(() => button('Cancel'), 'the run header');
    assert.equal(button('Re-run'), undefined);
  });
}
