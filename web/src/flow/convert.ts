// Pure conversions between the Workflow contract and React Flow nodes/edges.
// No React or runtime @xyflow imports here, so the module is unit-testable under plain Node.
import type { Connection, Edge as FlowEdge, Node as FlowNode, XYPosition } from '@xyflow/react';
import type { WorkflowInput } from '../../../shared/api';
import type { AgentId, Edge, Effort, Run, Step, StepKind, Workflow } from '../../../shared/types';

export const STEP_NODE_TYPE = 'step';

/**
 * Everything of a Step except id and position, which live on the React Flow node.
 * Model and effort are form values: '' means the agent's default.
 */
export type StepNodeData = {
  name: string;
  kind: StepKind;
  agent: AgentId;
  dispatch: string;
  model: string;
  effort: Effort | '';
  script: string;
};
export type StepNode = FlowNode<StepNodeData, typeof STEP_NODE_TYPE>;

export type OutcomeEdgeData = { outcome: string };
export type OutcomeEdge = FlowEdge<OutcomeEdgeData>;

export interface FlowGraph {
  nodes: StepNode[];
  edges: OutcomeEdge[];
}

// ---------------------------------------------------------------------------
// Workflow -> React Flow
// ---------------------------------------------------------------------------

export function stepToNode(step: Step): StepNode {
  return {
    id: step.id,
    type: STEP_NODE_TYPE,
    position: { x: step.position?.x ?? 0, y: step.position?.y ?? 0 },
    data: {
      name: step.name,
      kind: step.kind,
      agent: step.agent,
      dispatch: step.dispatch,
      model: step.model ?? '',
      effort: step.effort ?? '',
      script: step.script,
    },
  };
}

/** Text drawn on the edge. The empty "always" label draws nothing. */
export function outcomeLabel(outcome: string): string | undefined {
  return outcome === '' ? undefined : outcome;
}

/** CSS class distinguishing the reserved labels '*' and 'error'. */
export function outcomeClass(outcome: string): string | undefined {
  if (outcome === '*') return 'edge-fallback';
  if (outcome === 'error') return 'edge-error';
  return undefined;
}

export function edgeToFlow(edge: Edge): OutcomeEdge {
  return {
    id: edge.id,
    source: edge.from,
    target: edge.to,
    label: outcomeLabel(edge.outcome),
    className: outcomeClass(edge.outcome),
    data: { outcome: edge.outcome },
  };
}

export function workflowToFlow(workflow: Pick<Workflow, 'steps' | 'edges'>): FlowGraph {
  return {
    nodes: workflow.steps.map(stepToNode),
    edges: workflow.edges.map(edgeToFlow),
  };
}

// ---------------------------------------------------------------------------
// React Flow -> Workflow
// ---------------------------------------------------------------------------

export function nodeToStep(node: StepNode): Step {
  const model = node.data.model.trim();
  const { effort } = node.data;
  return {
    id: node.id,
    name: node.data.name,
    kind: node.data.kind,
    agent: node.data.agent,
    dispatch: node.data.dispatch,
    ...(model && { model }),
    ...(effort && { effort }),
    script: node.data.script,
    position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
  };
}

export function flowEdgeToEdge(edge: OutcomeEdge): Edge {
  return {
    id: edge.id,
    from: edge.source,
    to: edge.target,
    outcome: edge.data?.outcome ?? '',
  };
}

/**
 * Builds the PUT/POST body. Edges whose endpoints no longer exist are dropped and an
 * initialStepId pointing at a removed step becomes null.
 */
export function flowToWorkflowInput(args: {
  name: string;
  initialStepId: string | null;
  nodes: StepNode[];
  edges: OutcomeEdge[];
}): WorkflowInput {
  const ids = new Set(args.nodes.map((n) => n.id));
  return {
    name: args.name,
    initialStepId: args.initialStepId && ids.has(args.initialStepId) ? args.initialStepId : null,
    steps: args.nodes.map(nodeToStep),
    edges: args.edges
      .filter((e) => ids.has(e.source) && ids.has(e.target))
      .map(flowEdgeToEdge),
  };
}

// ---------------------------------------------------------------------------
// Editing helpers
// ---------------------------------------------------------------------------

/** "Step N" with the smallest N not already taken. */
export function nextStepName(existingNames: string[]): string {
  const taken = new Set(existingNames);
  for (let n = existingNames.length + 1; ; n++) {
    const name = `Step ${n}`;
    if (!taken.has(name)) return name;
  }
}

export function newStepNode(id: string, position: XYPosition, existingNames: string[]): StepNode {
  return stepToNode({
    id,
    name: nextStepName(existingNames),
    kind: 'agent',
    agent: 'claude',
    dispatch: '',
    script: '',
    position,
  });
}

export function updateNodeData(
  nodes: StepNode[],
  id: string,
  patch: Partial<StepNodeData>,
): StepNode[] {
  return nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n));
}

/** A new edge for a completed connection, with an empty outcome. Null for incomplete connections. */
export function connectionToEdge(connection: Connection, id: string): OutcomeEdge | null {
  if (!connection.source || !connection.target) return null;
  return edgeToFlow({ id, from: connection.source, to: connection.target, outcome: '' });
}

export function setEdgeOutcome(edge: OutcomeEdge, outcome: string): OutcomeEdge {
  return {
    ...edge,
    label: outcomeLabel(outcome),
    className: outcomeClass(outcome),
    data: { ...edge.data, outcome },
  };
}

/** Removes steps and every edge touching them. */
export function removeSteps(graph: FlowGraph, stepIds: Iterable<string>): FlowGraph {
  const remove = new Set(stepIds);
  return {
    nodes: graph.nodes.filter((n) => !remove.has(n.id)),
    edges: graph.edges.filter((e) => !remove.has(e.source) && !remove.has(e.target)),
  };
}

/**
 * Problems that would make a run fail or behave unexpectedly, following the FSM rules
 * documented on Edge in shared/types.ts. Advisory only; the server decides what it accepts.
 */
export function workflowWarnings(input: WorkflowInput): string[] {
  const warnings: string[] = [];
  if (input.steps.length === 0) return ['The workflow has no steps.'];
  if (!input.initialStepId) warnings.push('No initial step is set.');
  const names = new Map(input.steps.map((s) => [s.id, s.name || '(unnamed)']));
  for (const step of input.steps) {
    const label = `"${names.get(step.id)}"`;
    if (!step.name.trim()) warnings.push('A step has no name.');
    if (step.kind === 'agent' && !step.dispatch.trim()) warnings.push(`${label} has no dispatch.`);
    if (step.kind === 'script' && !step.script.trim()) warnings.push(`${label} has no script.`);
    const outgoing = input.edges.filter((e) => e.from === step.id);
    if (outgoing.length >= 2 && outgoing.some((e) => e.outcome === '')) {
      warnings.push(`${label} has several outgoing edges, so none of them may have an empty outcome.`);
    }
    const seen = new Set<string>();
    for (const e of outgoing) {
      const key = e.outcome.trim().toLowerCase();
      if (key === '') continue;
      if (seen.has(key)) warnings.push(`${label} has duplicate outcome "${e.outcome}".`);
      seen.add(key);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Run overlay
// ---------------------------------------------------------------------------

export interface StepRunState {
  /** How many history records ran this step. */
  visits: number;
  /** The step is executing right now. */
  running: boolean;
  /** The step is waiting for the next engine tick. */
  pending: boolean;
  /** The latest record for this step failed. */
  failed: boolean;
}

export function runStepStates(
  run: Pick<Run, 'history' | 'pendingStepId'>,
): Record<string, StepRunState> {
  const states: Record<string, StepRunState> = {};
  const get = (id: string) =>
    (states[id] ??= { visits: 0, running: false, pending: false, failed: false });
  for (const record of run.history) {
    const state = get(record.stepId);
    state.visits += 1;
    state.running = record.status === 'running';
    state.failed = record.status === 'failed';
  }
  if (run.pendingStepId) get(run.pendingStepId).pending = true;
  return states;
}
