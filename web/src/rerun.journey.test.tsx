// Journey: re-run any run, whatever its status, from a filled Start a run form, in the mounted app.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerun.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { act } from 'react';
import type { RunSummary } from '../../shared/api';
import type { Run, RunStatus, Workflow } from '../../shared/types';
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
  steps: [
    { id: 's1', name: 'Implement', kind: 'agent', model: 'opus', effort: 'high', needs: ['interactive'], dispatch: 'Fix it.', script: '', position: { x: 0, y: 0 } },
  ],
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
  pending: [],
  joins: {},
  pauseRequested: false,
  history: [],
  requests: [],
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
  currentStepNames: [],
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

/** A running run, of another workflow name, for the overlap journeys: a run need not have ended to be re-run. */
const otherRunning: Run = { ...failed, id: 'r4', status: 'running', error: undefined, request: 'Fix #14', workflow: { ...failed.workflow, name: 'deploy' } };

const STATUSES: RunStatus[] = ['running', 'waiting', 'paused', 'done', 'failed', 'cancelled'];
/**
 * One run per status, each with its own workflow name and request. Its steps changed `ticket` and
 * `cwd` after the start, so a re-run that took step outputs instead of start values would show.
 */
const byStatus: Run[] = STATUSES.map((status) => ({
  ...failed,
  id: `m-${status}`,
  status,
  error: status === 'failed' ? failed.error : undefined,
  request: `Redo ${status}`,
  workflow: { ...failed.workflow, name: `${status} job` },
  current: { vars: { ticket: 'T-2', cwd: '/work/rails/wt-step' }, artifacts: ['plan.md'] },
}));

interface Store {
  workflows: Workflow[];
  contexts: Run['context'][];
  /** Routes that answer 404 with `{ error }` instead, until removed. */
  missing: Set<string>;
  /** Routes whose answer waits until their promise settles. */
  held: Map<string, Promise<void>>;
  /** Routes whose request fails before reaching the server (a network error), until removed. */
  broken: Set<string>;
  /** Routes the server refuses with this status and `{ error }`, until removed. */
  refused: Map<string, number>;
  /** The runs the Runs tab lists. */
  runs: Run[];
}

/** The runs API: a failed, a running and a done run by default, workflows `build` (v2) and its copy, two contexts. */
function fakeRuns(store: Partial<Store> = {}) {
  const { workflows = [build, copy], contexts = [orbit, failed.context], missing = new Set<string>(), held = new Map(), broken = new Set<string>(), refused = new Map<string, number>(), runs = [failed, otherRunning, done] } = store;
  const run = (r: Run) => () => r;
  const api = serveFakeApi({
    'GET /api/runs': () => runs.map(summary),
    'GET /api/runs/r1': run(failed),
    'GET /api/runs/r2': run(done),
    'GET /api/runs/r3': run(cancelled),
    'GET /api/runs/r4': run(otherRunning),
    ...Object.fromEntries(byStatus.map((r) => [`GET /api/runs/${r.id}`, run(r)])),
    'GET /api/runs/r9': () => ({ ...failed, id: 'r9', status: 'running', error: undefined }),
    'GET /api/workflows': () => workflows,
    'GET /api/contexts': () => contexts,
    'POST /api/runs': () => ({ id: 'r9' }),
  });
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const route = `${init?.method ?? 'GET'} ${new URL(String(input), 'http://rails.test').pathname}`;
    await held.get(route);
    if (broken.has(route)) throw new TypeError(`${route}: network error`);
    const status = refused.get(route);
    if (status) return new Response(JSON.stringify({ error: `${route} refused` }), { status });
    if (missing.has(route)) return new Response(JSON.stringify({ error: `${route} not found` }), { status: 404 });
    return fetch(input, init);
  };
  return api;
}

/** The banner that mentions `text`. */
const bannerWith = (text: string) => () =>
  [...document.querySelectorAll('.error-banner')].find((b) => b.textContent?.includes(text));

/** The link to `runId` in the "Filled from run" note. */
const filledFrom = (runId: string) =>
  [...document.querySelectorAll('form p')]
    .find((p) => p.textContent?.includes('Filled from run'))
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

test('every row of the Runs tab offers Re-run, and nothing is read or started before a click', async () => {
  const api = fakeRuns({ runs: byStatus });
  app = await mountApp('/runs');

  for (const run of byStatus) {
    const found = await waitFor(() => row(`${run.status} job`), `the ${run.status} row`);
    assert.ok(button('Re-run', found), `the ${run.status} row offers Re-run`);
    assert.equal(button('Re-run', found)!.disabled, false);
  }
  assert.deepEqual(api.sent.filter((r) => r.route.startsWith('GET /api/runs/')), [], 'no run is read ahead of a click');
  assert.deepEqual(api.sent.filter((r) => !r.route.startsWith('GET ')), [], 'nothing is written');
});

for (const source of byStatus) {
  test(`Re-run on a ${source.status} row fills Start a run from its start values, and Start starts a new run`, async () => {
    const api = fakeRuns({ runs: byStatus });
    app = await mountApp('/runs');

    await click(button('Re-run', await waitFor(() => row(`${source.status} job`), `the ${source.status} row`))!);
    assert.equal(app.location(), `/runs?rerun=${source.id}`);
    const form = await filledWith(`Redo ${source.status}`);
    assert.deepEqual(form.workflow, { value: 'w1', text: 'build (v2)' }, 'the stored workflow');
    assert.equal(form.context, 'c1');
    assert.equal(form.ticket, 'T-1', 'the start value, not the step output T-2');
    assert.equal(form.fresh, 'new');
    assert.equal(document.activeElement, form.request, 'the request is ready to edit');
    assert.ok(filledFrom(source.id), 'the note links the source run');
    assert.deepEqual(api.sent.filter((r) => !r.route.startsWith('GET ')), [], 'the fill writes nothing');

    await type(form.request, `Redo ${source.status} again`);
    await click(button('Start')!);
    await waitFor(isAt('/runs/r9'), 'the new run to open');
    assert.deepEqual(
      api.sent.filter((r) => !r.route.startsWith('GET ')),
      [{ route: 'POST /api/runs', body: { workflowId: 'w1', contextId: 'c1', request: `Redo ${source.status} again`, variables: { ticket: 'T-1', fresh: 'new' } } }],
      'one start, with no step output, and nothing sent to the source run',
    );
  });
}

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

test('Re-run reads the workflows again, so a version saved after the page opened is used', async () => {
  const workflows = [failed.workflow, copy];
  fakeRuns({ workflows });
  app = await mountApp('/runs');
  await waitFor(() => field<HTMLSelectElement>('Workflow')?.selectedOptions[0]?.textContent === 'build (v1)', 'v1');

  workflows[0] = build; // saved as v2 in another tab
  await click(button('Re-run', await waitFor(() => row('build'), 'the failed row'))!);
  const form = await filledWith('Fix #12');
  assert.deepEqual(form.workflow, { value: 'w1', text: 'build (v2)' });
  assert.equal(form.old, undefined, 'a variable v2 dropped is not shown');
  assert.equal(form.fresh, 'new', 'a variable v2 added takes its default');
});

test('a second Re-run that cannot be read clears the first fill', async () => {
  const missing = new Set(['GET /api/runs/r4']);
  const api = fakeRuns({ missing });
  app = await mountApp('/runs?rerun=r1');

  await filledWith('Fix #12');
  await click(button('Re-run', await waitFor(() => row('deploy'), 'the deploy row'))!);
  await waitFor(bannerWith('Could not fill from run r4'), 'the read failure');
  const form = await filledWith('');
  assert.equal(form.ticket, '', 'the workflow default, not r1\'s value');
  assert.ok(!filledFrom('r1'), 'r1 is no longer named as the source');
  await click(button('Start')!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w1', contextId: 'c2', request: '', variables: { ticket: '', fresh: 'new' } },
  ]);
});

test('a slow read of an earlier Re-run does not overwrite a later one', async () => {
  let release!: () => void;
  const held = new Map([['GET /api/runs/r1', new Promise<void>((resolve) => (release = resolve))]]);
  fakeRuns({ held });
  app = await mountApp('/runs?rerun=r1');

  await waitFor(() => document.body.textContent?.includes('Filling from run r1'), 'the r1 read');
  await click(button('Re-run', await waitFor(() => row('deploy'), 'the deploy row'))!);
  await filledWith('Fix #14');
  await act(async () => release());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(field<HTMLTextAreaElement>('Request')?.value, 'Fix #14');
  assert.ok(filledFrom('r4'), 'the note still links r4');
  assert.ok(!filledFrom('r1'), 'the r1 reply is dropped');
  assert.equal(document.body.textContent?.includes('Filling from run'), false);
});

/** Records console.warn calls until restored. */
function recordWarnings() {
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => warned.push(args.map(String).join(' '));
  return { warned, restore: () => (console.warn = warn) };
}

test('while a second Re-run is read, the form is fresh, not part of the first fill', async () => {
  let release!: () => void;
  const held = new Map([['GET /api/runs/r4', new Promise<void>((resolve) => (release = resolve))]]);
  const api = fakeRuns({ held });
  app = await mountApp('/runs?rerun=r1');

  await filledWith('Fix #12');
  await click(button('Re-run', await waitFor(() => row('deploy'), 'the deploy row'))!);
  await waitFor(() => document.body.textContent?.includes('Filling from run r4'), 'the r4 read');
  const form = await filledWith('');
  assert.equal(form.workflow.value, 'w1', 'the first workflow');
  assert.equal(form.context, 'c2', 'the first context, not r1\'s');
  assert.equal(form.ticket, '', 'the workflow default, not r1\'s value');
  assert.ok(!filledFrom('r1'), 'r1 is no longer named as the source');
  await click(button('Start')!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w1', contextId: 'c2', request: '', variables: { ticket: '', fresh: 'new' } },
  ]);
  release();
});

for (const route of ['GET /api/workflows', 'GET /api/contexts']) {
  test(`a second Re-run whose ${route.split('/').pop()} cannot be read clears the first fill, logs, and Try again fills`, async () => {
    const broken = new Set<string>();
    const api = fakeRuns({ broken });
    app = await mountApp('/runs?rerun=r1');
    await filledWith('Fix #12');

    const warnings = recordWarnings();
    try {
      broken.add(route);
      await click(button('Re-run', await waitFor(() => row('deploy'), 'the deploy row'))!);
      await waitFor(bannerWith('Could not fill from run r4'), 'the fill failure');
      assert.ok(warnings.warned.some((w) => w.includes('Re-run of r4') && w.includes('network error')), 'the failure is logged');
      assert.equal(field('Request'), undefined, 'no part of the r1 fill is left to start');
      assert.equal(button('Start'), undefined);
    } finally {
      warnings.restore();
    }

    broken.clear();
    await click(button('Try again')!);
    await filledWith('Fix #14');
    assert.ok(filledFrom('r4'));
    assert.equal(bannerWith('Could not fill')(), undefined, 'the failure is cleared');
    assert.deepEqual(api.bodiesSentTo('POST /api/runs'), []);
  });
}

test('a Re-run opened directly whose lists and run both fail logs both, and Try again fills', async () => {
  const broken = new Set(['GET /api/workflows', 'GET /api/runs/r1']);
  fakeRuns({ broken });
  const warnings = recordWarnings();
  try {
    app = await mountApp('/runs?rerun=r1');
    await waitFor(bannerWith('Could not fill from run r1'), 'the fill failure');
    await waitFor(() => warnings.warned.some((w) => w.includes('GET /api/runs/r1')), 'the run failure logged');
    assert.ok(warnings.warned.some((w) => w.includes('GET /api/workflows')), 'the list failure is logged');
  } finally {
    warnings.restore();
  }
  broken.clear();
  await click(button('Try again')!);
  await filledWith('Fix #12');
});

for (const [entry, open] of [
  ['a direct link', async () => (app = await mountApp('/runs?rerun=r1'))],
  [
    'the run page',
    async () => {
      app = await mountApp('/runs/r1');
      await click(await waitFor(() => button('Re-run'), 'the Re-run button'));
    },
  ],
] as const) {
  test(`Re-run from ${entry} puts the cursor in Request once filled`, async () => {
    fakeRuns();
    await open();
    const form = await filledWith('Fix #12');
    await waitFor(() => document.activeElement === form.request, 'the Request focus');
  });
}

test('Re-run on the same run again reads the stored workflow again and fills afresh', async () => {
  const workflows = [failed.workflow, copy];
  fakeRuns({ workflows });
  app = await mountApp('/runs?rerun=r1');
  const first = await filledWith('Fix #12');
  assert.equal(first.workflow.text, 'build (v1)');
  await type(first.request, 'edited');

  workflows[0] = build; // saved as v2 in another tab
  await click(button('Re-run', await waitFor(() => row('build'), 'the failed row'))!);
  const form = await filledWith('Fix #12');
  assert.deepEqual(form.workflow, { value: 'w1', text: 'build (v2)' });
  assert.equal(form.fresh, 'new');
  assert.equal(form.old, undefined);
});

test('a refused Start keeps the filled form, and Start again starts it', async () => {
  const refused = new Map([['POST /api/runs', 409]]);
  const api = fakeRuns({ refused });
  app = await mountApp('/runs?rerun=r1');

  const form = await filledWith('Fix #12');
  await type(form.request, 'Fix #12 again');
  await click(button('Start')!);
  await waitFor(bannerWith('POST /api/runs refused'), 'the refusal');
  assert.equal(app.location(), '/runs?rerun=r1', 'the form stays open');
  const kept = await filledWith('Fix #12 again');
  assert.equal(kept.ticket, 'T-1', 'the filled values are kept');
  assert.ok(filledFrom('r1'));
  assert.equal(button('Start')?.disabled, false, 'Start is on again');

  refused.clear();
  await click(button('Start')!);
  await waitFor(isAt('/runs/r9'), 'the new run to open');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w1', contextId: 'c1', request: 'Fix #12 again', variables: { ticket: 'T-1', fresh: 'new' } },
  ]);
});

test('a run read that fails is logged when it fails, even if the user leaves before the lists are read', async () => {
  let release!: () => void;
  const held = new Map([['GET /api/workflows', new Promise<void>((resolve) => (release = resolve))]]);
  fakeRuns({ held, broken: new Set(['GET /api/runs/r1']) });
  const warnings = recordWarnings();
  try {
    app = await mountApp('/runs?rerun=r1');
    await waitFor(() => warnings.warned.some((w) => w.includes('Re-run of r1') && w.includes('GET /api/runs/r1')), 'the run failure logged while the lists are read');
    await click(document.querySelector<HTMLElement>('nav a[href="/runs"]')!);
    assert.equal(app.location(), '/runs');
    await act(async () => release());
    await waitFor(() => field('Request'), 'the plain form');
    assert.equal(bannerWith('Could not fill')(), undefined, 'the left Re-run shows nothing on the plain form');
  } finally {
    warnings.restore();
    release();
  }
});

test('lists that cannot be read show Try again at once, while the run is still read', async () => {
  let release!: () => void;
  const held = new Map([['GET /api/runs/r1', new Promise<void>((resolve) => (release = resolve))]]);
  const broken = new Set(['GET /api/workflows']);
  fakeRuns({ held, broken });
  const warnings = recordWarnings();
  try {
    app = await mountApp('/runs?rerun=r1');
    await waitFor(bannerWith('Could not fill from run r1'), 'the list failure, before the run answers');
    assert.ok(button('Try again'), 'Try again is offered');
    assert.ok(warnings.warned.some((w) => w.includes('Re-run of r1') && w.includes('GET /api/workflows')), 'the list failure is logged');
  } finally {
    warnings.restore();
  }
  broken.clear();
  release();
  await click(button('Try again')!);
  await filledWith('Fix #12');
});
