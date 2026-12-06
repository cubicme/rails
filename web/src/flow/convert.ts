// Pure conversions between the Workflow contract and React Flow nodes/edges.
// No React or runtime @xyflow imports here, so the module is unit-testable under plain Node.
import type { Connection, Edge as FlowEdge, Node as FlowNode, XYPosition } from '@xyflow/react';
import type { WorkflowInput } from '../../../shared/api';
import type { Catalog } from '../../../shared/broker';
import { gatewayStep, isGateway } from '../../../shared/variables';
import type {
  Capability,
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
 * Model and effort are form values: '' means no model chosen yet, and the harness default effort.
 * Needs are always present ([] when not set). Ask is always present: true
 * unless the step was saved with `ask: false`. Cwd is a form value: '' means the run's directory.
 * Bindings are always present ({} when every field is literal); a blank variable name means unbound.
 */
export type StepNodeData = {
  name: string;
  kind: StepKind;
  model: string;
  effort: Effort | '';
  /** Ask for feedback: the step may end with an ASK line. */
  ask: boolean;
  needs: Capability[];
  dispatch: string;
  script: string;
  /** The step's own working directory; '' runs it in the run's cwd. */
  cwd: string;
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
      model: step.model ?? '',
      effort: step.effort ?? '',
      ask: step.ask !== false,
      needs: [...(step.needs ?? [])],
      dispatch: step.dispatch,
      script: step.script,
      cwd: step.cwd ?? '',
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

/**
 * The saved step: a blank effort, a step that may ask, no needs and a blank cwd (the
 * run's directory) are left out; a cwd is trimmed. A gateway (split, join)
 * runs nothing, so it is saved with a blank model, dispatch and script and no cwd or bindings,
 * whatever the node kept while it was edited as another kind.
 */
export function nodeToStep(node: StepNode): Step {
  if (isGateway(node.data.kind)) {
    const { name, kind } = node.data;
    return gatewayStep({ id: node.id, name, kind, position: roundedPosition(node) });
  }
  const { effort, ask, needs } = node.data;
  const cwd = node.data.cwd.trim();
  const bindings = boundFields(node.data.bindings);
  return {
    id: node.id,
    name: node.data.name,
    kind: node.data.kind,
    model: node.data.model.trim(),
    ...(effort && { effort }),
    ...(!ask && { ask: false }),
    ...(needs.length > 0 && { needs: [...needs] }),
    dispatch: node.data.dispatch,
    script: node.data.script,
    ...(cwd && { cwd }),
    ...(Object.keys(bindings).length > 0 && { bindings }),
    position: roundedPosition(node),
  };
}

function roundedPosition(node: StepNode): Step['position'] {
  return { x: Math.round(node.position.x), y: Math.round(node.position.y) };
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
    model: '',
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
 * Patch for choosing another model. The effort is kept only when the new model has it; otherwise it
 * goes back to the harness default. A model the catalog does not list has no efforts.
 */
export function changeModel(data: StepNodeData, modelId: string, catalog: Pick<Catalog, 'models'>): Partial<StepNodeData> {
  const model = catalog.models.find((m) => m.id === modelId);
  const keepEffort = !!model && data.effort !== '' && model.efforts.includes(data.effort);
  return { model: modelId, effort: keepEffort ? data.effort : '' };
}

/** `needs` with `need` added at the end (on) or removed (off); the other needs stay as they are. */
export function withNeed(needs: Capability[], need: Capability, on: boolean): Capability[] {
  if (!on) return needs.filter((n) => n !== need);
  return needs.includes(need) ? needs : [...needs, need];
}

/**
 * A new edge for a completed connection. A step's first non-error edge is `always`; a further
 * one starts as an outcome edge waiting for its label. Every edge of a split is `always`.
 * Null for incomplete connections.
 */
export function connectionToEdge(
  connection: Connection,
  id: string,
  existing: TransitionEdge[] = [],
  sourceKind?: StepKind,
): TransitionEdge | null {
  if (!connection.source || !connection.target) return null;
  const siblings = existing.filter(
    (e) => e.source === connection.source && e.data?.rule.kind !== 'error',
  );
  const rule = sourceKind === 'split' || siblings.length === 0 ? makeRule('always') : makeRule('outcome');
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
  /** The latest finished record for this step failed. */
  failed: boolean;
}

export function runStepStates(run: {
  history: Pick<StepRecord, 'stepId' | 'status'>[];
  pending: Pick<Run['pending'][number], 'stepId'>[];
}): Record<string, StepRunState> {
  // Null prototype: step ids are user text, and "constructor" must not find Object's.
  const states: Record<string, StepRunState> = Object.create(null);
  const get = (id: string) =>
    (states[id] ??= { visits: 0, running: false, pending: false, failed: false });
  for (const record of run.history) {
    const state = get(record.stepId);
    state.visits += 1;
    // Visits may overlap: any running record keeps the step running, whatever finished after it.
    if (record.status === 'running') state.running = true;
    else state.failed = record.status === 'failed';
  }
  for (const entry of run.pending) get(entry.stepId).pending = true;
  return states;
}
