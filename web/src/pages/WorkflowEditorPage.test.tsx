import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { WorkflowInput } from '../../../shared/api';
import type { Workflow } from '../../../shared/types';
import { button, click, field, mountApp, type, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';

const at = '2026-12-07T00:00:00.000Z';
const echo: Workflow = {
  id: 'w1',
  name: 'tool echo',
  version: 1,
  initialStepId: 's1',
  variables: [{ name: 'word', type: 'string', default: '' }],
  steps: [{ id: 's1', name: 'echo', kind: 'script', model: '', dispatch: '', script: 'echo hi', position: { x: 0, y: 0 } }],
  edges: [],
  description: 'Echoes a word back.',
  outputs: [{ name: 'reply', description: 'the word, echoed' }],
  createdAt: at,
  updatedAt: at,
};

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

async function openEditor(workflow: Workflow) {
  const api = serveFakeApi({
    'GET /api/workflows/w1': () => workflow,
    'PUT /api/workflows/w1': (body) => ({ ...workflow, ...(body as WorkflowInput), version: workflow.version + 1 }),
  });
  app = await mountApp('/workflows/w1');
  const panel = await waitFor(() => document.querySelector<HTMLElement>('.tool-panel'), 'the tool panel');
  await waitFor(() => field<HTMLTextAreaElement>('Description', panel)?.value, 'the stored workflow');
  return { api, panel };
}

const outputRows = (panel: HTMLElement) => [...panel.querySelectorAll<HTMLElement>('.output-row')];
const outputsShown = (panel: HTMLElement) =>
  outputRows(panel).map((row) => [field<HTMLInputElement>('Name', row)!.value, field<HTMLInputElement>('Description', row)!.value]);

test('the tool panel shows what the workflow tells its callers, beside the run variables', async () => {
  const { panel } = await openEditor({ ...echo, release: 'stop' });
  assert.equal(panel.querySelector('h3')?.textContent, 'Used as a tool');
  assert.equal(panel.previousElementSibling?.querySelector('h3')?.textContent, 'Run variables');
  assert.equal(field<HTMLTextAreaElement>('Description', panel)!.value, 'Echoes a word back.');
  assert.deepEqual(outputsShown(panel), [['reply', 'the word, echoed']]);
  assert.equal(field<HTMLInputElement>('Release answer', panel)!.value, 'stop');
});

test('the description, the outputs and the release answer are saved with the workflow', async () => {
  const { api, panel } = await openEditor(echo);
  await type(field<HTMLTextAreaElement>('Description', panel)!, 'Echoes a word back.\nUse it to test calls.');
  await click(button('Add output', panel)!);
  const [, added] = outputRows(panel);
  await type(field<HTMLInputElement>('Name', added)!, 'loud');
  await type(field<HTMLInputElement>('Description', added)!, 'the word in capitals');
  await click(button('Remove', outputRows(panel)[0])!);
  await type(field<HTMLInputElement>('Release answer', panel)!, 'stop');
  assert.deepEqual(outputsShown(panel), [['loud', 'the word in capitals']]);

  await click(button('Save')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/workflows/w1').length > 0, 'the save');
  const [sent] = api.bodiesSentTo('PUT /api/workflows/w1') as WorkflowInput[];
  assert.equal(sent.description, 'Echoes a word back.\nUse it to test calls.');
  assert.deepEqual(sent.outputs, [{ name: 'loud', description: 'the word in capitals' }]);
  assert.equal(sent.release, 'stop');
  await waitFor(() => document.querySelector('.notice')?.textContent === 'Saved version 2', 'the saved notice');
});

test('an emptied tool panel is saved as explicit empty values, so the save clears them', async () => {
  const { api, panel } = await openEditor(echo);
  await type(field<HTMLTextAreaElement>('Description', panel)!, '');
  await click(button('Remove', outputRows(panel)[0])!);
  await click(button('Save')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/workflows/w1').length > 0, 'the save');
  const [sent] = api.bodiesSentTo('PUT /api/workflows/w1') as WorkflowInput[];
  assert.deepEqual([sent.description, sent.outputs, sent.release], ['', [], '']);
});

test('an output with a reserved name shows as a warning', async () => {
  const { panel } = await openEditor(echo);
  await type(field<HTMLInputElement>('Name', outputRows(panel)[0])!, 'cwd');
  const warnings = await waitFor(() => document.querySelector('.warnings'), 'the warnings');
  assert.match(warnings.textContent ?? '', /Output "cwd" uses a reserved name/);
});
