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

/** The runs API with one failed and one done run; POST /api/runs answers with `started`. */
function fakeRuns(started: { status: number; body: unknown }) {
  const api = serveFakeApi({
    'GET /api/runs': () => [summary(failed), summary(done)],
    'GET /api/runs/r1': () => failed,
    'GET /api/runs/r2': () => done,
    'GET /api/runs/r3': () => cancelled,
    'GET /api/runs/r9': () => ({ ...failed, id: 'r9', status: 'running', error: undefined }),
    'GET /api/workflows/w1': () => build,
    'GET /api/workflows': () => [build],
    'GET /api/contexts': () => [failed.context],
    'POST /api/runs': () => started.body,
  });
  // The fake answers 200 to every route it knows; a refusal needs its own status.
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const answer = await fetch(input, init);
    const isStart = init?.method === 'POST' && new URL(String(input), 'http://rails.test').pathname === '/api/runs';
    return isStart ? new Response(await answer.text(), { status: started.status, headers: answer.headers }) : answer;
  };
  return api;
}

const isAt = (path: string) => () => (app?.location() === path ? path : undefined);

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

test('Re-run on a failed row starts the same run again and opens it', async () => {
  const api = fakeRuns({ status: 201, body: { id: 'r9' } });
  app = await mountApp('/runs');

  const failedRow = await waitFor(() => row('failed'), 'the failed row');
  assert.equal(button('Re-run', row('done')!), undefined, 'a done run offers no Re-run');
  await click(button('Re-run', failedRow)!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun]);
});

test('a refused re-run shows why and keeps the user on the list', async () => {
  fakeRuns({ status: 409, body: { error: 'Workflow "build" has no initial step' } });
  app = await mountApp('/runs');

  await click(button('Re-run', await waitFor(() => row('failed'), 'the failed row'))!);
  const banner = await waitFor(() => document.querySelector('.error-banner'), 'the error banner');
  assert.match(banner.textContent ?? '', /Workflow "build" has no initial step/);
  assert.equal(app.location(), '/runs');
  const again = button('Re-run', row('failed')!);
  assert.ok(again && !again.disabled, 'the button can be clicked again');
});

test('Re-run in the header of a failed run starts the same run again and opens it', async () => {
  const api = fakeRuns({ status: 201, body: { id: 'r9' } });
  app = await mountApp('/runs/r1');

  await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [sameRun]);
});

for (const run of [done, cancelled]) {
  test(`the page of a ${run.status} run offers no Re-run`, async () => {
    fakeRuns({ status: 201, body: { id: 'r9' } });
    app = await mountApp(`/runs/${run.id}`);
    await waitFor(() => button('Cancel'), 'the run header');
    assert.equal(button('Re-run'), undefined);
  });
}
