// Journey: dispatch a run from the Contexts tab, in the mounted app.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/dispatch.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Context, Workflow } from '../../shared/types';
import { button, click, field, mountApp, row, type, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';
import { fakeBroker } from './testing/fakeBroker';

const at = '2026-10-22T00:00:00.000Z';
const rails: Context = { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at };
const orbit: Context = { ...rails, id: 'c2', name: 'orbit', cwd: '/work/orbit' };
const build: Workflow = {
  id: 'w1',
  name: 'build',
  version: 1,
  initialStepId: 's1',
  variables: [{ name: 'worker', type: 'model', default: 'opus' }],
  steps: [
    { id: 's1', name: 'Implement', kind: 'agent', model: 'opus', effort: 'high', dispatch: 'Ship it.', script: '', bindings: { model: 'worker' }, position: { x: 0, y: 0 } },
    { id: 's2', name: 'Review', kind: 'agent', model: 'gpt-6-astra', personal: true, dispatch: 'Review it.', script: '', position: { x: 200, y: 0 } },
  ],
  edges: [{ id: 'e1', from: 's1', to: 's2', rule: { kind: 'always' } }],
  createdAt: at,
  updatedAt: at,
};

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

test('Dispatch on a context row starts a run with that context from the Runs tab', async () => {
  const api = serveFakeApi({
    'GET /api/contexts': () => [rails, orbit],
    'GET /api/workflows': () => [build],
    'GET /api/runs': () => [],
    'POST /api/runs': () => ({ id: 'r9' }),
  });
  const broker = fakeBroker();
  app = await mountApp('/contexts', { broker });

  // orbit sorts first, so starting with rails shows the dispatched context wins over the first one.
  const railsRow = await waitFor(() => row('/work/rails'), 'the rails row');
  await click(button('Dispatch', railsRow)!);
  assert.equal(app.location(), '/runs?context=c1');
  assert.equal(document.querySelector('h1')?.textContent, 'Runs');

  // The form loads its contexts after the page shows, then picks the dispatched one.
  const context = await waitFor(() => field<HTMLSelectElement>('Context'), 'the Context field');
  assert.equal(context.value, 'c1');
  const request = field<HTMLTextAreaElement>('Request')!;
  assert.equal(document.activeElement, request, 'the request is ready to type');

  // The model variable offers the broker's models, read once through the broker port.
  const worker = await waitFor(() => field<HTMLSelectElement>('worker'), 'the worker field');
  await waitFor(() => !worker.disabled, 'the catalog');
  assert.deepEqual([...worker.options].map((o) => o.value), ['fable', 'opus', 'gpt-6-astra', 'gpt-6-luna']);
  assert.equal(worker.value, 'opus');
  assert.equal(broker.catalogReads(), 1);

  await type(request, 'Ship the dispatch button');
  await click(button('Start')!);
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [
    { workflowId: 'w1', contextId: 'c1', request: 'Ship the dispatch button', variables: { worker: 'opus' } },
  ]);
  assert.equal(app.location(), '/runs/r9');
});

test('a dispatched context that no longer exists falls back to the first context', async () => {
  serveFakeApi({
    'GET /api/contexts': () => [rails, orbit],
    'GET /api/workflows': () => [build],
    'GET /api/runs': () => [],
  });
  app = await mountApp('/runs?context=gone');
  const context = await waitFor(() => field<HTMLSelectElement>('Context'), 'the Context field');
  assert.equal(context.value, 'c2');
});
