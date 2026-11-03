// The app layout: one right sidebar on every page but the workflow editor, with the page's form on
// top and the account usage under it.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/App.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Run, Workflow } from '../../shared/types';
import { button, click, field, mountApp, row, waitFor, type MountedApp } from './testing/app';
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

test('on Runs the start-run form is in the sidebar, the account usage under it, and the runs alone in the main column', async () => {
  app = await mountApp('/runs');
  const usage = await sidebarUsage();
  const form = await waitFor(() => heading('Start a run', sidebar()!)?.closest('form'), 'the start-run form in the sidebar');
  assert.ok(before(form, usage), 'the form is above the usage');
  await waitFor(() => mainColumn()?.textContent?.includes('No runs yet.'), 'the runs in the main column');
  assert.equal(usageIn(mainColumn()!), null, 'the main column has no usage panel');
  assert.equal(heading('Start a run', mainColumn()!), undefined, 'the main column has no start-run form');
});

test('on Contexts the context form is in the sidebar above the usage, and the table in the main column', async () => {
  app = await mountApp('/contexts');
  const usage = await sidebarUsage();
  const form = await waitFor(() => heading('New context', sidebar()!)?.closest('form'), 'the context form in the sidebar');
  assert.ok(before(form, usage), 'the form is above the usage');
  await waitFor(() => mainColumn()?.textContent?.includes('/work/rails'), 'the contexts table in the main column');
  assert.equal(usageIn(mainColumn()!), null);
  assert.equal(mainColumn()!.querySelector('form'), null, 'the main column has no form');

  // A row of the main column still drives the form in the sidebar.
  await click(button('rails', row('/work/rails')!)!);
  assert.ok(heading('Edit context', sidebar()!), 'the sidebar form edits the row');
  assert.equal(field<HTMLInputElement>('Name', sidebar()!)?.value, 'rails');
});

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

const navLink = (label: string) =>
  [...document.querySelectorAll<HTMLAnchorElement>('.topbar nav a')].find((a) => a.textContent?.trim() === label)!;

test('moving Runs, Workflows, Runs asks the broker for the usage once', async () => {
  const { broker, reads } = countingBroker();
  app = await mountApp('/runs', { broker });
  await sidebarUsage();
  await waitFor(() => reads.length > 0, 'the first usage read');
  await click(navLink('Workflows'));
  await waitFor(() => heading('Workflows', mainColumn()!), 'the Workflows page');
  await click(navLink('Runs'));
  await waitFor(() => heading('Runs', mainColumn()!), 'the Runs page');
  await sidebarUsage();
  assert.deepEqual(reads, [false]);
});

test('moving Runs, the editor (no sidebar), Runs asks the broker for the usage once: the store keeps the answer while the usage is unmounted', async () => {
  const { broker, reads } = countingBroker();
  app = await mountApp('/runs', { broker });
  await sidebarUsage();
  await waitFor(() => reads.length > 0, 'the first usage read');
  await click(navLink('Workflows'));
  await click((await waitFor(() => row('build', mainColumn()!), 'the build workflow row')) as HTMLElement);
  await waitFor(() => document.querySelector('main .editor'), 'the editor');
  assert.equal(sidebar(), null, 'the usage is unmounted in the editor');
  await click(navLink('Runs'));
  await waitFor(() => heading('Runs', mainColumn()!), 'the Runs page');
  await sidebarUsage();
  assert.deepEqual(reads, [false], 'the answer is younger than 120 s, so coming back reads nothing');
});

test('Refresh in the sidebar asks the broker to read the providers again', async () => {
  const { broker, reads } = countingBroker();
  app = await mountApp('/inbox', { broker });
  const usage = await sidebarUsage();
  await waitFor(() => reads.length > 0, 'the first usage read');
  await click(button('Refresh', usage)!);
  await waitFor(() => reads.length > 1, 'the forced read');
  assert.deepEqual(reads, [false, true]);
});
