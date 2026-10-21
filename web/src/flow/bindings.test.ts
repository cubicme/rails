// Run with: node --import tsx --test web/src/flow/bindings.test.ts
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Agent, VariableDef } from '../../../shared/types';
import { validateWorkflow } from '../../../shared/validate';
import {
  bindableVariables,
  chooseFieldValue,
  effectiveAgent,
  extractVariable,
  extractedVariableName,
  fieldValue,
  isBinding,
  newVariable,
  renameBindings,
  renameVariable,
} from './bindings';
import { nodeToStep, stepToNode, type StepNode, type StepNodeData } from './convert';

const agents: Agent[] = [
  { id: 'claude', label: 'Claude Code', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'opus' }], drivers: ['batch', 'interactive'], defaultDriver: 'batch' },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium', 'high'], models: [{ id: 'gpt-5.5' }], drivers: ['batch'], defaultDriver: 'batch' },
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
  assert.deepEqual(patch, { agent: 'codex', model: '', effort: '', driver: '', bindings: {} });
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

describe('extracting a variable from a step field', () => {
  const declared: VariableDef[] = [{ name: 'planning_effort', type: 'effort', default: 'medium' }];

  test('is named <step>_<field>, from the step name lowered with other characters turned into _', () => {
    assert.equal(extractedVariableName('Planning', 'effort', []), 'planning_effort');
    assert.equal(extractedVariableName('Code review (final)', 'dispatch', []), 'code_review_final_dispatch');
    assert.equal(extractedVariableName('Step 1', 'agent', []), 'step_1_agent');
  });

  test('a name that does not start with a letter gets a step_ prefix, an empty one is just step', () => {
    assert.equal(extractedVariableName('2nd pass', 'model', []), 'step_2nd_pass_model');
    assert.equal(extractedVariableName('', 'script', []), 'step_script');
    assert.equal(extractedVariableName('  ', 'script', []), 'step_script');
  });

  test('a taken name gets a counter, ignoring case', () => {
    assert.equal(extractedVariableName('Planning', 'effort', declared), 'planning_effort_2');
    const two = [...declared, { name: 'PLANNING_EFFORT_2', type: 'effort', default: '' } as VariableDef];
    assert.equal(extractedVariableName('Planning', 'effort', two), 'planning_effort_3');
  });

  test("declares a variable of the field's type with the field's value and binds the field to it", () => {
    const nodes = [boundNode('a', {}, { name: 'Planning', effort: 'max' }), boundNode('b', {})];
    const graph = extractVariable({ variables: declared, nodes }, 'a', 'effort');
    assert.deepEqual(graph.variables, [...declared, { name: 'planning_effort_2', type: 'effort', default: 'max' }]);
    assert.deepEqual(graph.nodes[0].data.bindings, { effort: 'planning_effort_2' });
    assert.equal(graph.nodes[0].data.effort, 'max', 'the literal value stays for when the field is unbound');
    assert.equal(graph.nodes[1], nodes[1], 'other nodes stay the same object');
  });

  test('every bindable field extracts to its own type', () => {
    const nodes = [boundNode('a', { model: 'm' }, { name: 'A', agent: 'codex', model: '', dispatch: 'Do it.', script: 'echo' })];
    const types = (['agent', 'dispatch', 'script'] as const).map((field) => {
      const { variables } = extractVariable({ variables: [], nodes }, 'a', field);
      return [variables[0].name, variables[0].type, variables[0].default];
    });
    assert.deepEqual(types, [
      ['a_agent', 'agent', 'codex'],
      ['a_dispatch', 'string', 'Do it.'],
      ['a_script', 'string', 'echo'],
    ]);
  });

  test('a bound field or an unknown node changes nothing', () => {
    const nodes = [boundNode('a', { effort: 'planning_effort' })];
    const graph = { variables: declared, nodes };
    assert.equal(extractVariable(graph, 'a', 'effort'), graph);
    assert.equal(extractVariable(graph, 'missing', 'model'), graph);
  });
});

function boundNode(id: string, bindings: StepNodeData['bindings'], over: Partial<StepNodeData> = {}): StepNode {
  const node = stepToNode({ id, name: id, kind: 'agent', agent: 'claude', dispatch: 'do', script: '', position: { x: 0, y: 0 } });
  return { ...node, data: { ...node.data, ...over, bindings } };
}

describe('renaming a variable', () => {
  const declared: VariableDef[] = [
    { name: 'effort1', type: 'effort', default: 'medium' },
    { name: 'effort', type: 'effort', default: 'high' },
  ];
  const nodes = [boundNode('a', { effort: 'effort1' }), boundNode('b', { effort: 'effort' })];

  test('renames the variable and only the bindings to it', () => {
    const renamed = renameVariable({ variables: declared, nodes }, 0, 'effort2');
    assert.ok(!('problem' in renamed), JSON.stringify(renamed));
    assert.deepEqual(renamed.variables.map((v) => v.name), ['effort2', 'effort']);
    assert.deepEqual(renamed.nodes.map((n) => n.data.bindings.effort), ['effort2', 'effort']);
  });

  test("refuses another variable's name and changes nothing", () => {
    const renamed = renameVariable({ variables: declared, nodes }, 0, 'effort');
    assert.deepEqual(renamed, { problem: 'Another variable is already named "effort".' });
  });

  test('refuses an empty or invalid name, so clearing a name never unbinds its steps', () => {
    assert.deepEqual(renameVariable({ variables: declared, nodes }, 0, '  '), { problem: 'A variable needs a name.' });
    assert.match((renameVariable({ variables: declared, nodes }, 0, 'two words') as { problem: string }).problem, /letters, digits/);
    assert.deepEqual(renameVariable({ variables: declared, nodes }, 0, 'CWD'), { problem: '"cwd" is reserved for the run directory.' });
  });

  test('trims the name, and keeping it changes nothing', () => {
    const graph = { variables: declared, nodes };
    assert.equal(renameVariable(graph, 1, ' effort '), graph);
    const renamed = renameVariable(graph, 1, ' level ');
    assert.ok(!('problem' in renamed));
    assert.deepEqual(renamed.nodes.map((n) => n.data.bindings.effort), ['effort1', 'level']);
  });
});

describe('the effective agent of a step', () => {
  const split: Agent[] = [
    { id: 'claude', label: 'Claude Code', efforts: ['xhigh', 'max'], models: [{ id: 'opus' }], drivers: ['batch', 'interactive'], defaultDriver: 'batch' },
    { id: 'codex', label: 'Codex', efforts: ['low', 'medium'], models: [{ id: 'gpt-5.5' }], drivers: ['batch'], defaultDriver: 'batch' },
  ];
  const worker: VariableDef[] = [{ name: 'worker', type: 'agent', default: 'codex' }];

  test('is the default of the agent variable it binds, else its literal agent', () => {
    assert.equal(effectiveAgent(data(), worker), 'claude');
    assert.equal(effectiveAgent(data({ bindings: { agent: 'worker' } }), worker), 'codex');
    assert.equal(effectiveAgent(data({ bindings: { agent: 'missing' } }), worker), 'claude');
  });

  test("a model and effort of the bound agent's default save cleanly", () => {
    const node = boundNode('a', { agent: 'worker' }, { model: 'gpt-5.5', effort: 'medium' });
    const workflow = { name: 'W', initialStepId: 'a', variables: worker, steps: [nodeToStep(node)], edges: [] };
    assert.deepEqual(validateWorkflow(workflow, split), []);
  });
});
