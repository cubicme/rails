// Run with: node --import tsx --test web/src/flow/convert.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, Workflow } from '../../../shared/types';
import {
  connectionToEdge,
  flowToWorkflowInput,
  newStepNode,
  nextStepName,
  removeSteps,
  runStepStates,
  setEdgeOutcome,
  updateNodeData,
  workflowToFlow,
  workflowWarnings,
} from './convert';

const workflow: Workflow = {
  id: 'wf',
  name: 'Build',
  version: 2,
  initialStepId: 'a',
  steps: [
    { id: 'a', name: 'Implement', kind: 'agent', agent: 'claude', dispatch: 'do it', model: 'opus', effort: 'max', script: '', position: { x: 0, y: 0 } },
    { id: 'b', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'review', script: '', position: { x: 10.4, y: 200.6 } },
    { id: 'c', name: 'Test', kind: 'script', agent: 'claude', dispatch: '', script: 'npm test', position: { x: 0, y: 400 } },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b', outcome: '' },
    { id: 'e2', from: 'b', to: 'a', outcome: 'changes' },
    { id: 'e3', from: 'b', to: 'c', outcome: 'approved' },
    { id: 'e4', from: 'c', to: 'a', outcome: 'error' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

test('round-trips a workflow through React Flow', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.equal(nodes.length, 3);
  assert.equal(edges[0].label, undefined);
  assert.equal(edges[1].label, 'changes');
  assert.equal(edges[3].className, 'edge-error');
  const input = flowToWorkflowInput({ name: 'Build', initialStepId: 'a', nodes, edges });
  assert.deepEqual(input.edges, workflow.edges);
  assert.equal(input.initialStepId, 'a');
  assert.deepEqual(input.steps[1].position, { x: 10, y: 201 });
  assert.deepEqual(
    input.steps.map(({ position: _p, ...rest }) => rest),
    workflow.steps.map(({ position: _p, ...rest }) => rest),
  );
});

test('a step model and effort are edited as text, and blank means the agent default', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.equal(nodes[0].data.model, 'opus');
  assert.equal(nodes[0].data.effort, 'max');
  assert.equal(nodes[1].data.model, '');
  assert.equal(nodes[1].data.effort, '');

  const edited = updateNodeData(nodes, 'b', { model: '  gpt-5.5 ', effort: 'high' });
  const cleared = updateNodeData(edited, 'a', { model: ' ', effort: '' });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', nodes: cleared, edges }).steps;
  assert.ok(!('model' in a) && !('effort' in a));
  assert.equal(b.model, 'gpt-5.5');
  assert.equal(b.effort, 'high');

  const fresh = newStepNode('n', { x: 0, y: 0 }, []);
  assert.deepEqual([fresh.data.model, fresh.data.effort], ['', '']);
});

test('drops dangling edges and a missing initial step', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  const input = flowToWorkflowInput({ name: 'x', initialStepId: 'gone', nodes: nodes.slice(1), edges });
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
  assert.equal(connectionToEdge({ source: 'a', target: 'b', sourceHandle: null, targetHandle: null }, 'e')?.data?.outcome, '');
  const edge = setEdgeOutcome(workflowToFlow(workflow).edges[0], '*');
  assert.equal(edge.label, '*');
  assert.equal(edge.className, 'edge-fallback');
});

test('warnings follow the FSM edge rules', () => {
  const input = flowToWorkflowInput({ name: 'x', initialStepId: null, ...workflowToFlow(workflow) });
  input.edges.push({ id: 'e5', from: 'b', to: 'c', outcome: 'Approved' });
  input.edges.push({ id: 'e6', from: 'c', to: 'b', outcome: '' });
  const warnings = workflowWarnings(input);
  assert.ok(warnings.includes('No initial step is set.'));
  assert.ok(warnings.some((w) => w.includes('duplicate outcome "Approved"')));
  assert.ok(warnings.some((w) => w.startsWith('"Test" has several outgoing edges')));
  assert.equal(workflowWarnings(flowToWorkflowInput({ name: 'x', initialStepId: 'a', ...workflowToFlow(workflow) })).length, 0);
});

test('runStepStates marks visited, running and pending steps', () => {
  const record = { preferredAgent: 'claude', agent: 'claude', allocationReason: '', startedAt: '' } as const;
  const run: Pick<Run, 'history' | 'pendingStepId'> = {
    pendingStepId: null,
    history: [
      { ...record, index: 0, stepId: 'a', stepName: 'Implement', status: 'succeeded' },
      { ...record, index: 1, stepId: 'b', stepName: 'Review', status: 'succeeded' },
      { ...record, index: 2, stepId: 'a', stepName: 'Implement', status: 'running' },
    ],
  };
  const states = runStepStates(run);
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
