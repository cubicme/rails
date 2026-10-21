// Journey: read a run's artifacts, in the mounted app.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/artifacts.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Artifact, Run, StepRecord } from '../../shared/types';
import { button, click, mountApp, row, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

const at = '2026-10-22T00:00:00.000Z';
const artifacts: Artifact[] = [
  { name: '1-plan.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: at, bytes: 40 },
  { name: '1-planning.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: at, bytes: 30 },
  { name: 'build.log', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: at, bytes: 20 },
];
const texts: Record<string, string> = {
  '1-plan.md': '# Plan\n\n1. Do it',
  '1-planning.md': '## Planned\n\nSee **the plan**.',
  'build.log': '# not a heading',
};
const planning: StepRecord = {
  index: 1,
  stepId: 's1',
  stepName: 'Planning',
  kind: 'script',
  preferredAgent: 'claude',
  agent: 'claude',
  allocationReason: '',
  context: { vars: {}, artifacts: [] },
  protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
  startedAt: at,
  finishedAt: at,
  exitCode: 0,
  status: 'succeeded',
  messageArtifact: '1-planning.md',
  artifactsOut: ['1-plan.md', 'build.log'],
};
const run: Run = {
  id: 'r1',
  workflowId: 'w1',
  workflow: { id: 'w1', name: 'build', version: 1, initialStepId: null, variables: [], steps: [], edges: [], createdAt: at, updatedAt: at },
  contextId: 'c1',
  context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
  request: '',
  variables: {},
  current: { vars: {}, artifacts },
  status: 'succeeded',
  pendingStepId: null,
  pauseRequested: false,
  history: [planning],
  requests: [],
  pendingAnswer: null,
  createdAt: at,
  updatedAt: at,
};

let app: MountedApp | undefined;
beforeEach(async () => {
  serveFakeApi({
    'GET /api/runs/r1': () => run,
    'GET /api/runs/r1/steps/0/log': () => ({ text: '', bytes: 0 }),
    'GET /api/runs/r1/artifacts/1-plan.md': () => texts['1-plan.md'],
    'GET /api/runs/r1/artifacts/1-planning.md': () => texts['1-planning.md'],
    'GET /api/runs/r1/artifacts/build.log': () => texts['build.log'],
  });
  app = await mountApp('/runs/r1');
});
afterEach(() => app?.unmount());

const history = () => document.querySelector<HTMLElement>('.history-item')!;
const openDialog = () => document.querySelector<HTMLDialogElement>('dialog.artifact-modal');
const shownIn = (dialog: HTMLDialogElement, selector: string) => dialog.querySelector(selector)?.textContent;

/** Waits for the modal of `name` to show its loaded text. */
async function modalOf(name: string): Promise<HTMLDialogElement> {
  const dialog = await waitFor(() => openDialog(), `the modal of ${name}`);
  assert.equal(dialog.open, true, 'the modal is shown, not just in the page');
  assert.equal(dialog.getAttribute('aria-label'), name);
  await waitFor(() => !dialog.textContent?.includes('Loading...'), `the text of ${name}`);
  return dialog;
}

test('a markdown artifact opened from the Artifacts table shows rendered in a modal, until closed', async () => {
  await click(await waitFor(() => row('1-plan.md', document.querySelector('.artifacts-table')!), 'the artifact row'));
  const dialog = await modalOf('1-plan.md');
  assert.equal(shownIn(dialog, '.markdown h1'), 'Plan');
  assert.equal(shownIn(dialog, '.markdown ol li'), 'Do it');

  await click(button('Raw', dialog)!);
  assert.equal(shownIn(dialog, 'pre'), texts['1-plan.md']);

  await click(button('Close', dialog)!);
  assert.equal(openDialog(), null);
});

test('an artifact a history step produced opens in the same modal; a log stays plain text', async () => {
  await waitFor(() => document.querySelector('.history-item'), 'the history');
  await click(button('build.log', history())!);
  const dialog = await modalOf('build.log');
  assert.equal(shownIn(dialog, 'pre'), '# not a heading');
  assert.equal(dialog.querySelector('.markdown'), null);
});

test("a step's Message opens its markdown rendered in the modal", async () => {
  await waitFor(() => document.querySelector('.history-item'), 'the history');
  await click(button('Message', history())!);
  const dialog = await modalOf('1-planning.md');
  assert.equal(shownIn(dialog, '.markdown h2'), 'Planned');
  assert.equal(shownIn(dialog, '.markdown strong'), 'the plan');
  assert.equal(history().querySelector('.history-panel'), null, 'the message is not also shown inline');
});
