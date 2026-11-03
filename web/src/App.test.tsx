// The app layout: one right sidebar on every page but the workflow editor, with the page's form on
// top and the account usage under it.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/App.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Run, Workflow } from '../../shared/types';
import { button, click, mountApp, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';
import { fakeBroker } from './testing/fakeBroker';

const at = '2026-11-03T00:00:00.000Z';
const build: Workflow = {
  id: 'w1',
  name: 'build',
  version: 1,
  initialStepId: 's1',
  variables: [],
  steps: [{ id: 's1', name: 'Implement', kind: 'agent', model: 'opus', dispatch: 'Ship it.', script: '', position: { x: 0, y: 0 } }],
  edges: [],
  createdAt: at,
  updatedAt: at,
};
const rails = { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at };
const run: Run = {
  id: 'r1',
  workflowId: 'w1',
  workflow: build,
  contextId: 'c1',
  context: rails,
  request: 'Ship it',
  variables: {},
  current: { vars: {}, artifacts: [] },
  status: 'done',
  pendingStepId: null,
  pauseRequested: false,
  history: [],
  requests: [],
  pendingAnswer: null,
  createdAt: at,
  updatedAt: at,
};

let app: MountedApp | undefined;
beforeEach(() => {
  serveFakeApi({
    'GET /api/workflows': () => [build],
    'GET /api/workflows/w1': () => build,
    'GET /api/contexts': () => [rails],
    'GET /api/runs': () => [],
    'GET /api/runs/r1': () => run,
    'GET /api/runs/r1/steps/0/log': () => ({ text: '', bytes: 0 }),
    'GET /api/requests': () => [],
  });
});
afterEach(() => {
  app?.unmount();
  app = undefined;
});

const sidebar = () => document.querySelector<HTMLElement>('aside.app-sidebar');
const usageIn = (scope: ParentNode) => scope.querySelector<HTMLElement>('section[aria-label="Account usage"]');
/** The column beside the sidebar, where the page itself shows. */
const mainColumn = () => document.querySelector<HTMLElement>('main .main-column');
const heading = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('h1, h2, h3')].find((h) => h.textContent?.trim() === text);
/** True when `first` comes before `second` in the page. */
const before = (first: Node, second: Node) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

/** The usage panel in the sidebar, once the layout shows it. */
async function sidebarUsage(): Promise<HTMLElement> {
  return waitFor(() => {
    const side = sidebar();
    return side && usageIn(side);
  }, 'the account usage in the sidebar');
}

for (const [page, path, title] of [
  ['Workflows', '/', 'Workflows'],
  ['Inbox', '/inbox', 'Inbox'],
  ['Run detail', '/runs/r1', 'build'],
] as const) {
  test(`on ${page} the sidebar shows the account usage alone`, async () => {
    app = await mountApp(path);
    await waitFor(() => mainColumn()?.textContent?.includes(title), `the ${page} page`);
    const usage = await sidebarUsage();
    const filled = [...sidebar()!.children].filter((child) => child.hasChildNodes());
    assert.deepEqual(filled, [usage], 'nothing but the usage in the sidebar');
    assert.equal(usageIn(mainColumn()!), null);
  });
}

for (const path of ['/workflows/w1', '/workflows/new']) {
  test(`the workflow editor at ${path} has no app sidebar and fills the main area`, async () => {
    app = await mountApp(path);
    await waitFor(() => document.querySelector('main .editor'), 'the editor');
    assert.equal(sidebar(), null);
    assert.equal(usageIn(document), null, 'the editor shows no usage');
    assert.ok(document.querySelector('main.main > .editor'), 'the editor sits right in main, as before the sidebar');
  });
}

/** The fake broker, with every availability read written down: true for a forced read. */
function countingBroker() {
  const broker = fakeBroker();
  const reads: boolean[] = [];
  return {
    reads,
    broker: {
      ...broker,
      availability: (refresh?: boolean) => {
        reads.push(refresh === true);
        return broker.availability(refresh);
      },
    },
  };
}

test('Refresh in the sidebar asks the broker to read the providers again', async () => {
  const { broker, reads } = countingBroker();
  app = await mountApp('/inbox', { broker });
  const usage = await sidebarUsage();
  await waitFor(() => reads.length > 0, 'the first usage read');
  await click(button('Refresh', usage)!);
  await waitFor(() => reads.length > 1, 'the forced read');
  assert.deepEqual(reads, [false, true]);
});
