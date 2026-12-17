// The run page's terminal panel: what the server last saw of the run's terminal, rename and reconnect through the API, and closes that
// wait. The page decides nothing: it shows the server's view and sends the owner's input.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/TerminalPanel.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { TerminalView } from '../../../shared/api';
import type { Run } from '../../../shared/types';
import { button, click, mountApp, type, waitFor, type MountedApp } from '../testing/app';
import { failure, serveFakeApi } from '../testing/fakeApi';

const at = '2026-12-17T10:00:00.000Z';
const run: Run = {
  id: 'r1', workflowId: 'w1', contextId: 'c1', request: 'Ship it', variables: {}, current: { vars: {}, artifacts: [] }, status: 'running',
  pending: [], joins: {}, pauseRequested: false, history: [], requests: [], createdAt: at, updatedAt: at,
  workflow: { id: 'w1', name: 'build', version: 1, initialStepId: 's1', variables: [], steps: [], edges: [], createdAt: at, updatedAt: at },
  context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
};
const lost: TerminalView = {
  runId: 'r1', state: 'disconnected', since: at, checkedAt: at, nextCheckAt: at, actions: ['reconnect'],
  reason: 'The terminal cannot be reached, so attach and rename wait. The steps go on: the socket of the terminal server is missing',
  name: { text: 'Fix login', revision: 1, applied: false },
  closes: [{ index: 0, stepName: 'Implement', attemptId: 'a1', state: 'waiting', since: at, nextTryAt: at, reason: 'The agent finished its turn and waits to be closed', actions: ['repair', 'cancel'] }],
};
const back: TerminalView = { ...lost, state: 'connected', reason: undefined, actions: ['attach'], attachCommand: 'tmux -N -S /s if-shell -F x "attach-session -t \'\\$0\'"', name: { text: 'Fix login', revision: 1, applied: true }, closes: [] };

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

const panel = () => document.querySelector('.terminal-panel');

test('a lost terminal shows why, offers reconnect and no attach command, and lists the close that waits with what is safe', async () => {
  let view = lost;
  const api = serveFakeApi({
    'GET /api/runs/r1': () => run,
    'GET /api/requests': () => [],
    'GET /api/runs/r1/terminal': () => view,
    'POST /api/runs/r1/terminal/reconnect': () => (view = back),
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => panel(), 'the terminal panel');
  const text = panel()!.textContent!;
  assert.match(text, /Disconnected/);
  assert.match(text, /The steps go on/);
  assert.match(text, /Fix login \(not shown in the terminal yet\)/);
  assert.match(text, /Only while connected\./);
  assert.match(text, /Step #0 Implement finished its turn and still runs\./);
  assert.match(text, /Reconnect the terminal; Rails then closes the agent by itself\./);
  assert.match(text, /Cancel the run\. What the agent did in this turn may be lost\./);
  await click(button('Reconnect', panel()!)!);
  await waitFor(() => panel()!.querySelector('.copy-text code'), 'the attach command');
  assert.equal(panel()!.querySelector('.copy-text code')!.textContent, back.attachCommand);
  assert.equal(button('Reconnect', panel()!), undefined);
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/terminal/reconnect'), [undefined]);
});

test('rename sends the name as typed and shows the server\'s answer; a refusal is shown and changes nothing else', async () => {
  let view: TerminalView = { ...back, name: undefined };
  const api = serveFakeApi({
    'GET /api/runs/r1': () => run,
    'GET /api/requests': () => [],
    'GET /api/runs/r1/terminal': () => view,
    'POST /api/runs/r1/rename': (body) => {
      const { name } = body as { name: string };
      if (name.length > 80) return failure(400, 'name must be at most 80 characters');
      return (view = { ...view, name: { text: name.trim(), revision: 2, applied: false } });
    },
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => panel(), 'the terminal panel');
  const input = panel()!.querySelector<HTMLInputElement>('input[aria-label="New name"]')!;
  await type(input, ' Ship #2 ');
  await click(button('Rename', panel()!)!);
  await waitFor(() => panel()!.textContent?.includes('Ship #2 (not shown in the terminal yet)'), 'the new name');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/rename'), [{ name: ' Ship #2 ' }]);
  input.removeAttribute('maxlength');
  await type(input, 'x'.repeat(81));
  await click(button('Rename', panel()!)!);
  await waitFor(() => panel()!.querySelector('[role="alert"]'), 'the refusal');
  assert.match(panel()!.querySelector('[role="alert"]')!.textContent!, /at most 80 characters/);
  assert.match(panel()!.textContent!, /Ship #2/);
});

test('the finished run page keeps polling for retained sessions and removes attach after socket loss', async () => {
  let view: TerminalView = { runId: 'r1', state: 'none', actions: [], closes: [] };
  serveFakeApi({
    'GET /api/runs/r1': () => ({ ...run, status: 'done' }),
    'GET /api/requests': () => [],
    'GET /api/runs/r1/terminal': () => view,
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => panel()?.textContent?.includes('No terminal yet'), 'first lookup');
  view = { ...back, name: undefined };
  const code = await waitFor(() => panel()?.querySelector('code'), 'guarded attach', 6000);
  assert.equal(code.textContent, back.attachCommand);
  view = { ...lost, name: undefined, closes: [] };
  await waitFor(() => button('Reconnect', panel()!), 'reconnect', 6000);
  assert.equal(panel()!.querySelector('code'), null);
});
