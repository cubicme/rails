// Journey: re-run a failed run from a filled Start a run form, in the mounted app.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerun.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { act } from 'react';
import type { RunSummary } from '../../shared/api';
import type { Run, Workflow } from '../../shared/types';
import { button, click, field, mountApp, row, type, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

const at = '2026-10-22T00:00:00.000Z';
const build: Workflow = {
  id: 'w1',
  name: 'build',
  version: 2,
  initialStepId: 's1',
  variables: [
    { name: 'ticket', type: 'string', default: '' },
    { name: 'fresh', type: 'string', default: 'new' },
  ],
  steps: [],
  edges: [],
  createdAt: at,
  updatedAt: at,
};
const failed: Run = {
  id: 'r1',
  workflowId: 'w1',
  workflow: {
    ...build,
    version: 1,
    variables: [
      { name: 'ticket', type: 'string', default: '' },
      { name: 'old', type: 'string', default: '' },
    ],
  },
  contextId: 'c1',
  context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
  request: 'Fix #12',
  variables: { ticket: 'T-1', old: 'x' },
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
const copy: Workflow = {
  ...build,
  id: 'w2',
  name: 'build (copy)',
  version: 1,
  variables: [{ name: 'ticket', type: 'string', default: 'none' }],
};
const orbit = { ...failed.context, id: 'c2', name: 'orbit', cwd: '/work/orbit' };

/** A second failed run, of another workflow name, for the overlap journey. */
const otherFailed: Run = { ...failed, id: 'r4', request: 'Fix #14', workflow: { ...failed.workflow, name: 'deploy' } };

interface Store {
  workflows: Workflow[];
  contexts: Run['context'][];
  /** Routes that answer 404 with `{ error }` instead, until removed. */
  missing: Set<string>;
}

/** The runs API: two failed runs and a done run, workflows `build` (v2) and its copy, two contexts. */
function fakeRuns(store: Partial<Store> = {}) {
  const { workflows = [build, copy], contexts = [orbit, failed.context], missing = new Set<string>() } = store;
  const run = (r: Run) => () => r;
  const api = serveFakeApi({
    'GET /api/runs': () => [summary(failed), summary(otherFailed), summary(done)],
    'GET /api/runs/r1': run(failed),
    'GET /api/runs/r2': run(done),
    'GET /api/runs/r3': run(cancelled),
    'GET /api/runs/r4': run(otherFailed),
    'GET /api/runs/r9': () => ({ ...failed, id: 'r9', status: 'running', error: undefined }),
    'GET /api/workflows': () => workflows,
    'GET /api/contexts': () => contexts,
    'POST /api/runs': () => ({ id: 'r9' }),
  });
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const route = `${init?.method ?? 'GET'} ${new URL(String(input), 'http://rails.test').pathname}`;
    if (missing.has(route)) return new Response(JSON.stringify({ error: `${route} not found` }), { status: 404 });
    return fetch(input, init);
  };
  return api;
}

/** The banner that mentions `text`. */
const bannerWith = (text: string) => () =>
  [...document.querySelectorAll('.error-banner')].find((b) => b.textContent?.includes(text));

/** The link to `runId` in the "Filled from failed run" note. */
const filledFrom = (runId: string) =>
  [...document.querySelectorAll('form p')]
    .find((p) => p.textContent?.includes('Filled from failed run'))
    ?.querySelector(`a[href="/runs/${runId}"]`);

const isAt = (path: string) => () => (app?.location() === path ? path : undefined);

/** The form fields, once the form is filled with `request`. */
async function filledWith(request: string) {
  await waitFor(() => field<HTMLTextAreaElement>('Request')?.value === request, `the form filled with "${request}"`);
  const select = (label: string) => {
    const el = field<HTMLSelectElement>(label)!;
    return { value: el.value, text: el.selectedOptions[0]?.textContent };
  };
  return {
    workflow: select('Workflow'),
    context: select('Context').value,
    request: field<HTMLTextAreaElement>('Request')!,
    ticket: field<HTMLInputElement>('ticket')?.value,
    fresh: field<HTMLInputElement>('fresh')?.value,
    old: field<HTMLInputElement>('old'),
  };
}

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

test('Re-run on a failed row fills Start a run with the stored workflow, and starts nothing', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs');

  const failedRow = await waitFor(() => row('build'), 'the failed row');
  assert.equal(button('Re-run', row('done')!), undefined, 'a done run offers no Re-run');
  await click(button('Re-run', failedRow)!);
  assert.equal(app.location(), '/runs?rerun=r1');

  const form = await filledWith('Fix #12');
  assert.deepEqual(form.workflow, { value: 'w1', text: 'build (v2)' }, 'the stored version, not the run\'s v1');
  assert.equal(form.context, 'c1');
  assert.equal(form.ticket, 'T-1');
  assert.equal(form.fresh, 'new', 'a new variable takes its default');
  assert.equal(form.old, undefined, 'a dropped variable is not shown');
  assert.equal(document.activeElement, form.request, 'the request is ready to edit');
  assert.ok(filledFrom('r1'), 'the note links the failed run');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [], 'nothing is started');
});

test('Start on a filled form starts the stored workflow and opens the new run', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs?rerun=r1');

  await filledWith('Fix #12');
  await click(button('Start')!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w1', contextId: 'c1', request: 'Fix #12', variables: { ticket: 'T-1', fresh: 'new' } },
  ]);
});

test('the request and the workflow can be changed before Start', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs?rerun=r1');

  const form = await filledWith('Fix #12');
  await type(form.request, 'Fix #12 again');
  const workflow = field<HTMLSelectElement>('Workflow')!;
  await act(async () => {
    workflow.value = 'w2';
    workflow.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => field<HTMLInputElement>('fresh') === undefined, 'the copy\'s variables');
  await click(button('Start')!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w2', contextId: 'c1', request: 'Fix #12 again', variables: { ticket: 'none' } },
  ]);
});

test('Re-run in the header of a failed run fills Start a run the same way', async () => {
  const api = fakeRuns();
  app = await mountApp('/runs/r1');

  await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
  await waitFor(isAt('/runs?rerun=r1'), 'the Runs tab');
  const form = await filledWith('Fix #12');
  assert.equal(form.workflow.text, 'build (v2)');
  assert.equal(form.ticket, 'T-1');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), []);
});

test('a run that cannot be read shows why, leaves a usable form, and Try again fills it', async () => {
  const missing = new Set(['GET /api/runs/r1']);
  const api = fakeRuns({ missing });
  app = await mountApp('/runs?rerun=r1');

  await waitFor(bannerWith('Could not fill from run r1'), 'the read failure');
  assert.equal(field<HTMLTextAreaElement>('Request')?.value, '');
  assert.equal(button('Start')?.disabled, false, 'the form still starts a fresh run');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), []);

  missing.clear();
  await click(button('Try again')!);
  await filledWith('Fix #12');
  assert.equal(bannerWith('Could not fill')(), undefined, 'the failure is cleared');
});

test('a run whose workflow is gone says so and keeps the context and request', async () => {
  fakeRuns({ workflows: [copy] });
  app = await mountApp('/runs?rerun=r1');

  const form = await filledWith('Fix #12');
  await waitFor(bannerWith('The workflow of run r1 no longer exists'), 'the workflow warning');
  assert.equal(form.workflow.value, 'w2', 'the first workflow is picked');
  assert.equal(form.context, 'c1');
  assert.equal(form.ticket, 'none', 'the picked workflow\'s defaults');
});

test('a run whose context is gone says so and picks the first context', async () => {
  fakeRuns({ contexts: [orbit] });
  app = await mountApp('/runs?rerun=r1');

  const form = await filledWith('Fix #12');
  await waitFor(bannerWith('The context of run r1 no longer exists'), 'the context warning');
  assert.equal(form.context, 'c2');
  assert.equal(form.ticket, 'T-1');
});

test('Re-run on another row while the form is filled fills it from that run', async () => {
  fakeRuns();
  app = await mountApp('/runs?rerun=r1');

  await filledWith('Fix #12');
  await click(button('Re-run', await waitFor(() => row('deploy'), 'the deploy row'))!);
  assert.equal(app.location(), '/runs?rerun=r4');
  await filledWith('Fix #14');
  assert.ok(filledFrom('r4'), 'the note links r4');
});

for (const run of [done, cancelled]) {
  test(`the page of a ${run.status} run offers no Re-run`, async () => {
    fakeRuns();
    app = await mountApp(`/runs/${run.id}`);
    await waitFor(() => button('Cancel'), 'the run header');
    assert.equal(button('Re-run'), undefined);
  });
}
