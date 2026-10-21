// Run with: node --import tsx --test web/src/flow/convert.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent, EdgeRule, Workflow } from '../../../shared/types';
import {
  changeAgent,
  connectionToEdge,
  edgeToFlow,
  flowEdgeToEdge,
  flowToWorkflowInput,
  makeRule,
  newStepNode,
  nextStepName,
  removeSteps,
  RULE_KINDS,
  ruleClass,
  ruleLabel,
  ruleOutcome,
  runStepStates,
  setEdgeRule,
  updateNodeData,
  workflowToFlow,
} from './convert';

const workflow: Workflow = {
  id: 'wf',
  name: 'Build',
  version: 2,
  initialStepId: 'a',
  variables: [{ name: 'impl_effort', type: 'effort', default: 'high', description: 'How hard to think' }],
  steps: [
    { id: 'a', name: 'Implement', kind: 'agent', agent: 'claude', dispatch: 'do it', model: 'opus', effort: 'max', driver: 'interactive', script: '', bindings: { effort: 'impl_effort' }, position: { x: 0, y: 0 } },
    { id: 'b', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'review', script: '', position: { x: 10.4, y: 200.6 } },
    { id: 'c', name: 'Test', kind: 'script', agent: 'claude', dispatch: '', script: 'npm test', position: { x: 0, y: 400 } },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b', rule: { kind: 'always' } },
    { id: 'e2', from: 'b', to: 'a', rule: { kind: 'outcome', label: 'changes' } },
    { id: 'e3', from: 'b', to: 'c', rule: { kind: 'outcome', label: 'approved' } },
    { id: 'e4', from: 'c', to: 'a', rule: { kind: 'error' } },
    { id: 'e5', from: 'b', to: 'a', rule: { kind: 'fallback' } },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const agents: Agent[] = [
  { id: 'claude', label: 'Claude Code', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ id: 'sonnet' }, { id: 'opus', label: 'Opus' }], drivers: ['batch', 'interactive'], defaultDriver: 'batch' },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium', 'high', 'xhigh'], models: [{ id: 'gpt-6.1-sol' }], drivers: ['batch'], defaultDriver: 'batch' },
];

test('round-trips a workflow through React Flow', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.equal(nodes.length, 3);
  assert.deepEqual(edges.map((e) => e.data?.rule), workflow.edges.map((e) => e.rule));
  const input = flowToWorkflowInput({ name: 'Build', initialStepId: 'a', variables: workflow.variables, nodes, edges });
  assert.deepEqual(input.edges, workflow.edges);
  assert.deepEqual(input.variables, workflow.variables);
  assert.equal(input.initialStepId, 'a');
  assert.deepEqual(input.steps[1].position, { x: 10, y: 201 });
  assert.deepEqual(
    input.steps.map(({ position: _p, ...rest }) => rest),
    workflow.steps.map(({ position: _p, ...rest }) => rest),
  );
});

test('a step saves bindings only when it binds a field to a non-blank variable', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  const unbound = updateNodeData(nodes, 'a', { bindings: { effort: '', model: ' ' } });
  const input = flowToWorkflowInput({ name: 'Build', initialStepId: 'a', variables: [], nodes: unbound, edges });
  assert.equal('bindings' in input.steps[0], false);
  assert.equal('bindings' in input.steps[1], false);
});

test('edges draw the outcome label, or the rule kind for always, fallback and error', () => {
  const { edges } = workflowToFlow(workflow);
  assert.deepEqual(
    edges.map((e) => e.label),
    ['always', 'changes', 'approved', 'error', 'fallback'],
  );
  assert.deepEqual(
    edges.map((e) => e.className),
    ['edge-always', 'edge-outcome', 'edge-outcome', 'edge-error', 'edge-fallback'],
  );
  assert.equal(ruleLabel({ kind: 'outcome', label: '  needs work ' }), 'needs work');
  assert.equal(ruleLabel({ kind: 'outcome', label: ' ' }), '(no label)');
  assert.equal(ruleClass({ kind: 'fallback' }), 'edge-fallback');
});

test('the edge panel kind and label map to a rule and back', () => {
  assert.deepEqual(RULE_KINDS, ['always', 'outcome', 'fallback', 'error']);
  for (const kind of RULE_KINDS) {
    const rule = makeRule(kind, 'approved');
    assert.equal(rule.kind, kind);
    // Only an outcome rule carries the label; the other kinds drop it.
    assert.equal(ruleOutcome(rule), kind === 'outcome' ? 'approved' : '');
    assert.equal(ruleLabel(rule), kind === 'outcome' ? 'approved' : kind);
    assert.equal('label' in rule, kind === 'outcome');
  }
  assert.deepEqual(makeRule('outcome'), { kind: 'outcome', label: '' });
});

test('setEdgeRule relabels the edge and saving trims the outcome label', () => {
  const [edge] = workflowToFlow(workflow).edges;
  const outcome = setEdgeRule(edge, makeRule('outcome', ' Approved '));
  assert.equal(outcome.label, 'Approved');
  assert.equal(outcome.className, 'edge-outcome');
  assert.deepEqual(outcome.data?.rule, { kind: 'outcome', label: ' Approved ' });
  assert.deepEqual(flowEdgeToEdge(outcome).rule, { kind: 'outcome', label: 'Approved' });

  const fallback = setEdgeRule(outcome, makeRule('fallback'));
  assert.equal(fallback.label, 'fallback');
  assert.deepEqual(flowEdgeToEdge(fallback).rule, { kind: 'fallback' });

  // A rule object with a stray label is saved in its canonical shape.
  const stray = edgeToFlow({ id: 'x', from: 'a', to: 'b', rule: { kind: 'error', label: 'oops' } as unknown as EdgeRule });
  assert.deepEqual(flowEdgeToEdge(stray).rule, { kind: 'error' });
});

test('a new connection is always for the first edge of a step, then an outcome waiting for its label', () => {
  const connect = (source: string, target: string) => ({ source, target, sourceHandle: null, targetHandle: null });
  const { edges } = workflowToFlow(workflow);
  assert.deepEqual(connectionToEdge(connect('a', 'c'), 'n1')?.data?.rule, { kind: 'always' });
  assert.deepEqual(connectionToEdge(connect('a', 'c'), 'n2', edges)?.data?.rule, { kind: 'outcome', label: '' });
  // An error edge does not count: c only has one, so its next edge is always.
  assert.deepEqual(connectionToEdge(connect('c', 'b'), 'n3', edges)?.data?.rule, { kind: 'always' });
  assert.equal(connectionToEdge({ ...connect('a', 'b'), target: '' }, 'n4'), null);
});

test('model and effort are form values, and blank means the agent default', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.equal(nodes[0].data.model, 'opus');
  assert.equal(nodes[0].data.effort, 'max');
  assert.equal(nodes[1].data.model, '');
  assert.equal(nodes[1].data.effort, '');

  const edited = updateNodeData(nodes, 'b', { model: 'gpt-6.1-sol', effort: 'high' });
  const cleared = updateNodeData(edited, 'a', { model: '', effort: '' });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes: cleared, edges }).steps;
  assert.ok(!('model' in a) && !('effort' in a));
  assert.equal(b.model, 'gpt-6.1-sol');
  assert.equal(b.effort, 'high');

  const fresh = newStepNode('n', { x: 0, y: 0 }, []);
  assert.deepEqual([fresh.data.model, fresh.data.effort], ['', '']);
});

test('a driver is a form value too, and blank means the agent default', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.deepEqual(nodes.map((n) => n.data.driver), ['interactive', '', '']);
  const edited = updateNodeData(nodes, 'b', { driver: 'batch' });
  const cleared = updateNodeData(edited, 'a', { driver: '' });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes: cleared, edges }).steps;
  assert.ok(!('driver' in a));
  assert.equal(b.driver, 'batch');
  assert.equal(newStepNode('n', { x: 0, y: 0 }, []).data.driver, '');
});

test('changing the agent keeps only the model, effort and driver the new agent lists', () => {
  const { nodes } = workflowToFlow(workflow);
  const opusMax = nodes[0].data;
  assert.deepEqual(changeAgent(opusMax, 'codex', agents), { agent: 'codex', model: '', effort: '', driver: '' });
  assert.deepEqual(changeAgent({ ...opusMax, effort: 'high', driver: 'batch' }, 'codex', agents), { agent: 'codex', model: '', effort: 'high', driver: 'batch' });
  assert.deepEqual(changeAgent(opusMax, 'claude', agents), { agent: 'claude', model: 'opus', effort: 'max', driver: 'interactive' });
  assert.deepEqual(changeAgent(opusMax, 'claude', []), { agent: 'claude', model: '', effort: '', driver: '' });
});

test('drops dangling edges and a missing initial step', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  const input = flowToWorkflowInput({ name: 'x', initialStepId: 'gone', variables: [], nodes: nodes.slice(1), edges });
  assert.equal(input.initialStepId, null);
  assert.deepEqual(input.edges.map((e) => e.id), ['e3']);
});

test('removeSteps removes connected edges', () => {
  const graph = removeSteps(workflowToFlow(workflow), ['b']);
  assert.deepEqual(graph.nodes.map((n) => n.id), ['a', 'c']);
  assert.deepEqual(graph.edges.map((e) => e.id), ['e4']);
});

test('editing helpers', () => {
  assert.equal(nextStepName(['Step 1', 'Step 3']), 'Step 4');
  assert.equal(nextStepName(['Step 3', 'Other']), 'Step 4');
  assert.equal(nextStepName([]), 'Step 1');
  const node = newStepNode('n', { x: 1, y: 2 }, []);
  assert.equal(node.data.kind, 'agent');
});

test('runStepStates marks visited, running and pending steps', () => {
  const states = runStepStates({
    pendingStepId: null,
    history: [
      { stepId: 'a', status: 'succeeded' },
      { stepId: 'b', status: 'succeeded' },
      { stepId: 'a', status: 'running' },
    ],
  });
  assert.deepEqual(states.a, { visits: 2, running: true, pending: false, failed: false });
  assert.deepEqual(states.b, { visits: 1, running: false, pending: false, failed: false });
  assert.equal(states.c, undefined);
  assert.equal(runStepStates({ history: [], pendingStepId: 'c' }).c.pending, true);
});

test('back edges route below the nodes', async () => {
  const { backEdgePath, isBackEdge } = await import('./edgePath');
  assert.equal(isBackEdge({ x: 100, y: 0 }, { x: 300, y: 0 }), false);
  assert.equal(isBackEdge({ x: 300, y: 0 }, { x: 100, y: 0 }), true);
  const [path, , labelY] = backEdgePath({ x: 500, y: 300 }, { x: 100, y: 0 });
  assert.ok(path.startsWith('M 500,300 C '));
  assert.ok(labelY > 300);
});
