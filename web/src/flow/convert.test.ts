// Run with: node --import tsx --test web/src/flow/convert.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EdgeRule, Workflow } from '../../../shared/types';
import { CATALOG } from '../testing/fakeBroker';
import {
  changeModel,
  connectionToEdge,
  edgeToFlow,
  flowEdgeToEdge,
  flowToWorkflowInput,
  makeRule,
  newStepNode,
  nextStepName,
  nodeToStep,
  removeSteps,
  RULE_KINDS,
  ruleClass,
  ruleLabel,
  ruleOutcome,
  runStepStates,
  setEdgeRule,
  stepToNode,
  updateNodeData,
  withNeed,
  workflowToFlow,
} from './convert';

const workflow: Workflow = {
  id: 'wf',
  name: 'Build',
  version: 2,
  initialStepId: 'a',
  variables: [{ name: 'impl_effort', type: 'effort', default: 'high', description: 'How hard to think' }],
  steps: [
    { id: 'a', name: 'Implement', kind: 'agent', model: 'opus', effort: 'max', needs: ['interactive'], dispatch: 'do it', script: '', bindings: { effort: 'impl_effort' }, position: { x: 0, y: 0 } },
    { id: 'b', name: 'Review', kind: 'agent', model: 'gpt-6-astra', dispatch: 'review', script: '', position: { x: 10.4, y: 200.6 } },
    { id: 'c', name: 'Test', kind: 'script', model: '', dispatch: '', script: 'npm test', position: { x: 0, y: 400 } },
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

test('every new edge of a split is always; an agent source still gets an outcome edge for its second one', () => {
  const connect = (source: string, target: string) => ({ source, target, sourceHandle: null, targetHandle: null });
  const { edges } = workflowToFlow(workflow);
  assert.deepEqual(connectionToEdge(connect('a', 'c'), 'n1', edges, 'split')?.data?.rule, { kind: 'always' });
  assert.deepEqual(connectionToEdge(connect('a', 'c'), 'n2', edges, 'agent')?.data?.rule, { kind: 'outcome', label: '' });
});

test("a step's working directory round-trips trimmed, with its binding; an empty one is the run's directory and is not saved", () => {
  const steps: Workflow['steps'] = [
    { id: 'a', name: 'Review', kind: 'agent', model: 'opus', dispatch: 'Review.', script: '', cwd: '/work/wt-1', position: { x: 0, y: 0 } },
    { id: 'b', name: 'Test', kind: 'script', model: '', dispatch: '', script: 'npm test', bindings: { cwd: 'wt_2' }, position: { x: 0, y: 0 } },
  ];
  const { nodes } = workflowToFlow({ steps, edges: [] });
  assert.deepEqual(nodes.map((n) => n.data.cwd), ['/work/wt-1', '']);
  assert.deepEqual(nodes.map(nodeToStep), steps);
  const edited = updateNodeData(updateNodeData(nodes, 'a', { cwd: ' packages/app ' }), 'b', { cwd: ' ' });
  const [a, b] = edited.map(nodeToStep);
  assert.equal(a.cwd, 'packages/app');
  assert.ok(!('cwd' in b));
});

test('a gateway node is saved with a blank model, dispatch and script and no bindings, whatever it kept while edited', () => {
  const node = stepToNode({
    id: 'g', name: 'Split', kind: 'agent', model: 'opus', effort: 'max', needs: ['interactive'],
    dispatch: 'Do it.', script: 'echo', cwd: '/work/wt', bindings: { model: 'm', cwd: 'wt' }, position: { x: 1.4, y: 2.6 },
  });
  for (const kind of ['split', 'join'] as const) {
    assert.deepEqual(nodeToStep({ ...node, data: { ...node.data, kind } }), {
      id: 'g', name: 'Split', kind, model: '', dispatch: '', script: '', position: { x: 1, y: 3 },
    });
  }
});

test('a step names a model; a blank effort is the harness default and is not saved', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.deepEqual(nodes.map((n) => [n.data.model, n.data.effort]), [['opus', 'max'], ['gpt-6-astra', ''], ['', '']]);

  const edited = updateNodeData(nodes, 'b', { model: ' gpt-6-luna ', effort: 'low' });
  const cleared = updateNodeData(edited, 'a', { effort: '' });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes: cleared, edges }).steps;
  assert.equal(a.model, 'opus');
  assert.ok(!('effort' in a));
  assert.equal(b.model, 'gpt-6-luna', 'the model id is trimmed');
  assert.equal(b.effort, 'low');

  const fresh = newStepNode('n', { x: 0, y: 0 }, []);
  assert.deepEqual([fresh.data.model, fresh.data.effort], ['', ''], 'a new step waits for its model');
});

test('changing the model keeps the effort only when the new model has it', () => {
  const opus = workflowToFlow(workflow).nodes[0].data;
  assert.deepEqual(changeModel({ ...opus, effort: 'max' }, 'gpt-6-astra', CATALOG), { model: 'gpt-6-astra', effort: '' });
  assert.deepEqual(changeModel({ ...opus, effort: 'high' }, 'gpt-6-astra', CATALOG), { model: 'gpt-6-astra', effort: 'high' });
  assert.deepEqual(changeModel({ ...opus, effort: 'high' }, 'gpt-6-luna', CATALOG), { model: 'gpt-6-luna', effort: '' });
  assert.deepEqual(changeModel({ ...opus, effort: 'max' }, 'fable', CATALOG), { model: 'fable', effort: 'max' });
  assert.deepEqual(changeModel({ ...opus, effort: '' }, 'gpt-6-luna', CATALOG), { model: 'gpt-6-luna', effort: '' });
  assert.deepEqual(changeModel({ ...opus, effort: 'low' }, 'unknown', CATALOG), { model: 'unknown', effort: '' }, 'an unknown model has no efforts');
});

test('needs are a form value; a step without needs saves none', () => {
  const { nodes, edges } = workflowToFlow(workflow);
  assert.deepEqual(nodes.map((n) => n.data.needs), [['interactive'], [], []]);

  const flipped = updateNodeData(updateNodeData(nodes, 'a', { needs: [] }), 'b', { needs: ['skill:review'] });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes: flipped, edges }).steps;
  assert.ok(!('needs' in a));
  assert.deepEqual(b.needs, ['skill:review']);

  const fresh = newStepNode('n', { x: 0, y: 0 }, []);
  assert.deepEqual(fresh.data.needs, []);
});

test('ask for feedback is a form value, on unless the step was saved with ask: false; only false is saved', () => {
  const { nodes, edges } = workflowToFlow({ ...workflow, steps: workflow.steps.map((s, i) => (i === 1 ? { ...s, ask: false } : s)) });
  assert.deepEqual(nodes.map((n) => n.data.ask), [true, false, true]);
  const kept = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes, edges }).steps;
  assert.deepEqual(kept.map((s) => s.ask), [undefined, false, undefined]);
  assert.ok(!('ask' in kept[0]) && !('ask' in kept[2]));

  const flipped = updateNodeData(updateNodeData(nodes, 'a', { ask: false }), 'b', { ask: true });
  const [a, b] = flowToWorkflowInput({ name: 'x', initialStepId: 'a', variables: [], nodes: flipped, edges }).steps;
  assert.equal(a.ask, false);
  assert.ok(!('ask' in b), 'a step that may ask saves no flag');

  assert.equal(newStepNode('n', { x: 0, y: 0 }, []).data.ask, true, 'a new step may ask');
});

test('a need is added once at the end and removed without touching the others', () => {
  assert.deepEqual(withNeed([], 'interactive', true), ['interactive']);
  assert.deepEqual(withNeed(['skill:review'], 'interactive', true), ['skill:review', 'interactive']);
  const both = withNeed(['interactive', 'skill:review'], 'interactive', true);
  assert.deepEqual(both, ['interactive', 'skill:review'], 'an existing need stays where it is');
  assert.deepEqual(withNeed(both, 'interactive', false), ['skill:review']);
  assert.deepEqual(withNeed(['skill:review'], 'interactive', false), ['skill:review']);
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
    pending: [],
    history: [
      { stepId: 'a', status: 'succeeded' },
      { stepId: 'b', status: 'succeeded' },
      { stepId: 'a', status: 'running' },
    ],
  });
  assert.deepEqual(states.a, { visits: 2, running: true, pending: false, failed: false });
  assert.deepEqual(states.b, { visits: 1, running: false, pending: false, failed: false });
  assert.equal(states.c, undefined);
  assert.equal(runStepStates({ history: [], pending: [{ stepId: 'c' }] }).c.pending, true);
});

test('runStepStates marks every pending entry, so two parallel branches are both pending', () => {
  const states = runStepStates({ history: [{ stepId: 's', status: 'succeeded' }], pending: [{ stepId: 'a' }, { stepId: 'b' }] });
  assert.equal(states.a.pending, true);
  assert.equal(states.b.pending, true);
  assert.equal(states.s.pending, false);
});

test('runStepStates keeps a step running while an earlier visit runs, though a later one finished', () => {
  const ok = runStepStates({ pending: [], history: [{ stepId: 'a', status: 'running' }, { stepId: 'a', status: 'succeeded' }] });
  assert.deepEqual(ok.a, { visits: 2, running: true, pending: false, failed: false });
  const broke = runStepStates({ pending: [], history: [{ stepId: 'a', status: 'running' }, { stepId: 'a', status: 'failed' }] });
  assert.deepEqual(broke.a, { visits: 2, running: true, pending: false, failed: true });
});

test('runStepStates holds step ids named like Object properties as plain entries', () => {
  const states = runStepStates({ pending: [{ stepId: 'toString' }], history: [{ stepId: 'constructor', status: 'succeeded' }] });
  assert.deepEqual(states.constructor, { visits: 1, running: false, pending: false, failed: false });
  assert.equal(states.toString.pending, true);
  assert.equal(states.valueOf, undefined);
});

test('back edges route below the nodes', async () => {
  const { backEdgePath, isBackEdge } = await import('./edgePath');
  assert.equal(isBackEdge({ x: 100, y: 0 }, { x: 300, y: 0 }), false);
  assert.equal(isBackEdge({ x: 300, y: 0 }, { x: 100, y: 0 }), true);
  const [path, , labelY] = backEdgePath({ x: 500, y: 300 }, { x: 100, y: 0 });
  assert.ok(path.startsWith('M 500,300 C '));
  assert.ok(labelY > 300);
});
