// Workflow and context validation shared by the server (save and start) and the
// web editor (warnings). Pure: no I/O, no Node or DOM APIs.
//
// Each problem is a human sentence that names the step it is about, so the same
// strings work as an API error list and as editor warnings. [] means valid.
//
// Input shape (strings, arrays, objects) is checked by the API before this runs;
// these functions still never throw on odd values, they report them.

import type { Agent, Edge, EdgeRule, Step } from './types';
import type { ContextInput, WorkflowInput } from './api';

const RULE_KINDS: EdgeRule['kind'][] = ['always', 'outcome', 'fallback', 'error'];
/** Rule kinds a step may have at most one outgoing edge of. */
const SINGLE_RULE_KINDS: EdgeRule['kind'][] = ['always', 'fallback', 'error'];

export function validateWorkflow(input: WorkflowInput, agents: Agent[]): string[] {
  const problems: string[] = [];
  if (isBlank(input.name)) problems.push('The workflow needs a name.');

  // Label of the first step with each id; later duplicates are reported, not checked twice.
  const labels = new Map<string, string>();
  const labelsById = new Map<string, string[]>();
  input.steps.forEach((step, index) => {
    const label = stepLabel(step, index);
    if (!labels.has(step.id)) labels.set(step.id, label);
    labelsById.set(step.id, [...(labelsById.get(step.id) ?? []), label]);
  });

  for (const [id, same] of labelsById) {
    if (same.length > 1) problems.push(`${joinAnd(same)} share the step id "${id}"; step ids must be unique.`);
  }

  input.steps.forEach((step, index) => {
    problems.push(...stepProblems(step, stepLabel(step, index), agents));
  });

  problems.push(...edgeProblems(input.edges, labels));

  for (const [id, label] of labels) {
    problems.push(...outgoingProblems(input.edges.filter((e) => e.from === id), label));
  }

  const initial = input.initialStepId;
  if (initial !== null && initial !== undefined && !labels.has(initial)) {
    problems.push(`The initial step id "${initial}" does not match any step.`);
  }

  return problems;
}

export function validateContextInput(input: ContextInput): string[] {
  const problems: string[] = [];
  if (isBlank(input.name)) problems.push('The context needs a name.');
  if (isBlank(input.cwd)) {
    problems.push('The context needs a working directory (cwd).');
  } else if (!input.cwd.trim().startsWith('/')) {
    problems.push(
      `The context's working directory (cwd) must be an absolute path such as /home/me/project, not "${input.cwd}".`,
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function stepProblems(step: Step, label: string, agents: Agent[]): string[] {
  const problems: string[] = [];
  if (isBlank(step.name)) problems.push(`${label} has no name.`);
  if (step.kind === 'agent') {
    if (isBlank(step.dispatch)) problems.push(`${label} has no dispatch; an agent step needs instructions.`);
    problems.push(...agentSettingProblems(step, label, agents));
  } else if (step.kind === 'script') {
    // Agent, model and effort are ignored for script steps, so they are not checked.
    if (isBlank(step.script)) problems.push(`${label} has no script; a script step needs bash source.`);
  } else {
    problems.push(`${label} has unknown kind "${String(step.kind)}"; it must be agent or script.`);
  }
  return problems;
}

function agentSettingProblems(step: Step, label: string, agents: Agent[]): string[] {
  const agent = agents.find((a) => a.id === step.agent);
  if (!agent) {
    return [
      `${label} uses agent "${String(step.agent)}", which is not configured (available: ${listOrNone(agents.map((a) => a.id))}).`,
    ];
  }
  const problems: string[] = [];
  const model: unknown = step.model;
  if (model !== undefined) {
    if (isBlank(model)) {
      problems.push(`${label} has a blank model; leave it unset to use ${agent.label}'s default.`);
    } else if (!agent.models.some((m) => m.id === model)) {
      problems.push(
        `${label} uses model "${String(model)}", which ${agent.label} does not offer (available: ${listOrNone(agent.models.map((m) => m.id))}).`,
      );
    }
  }
  const effort: unknown = step.effort;
  if (effort !== undefined) {
    if (isBlank(effort)) {
      problems.push(`${label} has a blank effort; leave it unset to use ${agent.label}'s default.`);
    } else if (!agent.efforts.some((e) => e === effort)) {
      problems.push(
        `${label} uses effort "${String(effort)}", which ${agent.label} does not accept (available: ${listOrNone(agent.efforts)}).`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

/** References, ids and rule kinds, edge by edge. */
function edgeProblems(edges: Edge[], labels: Map<string, string>): string[] {
  const problems: string[] = [];

  for (const [id, n] of countBy(edges.map((e) => e.id))) {
    if (n > 1) problems.push(`The edge id "${id}" is used by ${n} edges; edge ids must be unique.`);
  }

  for (const edge of edges) {
    const from = labels.get(edge.from);
    const to = labels.get(edge.to);
    if (to === undefined) {
      problems.push(`An edge from ${from ?? `unknown step "${edge.from}"`} leads to unknown step "${edge.to}".`);
    } else if (from === undefined) {
      problems.push(`An edge to ${to} comes from unknown step "${edge.from}".`);
    }
    const kind = ruleKind(edge);
    if (!RULE_KINDS.includes(kind as EdgeRule['kind'])) {
      const where = `from ${from ?? `unknown step "${edge.from}"`} to ${to ?? `unknown step "${edge.to}"`}`;
      problems.push(
        `The edge ${where} has unknown rule "${String(kind)}"; it must be always, outcome, fallback or error.`,
      );
    }
  }
  return problems;
}

/** Rules over one step's outgoing edges. */
function outgoingProblems(outgoing: Edge[], label: string): string[] {
  const problems: string[] = [];
  const kinds = countBy(outgoing.map(ruleKind));
  const count = (kind: EdgeRule['kind']) => kinds.get(kind) ?? 0;

  for (const kind of SINGLE_RULE_KINDS) {
    const n = count(kind);
    if (n > 1) problems.push(`${label} has ${n} "${kind}" edges; a step may have at most one.`);
  }

  if (count('always') > 0 && count('outcome') + count('fallback') > 0) {
    problems.push(
      `${label} has an "always" edge next to other edges; "always" must be the step's only edge apart from "error".`,
    );
  }

  let unlabelled = 0;
  const spelling = new Map<string, string>();
  const labelCounts = new Map<string, number>();
  for (const edge of outgoing) {
    if (edge.rule?.kind !== 'outcome') continue;
    const text: unknown = edge.rule.label;
    if (isBlank(text)) {
      unlabelled += 1;
      continue;
    }
    const shown = (text as string).trim();
    const key = shown.toLowerCase();
    if (!spelling.has(key)) spelling.set(key, shown);
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  if (unlabelled === 1) problems.push(`${label} has an outcome edge with no label.`);
  if (unlabelled > 1) problems.push(`${label} has ${unlabelled} outcome edges with no label.`);
  for (const [key, n] of labelCounts) {
    if (n > 1) {
      problems.push(
        `${label} has ${n} outcome edges labelled "${spelling.get(key)}"; outcome labels must be unique (ignoring case).`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** `"Plan"` for a named step, `Step 2` (1-based position) for an unnamed one. */
function stepLabel(step: Step, index: number): string {
  return isBlank(step.name) ? `Step ${index + 1}` : `"${step.name.trim()}"`;
}

/** Tolerates a missing rule so a malformed edge is reported instead of throwing. */
function ruleKind(edge: Edge): unknown {
  return (edge.rule as EdgeRule | undefined)?.kind;
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

function countBy<T>(values: T[]): Map<T, number> {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return counts;
}

function listOrNone(values: string[]): string {
  return values.length > 0 ? values.join(', ') : 'none';
}

/** "a", "a and b", "a, b and c". */
function joinAnd(values: string[]): string {
  if (values.length <= 1) return values.join('');
  return `${values.slice(0, -1).join(', ')} and ${values[values.length - 1]}`;
}
