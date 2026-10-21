// Pure conversions between the Workflow contract and React Flow nodes/edges.
// No React or runtime @xyflow imports here, so the module is unit-testable under plain Node.
import type { Connection, Edge as FlowEdge, Node as FlowNode, XYPosition } from '@xyflow/react';
import type { WorkflowInput } from '../../../shared/api';
import type {
  Agent,
  AgentId,
  Driver,
  Edge,
  EdgeRule,
  Effort,
  Run,
  Step,
  StepBindings,
  StepKind,
  StepRecord,
  VariableDef,
  Workflow,
} from '../../../shared/types';

export const STEP_NODE_TYPE = 'step';

/**
 * Everything of a Step except id and position, which live on the React Flow node.
 * Model, effort and driver are form values: '' means the agent's default. Bindings are always
 * present ({} when every field is literal); a blank variable name means unbound.
 */
export type StepNodeData = {
  name: string;
  kind: StepKind;
  agent: AgentId;
  dispatch: string;
  model: string;
  effort: Effort | '';
  driver: Driver | '';
  script: string;
  bindings: StepBindings;
};
export type StepNode = FlowNode<StepNodeData, typeof STEP_NODE_TYPE>;

/** The rule as edited; an outcome label is kept untrimmed until save. */
export type TransitionEdgeData = { rule: EdgeRule };
export type TransitionEdge = FlowEdge<TransitionEdgeData>;

export interface FlowGraph {
  nodes: StepNode[];
  edges: TransitionEdge[];
}

// ---------------------------------------------------------------------------
// Edge rules
// ---------------------------------------------------------------------------

export type RuleKind = EdgeRule['kind'];

/** In the order the edge panel offers them. */
export const RULE_KINDS: RuleKind[] = ['always', 'outcome', 'fallback', 'error'];

/** Builds a rule from the edge panel's kind select and label input. The label only counts for outcome. */
export function makeRule(kind: RuleKind, label = ''): EdgeRule {
  return kind === 'outcome' ? { kind, label } : { kind };
}

/** The outcome label of a rule, '' for the other kinds. */
export function ruleOutcome(rule: EdgeRule): string {
  return rule.kind === 'outcome' ? rule.label : '';
}

/** Text drawn on the edge: the outcome label, or the rule kind for always / fallback / error. */
export function ruleLabel(rule: EdgeRule): string {
  if (rule.kind !== 'outcome') return rule.kind;
  return rule.label.trim() || '(no label)';
}

/** CSS class per rule kind, e.g. edge-error. */
export function ruleClass(rule: EdgeRule): string {
  return `edge-${rule.kind}`;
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
      driver: step.driver ?? '',
      script: step.script,
      bindings: { ...step.bindings },
    },
  };
}

export function edgeToFlow(edge: Edge): TransitionEdge {
  return {
    id: edge.id,
    source: edge.from,
    target: edge.to,
    label: ruleLabel(edge.rule),
    className: ruleClass(edge.rule),
    data: { rule: edge.rule },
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
  const { effort, driver } = node.data;
  const bindings = boundFields(node.data.bindings);
  return {
    id: node.id,
    name: node.data.name,
    kind: node.data.kind,
    agent: node.data.agent,
    dispatch: node.data.dispatch,
    ...(model && { model }),
    ...(effort && { effort }),
    ...(driver && { driver }),
    script: node.data.script,
    ...(Object.keys(bindings).length > 0 && { bindings }),
    position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
  };
}

/** Bindings with a non-blank variable name, trimmed. */
function boundFields(bindings: StepBindings | undefined): StepBindings {
  const bound: StepBindings = {};
  for (const [field, name] of Object.entries(bindings ?? {}) as [keyof StepBindings, string | undefined][]) {
    if (name?.trim()) bound[field] = name.trim();
  }
  return bound;
}

/** The saved edge; an outcome label is trimmed, other kinds carry no label. */
export function flowEdgeToEdge(edge: TransitionEdge): Edge {
  const rule = edge.data?.rule ?? makeRule('always');
  return {
    id: edge.id,
    from: edge.source,
    to: edge.target,
    rule: makeRule(rule.kind, ruleOutcome(rule).trim()),
  };
}

/**
 * Builds the PUT/POST body. Edges whose endpoints no longer exist are dropped and an
 * initialStepId pointing at a removed step becomes null.
 */
export function flowToWorkflowInput(args: {
  name: string;
  initialStepId: string | null;
  variables: VariableDef[];
  nodes: StepNode[];
  edges: TransitionEdge[];
}): WorkflowInput {
  const ids = new Set(args.nodes.map((n) => n.id));
  return {
    name: args.name,
    initialStepId: args.initialStepId && ids.has(args.initialStepId) ? args.initialStepId : null,
    variables: args.variables,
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

/**
 * Patch for choosing another preferred agent. The model, effort and driver are kept only when the new
 * agent lists them (a model belongs to one agent); otherwise they go back to the agent's default.
 */
export function changeAgent(data: StepNodeData, agentId: AgentId, agents: Agent[]): Partial<StepNodeData> {
  const agent = agents.find((a) => a.id === agentId);
  const keepModel = !!agent && agent.models.some((m) => m.id === data.model);
  const keepEffort = !!agent && data.effort !== '' && agent.efforts.includes(data.effort);
  const keepDriver = !!agent && data.driver !== '' && agent.drivers.includes(data.driver);
  return {
    agent: agentId,
    model: keepModel ? data.model : '',
    effort: keepEffort ? data.effort : '',
    driver: keepDriver ? data.driver : '',
  };
}

/**
 * A new edge for a completed connection. A step's first non-error edge is `always`; a further
 * one starts as an outcome edge waiting for its label. Null for incomplete connections.
 */
export function connectionToEdge(
  connection: Connection,
  id: string,
  existing: TransitionEdge[] = [],
): TransitionEdge | null {
  if (!connection.source || !connection.target) return null;
  const siblings = existing.filter(
    (e) => e.source === connection.source && e.data?.rule.kind !== 'error',
  );
  const rule = siblings.length === 0 ? makeRule('always') : makeRule('outcome');
  return edgeToFlow({ id, from: connection.source, to: connection.target, rule });
}

export function setEdgeRule(edge: TransitionEdge, rule: EdgeRule): TransitionEdge {
  return {
    ...edge,
    label: ruleLabel(rule),
    className: ruleClass(rule),
    data: { ...edge.data, rule },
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

export function runStepStates(run: {
  history: Pick<StepRecord, 'stepId' | 'status'>[];
  pendingStepId: Run['pendingStepId'];
}): Record<string, StepRunState> {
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
