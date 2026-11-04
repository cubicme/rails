// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerun.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, RunStatus, Workflow } from '../../shared/types';
import { runVariables } from '../../shared/variables';
import { CATALOG } from './testing/fakeBroker';
import { canRerun, rerunOf, rerunPath, rerunPrefill, startValues } from './rerun';

const at = '2026-10-22T00:00:00.000Z';
const stored: Workflow = {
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
  workflow: { ...stored, version: 1, variables: [{ name: 'ticket', type: 'string', default: '' }, { name: 'old', type: 'string', default: '' }] },
  contextId: 'c1',
  context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
  request: 'Fix #12',
  variables: { ticket: 'T-1', old: 'x' },
  current: { vars: { ticket: 'T-2', cwd: '/work/rails/wt' }, artifacts: [] },
  status: 'failed',
  error: 'step failed',
  pendingStepId: null,
  pauseRequested: false,
  history: [],
  requests: [],
  pendingAnswer: null,
  createdAt: at,
  updatedAt: at,
};

test('a re-run fills the form from the run, with the start variables the stored workflow still declares', () => {
  assert.deepEqual(rerunPrefill(failed, [stored]), {
    workflowId: 'w1',
    contextId: 'c1',
    request: 'Fix #12',
    variables: { ticket: 'T-1' },
    missingWorkflow: false,
  });
});

test('a re-run of a run still going takes its start values, not the values its steps changed', () => {
  const running: Run = { ...failed, status: 'running', error: undefined, current: { vars: { ticket: 'T-9', fresh: 'step', cwd: '/work/rails/wt' }, artifacts: ['plan.md'] } };
  assert.deepEqual(rerunPrefill(running, [stored]), rerunPrefill(failed, [stored]));
  assert.deepEqual(startValues(stored, rerunPrefill(running, [stored])), { ticket: 'T-1', fresh: 'new' });
});

test('a re-run whose workflow is gone keeps the context and request, and fills no variables', () => {
  assert.deepEqual(rerunPrefill(failed, []), {
    workflowId: 'w1',
    contextId: 'c1',
    request: 'Fix #12',
    variables: {},
    missingWorkflow: true,
  });
});

test('a start variable that is not text is dropped, the others are kept', () => {
  const odd = { ...failed, variables: { ticket: 'T-1', fresh: 7 as unknown as string } };
  const warn = console.warn;
  const warned: unknown[][] = [];
  console.warn = (...args: unknown[]) => warned.push(args);
  try {
    assert.deepEqual(rerunPrefill(odd, [stored]).variables, { ticket: 'T-1' });
  } finally {
    console.warn = warn;
  }
  assert.equal(warned.length, 1, 'the dropped value is logged');
});

test('a start variable named __proto__ keeps its value through the form and the start request', () => {
  const definitions = [{ name: '__proto__', type: 'string' as const, default: 'default' }];
  const started = runVariables(definitions, JSON.parse('{"__proto__":"original"}'), CATALOG);
  assert.deepEqual(started.problems, []);
  const workflow = { ...stored, variables: definitions };
  const prefill = rerunPrefill({ ...failed, variables: started.vars }, [workflow]);
  const sent = JSON.parse(JSON.stringify(startValues(workflow, prefill)));
  assert.equal(Object.hasOwn(sent, '__proto__'), true, 'the name is sent');
  assert.equal(runVariables(definitions, sent, CATALOG).vars.__proto__, 'original', 'the server keeps the value');
});

test('the prefilled workflow takes the run values over its defaults; a new variable takes its default', () => {
  const prefill = rerunPrefill(failed, [stored]);
  assert.deepEqual(startValues(stored, prefill), { ticket: 'T-1', fresh: 'new' });
});

test('another workflow, or no prefill, takes only its defaults', () => {
  const copy = { ...stored, id: 'w2', name: 'build (copy)' };
  assert.deepEqual(startValues(copy, rerunPrefill(failed, [stored, copy])), { ticket: '', fresh: 'new' });
  assert.deepEqual(startValues(stored, undefined), { ticket: '', fresh: 'new' });
  assert.deepEqual(startValues(undefined, undefined), {});
});

test('the Runs tab is the handoff: the path carries the run, and the search gives it back', () => {
  const path = rerunPath('r 1');
  assert.equal(path, '/runs?rerun=r%201');
  assert.equal(rerunOf(new URLSearchParams(path.split('?')[1])), 'r 1');
  assert.equal(rerunOf(new URLSearchParams('context=c1')), undefined);
});

test('the run page header offers Re-run on a failed run only; the Runs rows offer it on every run', () => {
  const statuses: RunStatus[] = ['running', 'waiting', 'paused', 'done', 'failed', 'cancelled'];
  assert.deepEqual(statuses.filter(canRerun), ['failed']);
});
