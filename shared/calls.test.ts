import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callableTools, findTool, lineage, MAX_CALL_DEPTH, nestingProblem, openCalls, toolView, workingCalls } from './calls';
import type { Call, Context, Tool } from './types';

const T0 = '2026-12-07T00:00:00.000Z';
const echo: Tool = { name: 'Echo', workflowId: 'wf-echo', fixed: { mode: 'b' } };
const hold: Tool = { name: 'hold', workflowId: 'wf-hold', fixed: {} };
const context: Context = { id: 'c', name: 'c', cwd: '/tmp', text: '', tools: [echo, hold], createdAt: T0, updatedAt: T0 };

test('a tool is found by name, trimmed and ignoring case; a blank name finds nothing', () => {
  assert.equal(findTool(context.tools, '  echo '), echo);
  assert.equal(findTool(context.tools, 'HOLD'), hold);
  assert.equal(findTool(context.tools, 'nope'), undefined);
  assert.equal(findTool(context.tools, ' '), undefined);
  assert.equal(findTool(undefined, 'echo'), undefined);
});

test('lineage runs from the top run down to this one', () => {
  assert.deepEqual(lineage({ workflowId: 'wf-top' }), ['wf-top']);
  assert.deepEqual(lineage({ workflowId: 'wf-c', parent: { runId: 'r', callId: 'k', tool: 't', chain: ['wf-top', 'wf-b'] } }), ['wf-top', 'wf-b', 'wf-c']);
});

test('callable tools: none at the deepest level, never a workflow already in the chain', () => {
  assert.deepEqual(callableTools({ workflowId: 'wf-top', context }), [echo, hold]);
  assert.deepEqual(callableTools({ workflowId: 'wf-hold', context }), [echo]);
  const parent = { runId: 'r', callId: 'k', tool: 't', chain: ['wf-top'] };
  assert.deepEqual(callableTools({ workflowId: 'wf-echo', parent, context }), [hold]);
  const deep = { runId: 'r', callId: 'k', tool: 't', chain: ['wf-top', 'wf-x'] };
  assert.equal(deep.chain.length + 1, MAX_CALL_DEPTH);
  assert.deepEqual(callableTools({ workflowId: 'wf-y', parent: deep, context }), []);
  assert.deepEqual(callableTools({ workflowId: 'wf-top', context: { ...context, tools: undefined } }), []);
});

test('one nesting rule: a tool is callable exactly when it has no nesting problem, at the depth limit and on a cycle', () => {
  const deep = { workflowId: 'wf-y', parent: { runId: 'r', callId: 'k', tool: 't', chain: ['wf-top', 'wf-x'] }, context };
  assert.equal(nestingProblem(deep, hold), `calls nest at most ${MAX_CALL_DEPTH} levels, and this run is level ${MAX_CALL_DEPTH}`);
  assert.deepEqual(callableTools(deep), []);
  const looping = { workflowId: 'wf-hold', context };
  assert.equal(nestingProblem(looping, hold), 'tool "hold" would call itself through the chain');
  assert.equal(nestingProblem(looping, echo), undefined);
  assert.deepEqual(callableTools(looping), [echo]);
});

test('a tool view leaves out the fixed inputs and carries the description and outputs', () => {
  const view = toolView(echo, {
    description: ' Echoes. ',
    variables: [
      { name: 'word', type: 'string', default: '', description: 'what to echo' },
      { name: 'mode', type: 'enum', default: 'a', options: ['a', 'b'] },
    ],
    outputs: [{ name: 'reply' }],
  });
  assert.deepEqual(view, { name: 'Echo', description: 'Echoes.', inputs: [{ name: 'word', type: 'string', default: '', description: 'what to echo' }], outputs: [{ name: 'reply' }] });
  assert.deepEqual(toolView(hold, { variables: [] }), { name: 'hold', description: '', inputs: [], outputs: [] });
});

test('open calls are the ready ones; working calls the working ones', () => {
  const call = (id: string, status: Call['status']): Call => ({ id, tool: 'echo', input: {}, stepIndex: 0, stepName: 's', status, answers: [], createdAt: T0 });
  const calls = [call('a', 'working'), call('b', 'ready'), call('c', 'done'), call('d', 'ready'), call('e', 'released')];
  assert.deepEqual(openCalls({ calls }).map((c) => c.id), ['b', 'd']);
  assert.deepEqual(workingCalls({ calls }).map((c) => c.id), ['a']);
  assert.deepEqual(openCalls({}), []);
});
