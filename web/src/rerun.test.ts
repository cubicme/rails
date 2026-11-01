// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerun.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, RunStatus, Workflow } from '../../shared/types';
import { runVariables } from '../../shared/variables';
import { canRerun, rerunInput } from './rerun';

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

test('a re-run starts from the failed run, with the start variables the stored workflow still declares', () => {
  assert.deepEqual(rerunInput(failed, stored), {
    workflowId: 'w1',
    contextId: 'c1',
    request: 'Fix #12',
    variables: { ticket: 'T-1' },
  });
});

test('a start variable that is not text is dropped, the others are kept', () => {
  const odd = { ...failed, variables: { ticket: 'T-1', fresh: 7 as unknown as string } };
  const warn = console.warn;
  const warned: unknown[][] = [];
  console.warn = (...args: unknown[]) => warned.push(args);
  try {
    assert.deepEqual(rerunInput(odd, stored).variables, { ticket: 'T-1' });
  } finally {
    console.warn = warn;
  }
  assert.equal(warned.length, 1, 'the dropped value is logged');
});

test('a start variable named __proto__ keeps its value through the start request', () => {
  const definitions = [{ name: '__proto__', type: 'string' as const, default: 'default' }];
  const started = runVariables(definitions, JSON.parse('{"__proto__":"original"}'), []);
  assert.deepEqual(started.problems, []);
  const input = rerunInput({ ...failed, variables: started.vars }, { ...stored, variables: definitions });
  const sent = JSON.parse(JSON.stringify(input.variables));
  assert.equal(Object.hasOwn(sent, '__proto__'), true, 'the name is sent');
  assert.equal(runVariables(definitions, sent, []).vars.__proto__, 'original', 'the server keeps the value');
});

test('only a failed run can be re-run', () => {
  const statuses: RunStatus[] = ['running', 'waiting', 'paused', 'done', 'failed', 'cancelled'];
  assert.deepEqual(statuses.filter(canRerun), ['failed']);
});
