import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Context, Workflow } from '../../../shared/types';
import { button, choose, click, field, mountApp, row, type, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';

const at = '2026-12-06T00:00:00.000Z';
const home: Context = { id: 'c1', name: 'home', cwd: '/work/home', text: '', personal: true, createdAt: at, updatedAt: at };
const echo: Workflow = {
  id: 'w-echo',
  name: 'tool echo',
  version: 1,
  initialStepId: null,
  variables: [
    { name: 'word', type: 'string', default: '', description: 'the word to echo' },
    { name: 'loud', type: 'boolean', default: 'false' },
  ],
  steps: [],
  edges: [],
  createdAt: at,
  updatedAt: at,
};
const hold: Workflow = { ...echo, id: 'w-hold', name: 'tool hold', variables: [] };

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

async function openContexts(contexts: Context[], workflows = [hold, echo]) {
  const api = serveFakeApi({
    'GET /api/contexts': () => contexts,
    'GET /api/workflows': () => workflows,
    'POST /api/contexts': (body) => ({ ...(body as object), id: 'new', createdAt: at, updatedAt: at }),
    'PUT /api/contexts/c1': (body) => ({ ...(body as object), id: 'c1', createdAt: at, updatedAt: at }),
  });
  app = await mountApp('/contexts');
  await waitFor(() => !document.body.textContent?.includes('Loading...'), 'the contexts');
  return api;
}

const personalBox = () => field<HTMLInputElement>('Personal')!;

test('ticking Personal on a new context saves it as personal', async () => {
  const api = await openContexts([]);
  assert.equal(personalBox().checked, false, 'a new context is a work context');
  await type(field<HTMLInputElement>('Name')!, 'side project');
  await type(field<HTMLInputElement>('Working directory')!, '/work/side');
  await click(personalBox());
  await click(button('Create context')!);
  await waitFor(() => api.bodiesSentTo('POST /api/contexts').length > 0, 'the create');
  assert.deepEqual(api.bodiesSentTo('POST /api/contexts'), [{ name: 'side project', cwd: '/work/side', text: '', personal: true, tools: [] }]);
});

test('editing a personal context shows Personal ticked; unticking it saves a work context', async () => {
  const api = await openContexts([home]);
  await click(row('home')!.querySelector('button')!);
  await waitFor(() => button('Save changes'), 'the edit form');
  assert.equal(personalBox().checked, true);
  await click(personalBox());
  await click(button('Save changes')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/contexts/c1').length > 0, 'the update');
  assert.deepEqual(api.bodiesSentTo('PUT /api/contexts/c1'), [{ name: 'home', cwd: '/work/home', text: '', personal: false, tools: [] }]);
});

const toolRows = () => [...document.querySelectorAll<HTMLElement>('.tool-row')];
const inputsOf = (tool: HTMLElement) =>
  [...tool.querySelectorAll<HTMLElement>('.tool-input')].map((input) => {
    const name = input.querySelector('code')!.textContent;
    const control = input.querySelector<HTMLInputElement>('.tool-input-head ~ textarea, .tool-input-head ~ input');
    if (!control) return `${name}: ${input.querySelector('small.muted')?.textContent}`;
    return `${name}: fixed ${control.type === 'checkbox' ? String(control.checked) : control.value}`;
  });
const fixedBox = (tool: HTMLElement, name: string) =>
  [...tool.querySelectorAll<HTMLElement>('.tool-input')]
    .find((input) => input.querySelector('code')?.textContent === name)!
    .querySelector<HTMLInputElement>('.inline-check input')!;

test('a tool added to a new context is saved with its workflow and the inputs it fixes; the others are left to the caller', async () => {
  const api = await openContexts([]);
  await type(field<HTMLInputElement>('Name')!, 'app');
  await type(field<HTMLInputElement>('Working directory')!, '/work/app');
  await click(button('Add tool')!);
  const [tool] = toolRows();
  await type(field<HTMLInputElement>('Name', tool)!, 'echo');
  const menu = field<HTMLSelectElement>('Workflow', tool)!;
  assert.deepEqual([...menu.options].map((o) => o.text), ['Choose a workflow', 'tool echo', 'tool hold'], 'the workflows by name');
  await choose(menu, 'w-echo');
  assert.deepEqual(inputsOf(tool), ['word: left to the caller', 'loud: left to the caller']);

  await click(fixedBox(tool, 'word'));
  await type(tool.querySelector<HTMLTextAreaElement>('.tool-input textarea')!, 'hi');
  assert.deepEqual(inputsOf(tool), ['word: fixed hi', 'loud: left to the caller']);
  await click(button('Create context')!);
  await waitFor(() => api.bodiesSentTo('POST /api/contexts').length > 0, 'the create');
  assert.deepEqual(api.bodiesSentTo('POST /api/contexts'), [
    { name: 'app', cwd: '/work/app', text: '', personal: false, tools: [{ name: 'echo', workflowId: 'w-echo', fixed: { word: 'hi' } }] },
  ]);
});

test('an input named __proto__ can be fixed like any other, and the context saves its value', async () => {
  const paint: Workflow = { ...echo, id: 'w-paint', name: 'tool paint', variables: [{ name: '__proto__', type: 'string', default: 'red' }] };
  const api = await openContexts([], [paint]);
  await type(field<HTMLInputElement>('Name')!, 'app');
  await type(field<HTMLInputElement>('Working directory')!, '/work/app');
  await click(button('Add tool')!);
  const [tool] = toolRows();
  await type(field<HTMLInputElement>('Name', tool)!, 'paint');
  await choose(field<HTMLSelectElement>('Workflow', tool)!, 'w-paint');

  await click(fixedBox(tool, '__proto__'));
  assert.deepEqual(inputsOf(tool), ['__proto__: fixed red'], 'ticking Fixed starts from the default');
  await type(tool.querySelector<HTMLTextAreaElement>('.tool-input textarea')!, 'blue');
  await click(button('Create context')!);
  await waitFor(() => api.bodiesSentTo('POST /api/contexts').length > 0, 'the create');
  const [sent] = api.bodiesSentTo('POST /api/contexts') as Context[];
  assert.deepEqual(Object.entries(sent.tools![0].fixed), [['__proto__', 'blue']]);
});

const withTools: Context = {
  ...home,
  tools: [
    { name: 'echo', workflowId: 'w-echo', fixed: { word: 'x', loud: 'true' } },
    { name: 'hold', workflowId: 'w-hold', fixed: {} },
  ],
};

test("editing a context shows its tools; unticking Fixed leaves the input to the caller, and Remove drops the tool", async () => {
  const api = await openContexts([withTools]);
  await click(row('home')!.querySelector('button')!);
  await waitFor(() => toolRows()[0]?.querySelector('.tool-input'), 'the tools with their workflows');
  const [echoRow, holdRow] = toolRows();
  assert.equal(field<HTMLInputElement>('Name', echoRow)!.value, 'echo');
  assert.equal(field<HTMLSelectElement>('Workflow', echoRow)!.value, 'w-echo');
  assert.deepEqual(inputsOf(echoRow), ['word: fixed x', 'loud: fixed true']);
  assert.match(holdRow.textContent ?? '', /This workflow has no inputs\./);

  await click(fixedBox(echoRow, 'loud'));
  assert.deepEqual(inputsOf(echoRow), ['word: fixed x', 'loud: left to the caller']);
  await click(button('Remove', holdRow)!);
  assert.equal(toolRows().length, 1);
  await click(button('Save changes')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/contexts/c1').length > 0, 'the update');
  assert.deepEqual(api.bodiesSentTo('PUT /api/contexts/c1'), [
    { name: 'home', cwd: '/work/home', text: '', personal: true, tools: [{ name: 'echo', workflowId: 'w-echo', fixed: { word: 'x' } }] },
  ]);
});

test('picking another workflow starts its fixed inputs afresh', async () => {
  await openContexts([withTools]);
  await click(row('home')!.querySelector('button')!);
  const echoRow = await waitFor(() => toolRows()[0]?.querySelector('.tool-input') && toolRows()[0], 'the tools');
  await choose(field<HTMLSelectElement>('Workflow', echoRow)!, 'w-hold');
  await choose(field<HTMLSelectElement>('Workflow', echoRow)!, 'w-echo');
  assert.deepEqual(inputsOf(echoRow), ['word: left to the caller', 'loud: left to the caller']);
});

test('removing the last tool sends an empty tool list, so the save clears the tools', async () => {
  const api = await openContexts([{ ...home, tools: [{ name: 'hold', workflowId: 'w-hold', fixed: {} }] }]);
  await click(row('home')!.querySelector('button')!);
  await waitFor(() => toolRows().length === 1, 'the tool');
  await click(button('Remove', toolRows()[0])!);
  await click(button('Save changes')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/contexts/c1').length > 0, 'the update');
  assert.deepEqual(api.bodiesSentTo('PUT /api/contexts/c1'), [{ name: 'home', cwd: '/work/home', text: '', personal: true, tools: [] }]);
});

test('a fixed value for an input the workflow no longer has shows with its value; unticking Fixed drops it so the context saves', async () => {
  const api = await openContexts([{ ...home, tools: [{ name: 'echo', workflowId: 'w-echo', fixed: { word: 'x', port: '9000' } }] }]);
  await click(row('home')!.querySelector('button')!);
  const echoRow = await waitFor(() => toolRows()[0]?.querySelector('.tool-input') && toolRows()[0], 'the tools');
  assert.match(echoRow.textContent ?? '', /port.*Fixed to "9000", but the workflow no longer has this input\./);
  assert.match(document.querySelector('.tool-problems')?.textContent ?? '', /fixes "port", which workflow "tool echo" does not declare/);

  await click(fixedBox(echoRow, 'port'));
  assert.deepEqual(inputsOf(echoRow), ['word: fixed x', 'loud: left to the caller']);
  assert.equal(document.querySelector('.tool-problems'), null, 'no warning is left');
  await click(button('Save changes')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/contexts/c1').length > 0, 'the update');
  assert.deepEqual(api.bodiesSentTo('PUT /api/contexts/c1')[0].tools, [{ name: 'echo', workflowId: 'w-echo', fixed: { word: 'x' } }]);
});

test('a repeated tool name and a workflow that is gone show as warnings', async () => {
  await openContexts([{ ...home, tools: [{ name: 'echo', workflowId: 'w-echo', fixed: {} }, { name: 'Echo ', workflowId: 'w-gone', fixed: {} }] }]);
  await click(row('home')!.querySelector('button')!);
  const warnings = await waitFor(() => document.querySelector('.tool-problems'), 'the warnings');
  const items = [...warnings.querySelectorAll('li')].map((li) => li.textContent ?? '');
  assert.equal(items.length, 2, JSON.stringify(items));
  assert.match(items[0], /"Echo" repeats the name "echo"/);
  assert.match(items[1], /w-gone, which does not exist/);
  assert.equal(field<HTMLSelectElement>('Workflow', toolRows()[1])!.selectedOptions[0].text, 'w-gone (not found)');
});
