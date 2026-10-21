// Run with: node --import tsx --test web/src/flow/bindings.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent, VariableDef } from '../../../shared/types';
import { bindableVariables, chooseFieldValue, fieldValue, isBinding, newVariable, renameBindings } from './bindings';
import { stepToNode, type StepNodeData } from './convert';

const agents: Agent[] = [
  { id: 'claude', label: 'Claude Code', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'opus' }] },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium', 'high'], models: [{ id: 'gpt-5.5' }] },
];

const variables: VariableDef[] = [
  { name: 'planning_effort', type: 'effort', default: 'medium' },
  { name: 'task', type: 'string', default: '' },
  { name: 'worker', type: 'agent', default: 'claude' },
];

function data(over: Partial<StepNodeData> = {}): StepNodeData {
  const node = stepToNode({ id: 'a', name: 'Plan', kind: 'agent', agent: 'claude', dispatch: 'do', script: '', position: { x: 0, y: 0 } });
  return { ...node.data, model: 'opus', effort: 'max', ...over };
}

test('a field can bind only the variables of the type it takes', () => {
  assert.deepEqual(bindableVariables('effort', variables).map((v) => v.name), ['planning_effort']);
  assert.deepEqual(bindableVariables('dispatch', variables).map((v) => v.name), ['task']);
  assert.deepEqual(bindableVariables('script', variables).map((v) => v.name), ['task']);
  assert.deepEqual(bindableVariables('model', variables), []);
});

test('a select shows a bound field as its variable and a literal one as its value', () => {
  assert.equal(fieldValue(data(), 'effort'), 'max');
  const bound = fieldValue(data({ bindings: { effort: 'planning_effort' } }), 'effort');
  assert.equal(bound, 'var:planning_effort');
  assert.equal(isBinding(bound), true);
  assert.equal(isBinding('max'), false);
});

test('choosing a variable binds the field and keeps the literal value', () => {
  const patch = chooseFieldValue(data(), 'effort', 'var:planning_effort', agents);
  assert.deepEqual(patch, { bindings: { effort: 'planning_effort' } });
});

test('choosing a value unbinds the field and sets it', () => {
  const bound = data({ bindings: { effort: 'planning_effort', dispatch: 'task' } });
  assert.deepEqual(chooseFieldValue(bound, 'effort', 'high', agents), { effort: 'high', bindings: { dispatch: 'task' } });
  assert.deepEqual(chooseFieldValue(bound, 'dispatch', 'Do it.', agents), { dispatch: 'Do it.', bindings: { effort: 'planning_effort' } });
});

test('choosing an agent value goes through changeAgent', () => {
  const patch = chooseFieldValue(data({ bindings: { agent: 'worker' } }), 'agent', 'codex', agents);
  assert.deepEqual(patch, { agent: 'codex', model: '', effort: '', bindings: {} });
});

test('renaming a variable renames every binding to it', () => {
  const nodes = [
    { ...stepToNode({ id: 'a', name: 'A', kind: 'agent', agent: 'claude', dispatch: '', script: '', position: { x: 0, y: 0 } }) },
  ];
  nodes[0].data.bindings = { effort: 'planning_effort', dispatch: 'task' };
  const renamed = renameBindings(nodes, 'planning_effort', 'effort_level');
  assert.deepEqual(renamed[0].data.bindings, { effort: 'effort_level', dispatch: 'task' });
  assert.equal(renameBindings(renamed, 'nothing', 'x')[0], renamed[0], 'untouched nodes stay the same object');
});

test('a new variable gets the first free varN name and a string type', () => {
  assert.deepEqual(newVariable([]), { name: 'var1', type: 'string', default: '' });
  assert.deepEqual(newVariable([{ name: 'var1', type: 'string', default: '' }]).name, 'var2');
});
