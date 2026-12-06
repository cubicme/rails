// Workflow and context validation shared by the server (save and start) and the
// web editor (warnings). Pure: no I/O, no Node or DOM APIs.
//
// Each problem is a human sentence that names the step it is about, so the same
// strings work as an API error list and as editor warnings. [] means valid.
//
// Input shape (strings, arrays, objects) is checked by the API before this runs;
// these functions still never throw on odd values, they report them.
//
// Steps are checked as a run would dispatch them: bound fields take the value of their
// variable (the default unless given), and a problem with a bound field names it.
//
// An agent step's model, effort and needs are checked against the broker's catalog: the model
// exists, the effort is one the model has, and every need is offered by a harness that runs the
// model.
//
// Gateways run nothing, so only their edges are checked (and that they bind nothing and have no
// cwd): a split takes two or more edges, all `always`; a join has incoming edges from two or more
// steps and one `always` edge out, and is never the initial step. Nested fan-out (a split inside a
// branch) is allowed and not checked further.

import { BINDABLE_STEP_FIELDS, RESERVED_VARS, STEP_KINDS, VARIABLE_TYPES } from './types';
import type { BindableStepField, Context, Edge, EdgeRule, OutputDef, Step, StepBindings, StepKind, Tool, VariableDef, Vars, Workflow } from './types';
import type { Capability, Catalog, Harness, Model } from './broker';
import type { ContextInput, WorkflowInput } from './api';
import { BINDING_TYPES, VARIABLE_NAME, bindableFields, enumOptionProblems, isGateway, resolveStep, variableDefaults, variableValueProblem } from './variables';
import { toolKey } from './calls';

const RULE_KINDS: EdgeRule['kind'][] = ['always', 'outcome', 'fallback', 'error'];
/** Rule kinds a step may have at most one outgoing edge of. */
const SINGLE_RULE_KINDS: EdgeRule['kind'][] = ['always', 'fallback', 'error'];

/**
 * `values` are the variable values the steps are checked with; the declared defaults when absent.
 * `context` is the context a run would work in; absent checks for a work context.
 */
export function validateWorkflow(input: WorkflowInput, catalog: Catalog, values?: Vars, context?: Pick<Context, 'personal'>): string[] {
  const problems: string[] = [];
  if (isBlank(input.name)) problems.push('The workflow needs a name.');

  // Label and kind of the first step with each id; later duplicates are reported, not checked twice.
  const labels = new Map<string, string>();
  const kinds = new Map<string, StepKind>();
  const labelsById = new Map<string, string[]>();
  input.steps.forEach((step, index) => {
    const label = stepLabel(step, index);
    if (!labels.has(step.id)) {
      labels.set(step.id, label);
      kinds.set(step.id, step.kind);
    }
    labelsById.set(step.id, [...(labelsById.get(step.id) ?? []), label]);
  });

  for (const [id, same] of labelsById) {
    if (same.length > 1) problems.push(`${joinAnd(same)} share the step id "${id}"; step ids must be unique.`);
  }

  const variables = Array.isArray(input.variables) ? input.variables : [];
  problems.push(...variableProblems(variables, catalog));
  problems.push(...outputProblems(Array.isArray(input.outputs) ? input.outputs : []));
  const vars = values ?? variableDefaults(variables);

  input.steps.forEach((step, index) => {
    const label = stepLabel(step, index);
    const binding = bindingProblems(step, label, variables);
    problems.push(...binding.problems);
    const resolved = resolveStep({ ...step, bindings: binding.valid }, vars);
    for (const { field, text } of stepProblems(resolved, label, catalog, context)) {
      if (field && binding.reported.has(field)) continue;
      const name = field && binding.valid[field];
      problems.push(name ? `${text} (bound to variable "${name}")` : text);
    }
  });

  problems.push(...edgeProblems(input.edges, labels));

  for (const [id, label] of labels) {
    const kind = kinds.get(id);
    const outgoing = input.edges.filter((e) => e.from === id);
    if (kind === 'split') problems.push(...splitProblems(outgoing, label));
    else if (kind === 'join') problems.push(...joinProblems(outgoing, input.edges.filter((e) => e.to === id), label));
    else problems.push(...outgoingProblems(outgoing, label));
  }

  const initial = input.initialStepId;
  if (initial !== null && initial !== undefined && !labels.has(initial)) {
    problems.push(`The initial step id "${initial}" does not match any step.`);
  } else if (initial && kinds.get(initial) === 'join') {
    problems.push(`${labels.get(initial)} is a join and cannot be the initial step.`);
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

const CATALOG_FREE_TYPES = new Set(['string', 'enum', 'boolean']);

export function toolProblems(tools: readonly Tool[], workflows: readonly Pick<Workflow, 'id' | 'name' | 'variables'>[]): string[] {
  const problems: string[] = [];
  const firstByKey = new Map<string, string>();
  tools.forEach((tool, index) => {
    if (isBlank(tool.name)) {
      problems.push(`Tool ${index + 1} has no name.`);
    } else {
      const key = toolKey(tool.name);
      const first = firstByKey.get(key);
      if (first !== undefined) problems.push(`Tool "${tool.name.trim()}" repeats the name "${first}" (ignoring case); tool names must be unique.`);
      else firstByKey.set(key, tool.name.trim());
    }
    const label = isBlank(tool.name) ? `Tool ${index + 1}` : `Tool "${tool.name.trim()}"`;
    if (isBlank(tool.workflowId)) {
      problems.push(`${label} has no workflow.`);
      return;
    }
    const workflow = workflows.find((w) => w.id === tool.workflowId);
    if (!workflow) {
      problems.push(`${label} names workflow ${tool.workflowId}, which does not exist.`);
      return;
    }
    for (const [name, value] of Object.entries(tool.fixed ?? {})) {
      const def = workflow.variables.find((v) => v.name === name);
      if (!def) {
        problems.push(`${label} fixes "${name}", which workflow "${workflow.name}" does not declare.`);
        continue;
      }
      if (!CATALOG_FREE_TYPES.has(def.type)) continue;
      const problem = variableValueProblem(def, value, { models: [], harnesses: [], accounts: [] });
      if (problem) problems.push(`${label}: ${problem}`);
    }
  });
  return problems;
}

/**
 * Problems of one step as it would be dispatched: literal values, bindings ignored.
 * The engine runs it on the step resolved with the run's current variables.
 */
export function validateStep(step: Step, catalog: Catalog, context?: Pick<Context, 'personal'>): string[] {
  return stepProblems(step, stepLabel(step, 0), catalog, context).map((p) => p.text);
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

function variableProblems(variables: VariableDef[], catalog: Catalog): string[] {
  const problems: string[] = [];
  const firstByKey = new Map<string, string>();
  variables.forEach((def, index) => {
    const name: unknown = def.name;
    if (isBlank(name)) {
      problems.push(`Variable ${index + 1} has no name.`);
      return;
    }
    const label = `Variable "${String(name)}"`;
    const key = (name as string).toLowerCase();
    if (!VARIABLE_NAME.test(name as string)) {
      problems.push(`${label} has an invalid name; use letters, digits and _, starting with a letter or _.`);
    } else if (key === RESERVED_VARS.cwd) {
      problems.push(`${label} uses a reserved name.`);
    } else if (firstByKey.has(key)) {
      problems.push(`${label} repeats the name "${firstByKey.get(key)}" (ignoring case); variable names must be unique.`);
    } else {
      firstByKey.set(key, name as string);
    }

    if (!VARIABLE_TYPES.includes(def.type)) {
      problems.push(`${label} has unknown type "${String(def.type)}"; it must be ${joinOr(VARIABLE_TYPES)}.`);
    } else if (typeof def.default !== 'string') {
      problems.push(`${label} has a default that is not text.`);
    } else if (def.type === 'enum' && enumOptionProblems(def).length > 0) {
      problems.push(...enumOptionProblems(def));
    } else {
      const problem = variableValueProblem(def, def.default, catalog);
      if (problem) problems.push(problem);
    }
  });
  return problems;
}

function outputProblems(outputs: OutputDef[]): string[] {
  const problems: string[] = [];
  const firstByKey = new Map<string, string>();
  outputs.forEach((output, index) => {
    const name: unknown = output.name;
    if (isBlank(name)) {
      problems.push(`Output ${index + 1} has no name.`);
      return;
    }
    const label = `Output "${String(name)}"`;
    const key = (name as string).toLowerCase();
    if (!VARIABLE_NAME.test(name as string)) {
      problems.push(`${label} has an invalid name; use letters, digits and _, starting with a letter or _.`);
    } else if (key === RESERVED_VARS.cwd) {
      problems.push(`${label} uses a reserved name.`);
    } else if (firstByKey.has(key)) {
      problems.push(`${label} repeats the name "${firstByKey.get(key)}" (ignoring case); output names must be unique.`);
    } else {
      firstByKey.set(key, name as string);
    }
  });
  return problems;
}

interface BindingCheck {
  problems: string[];
  /** Bindings that name a declared variable of the right type. */
  valid: StepBindings;
  /** Fields whose binding was reported; their value problems are not reported again. */
  reported: Set<BindableStepField>;
}

/** Bindings of the fields the step's kind reads; others are ignored like the literal values. */
function bindingProblems(step: Step, label: string, variables: VariableDef[]): BindingCheck {
  const check: BindingCheck = { problems: [], valid: {}, reported: new Set() };
  const bindings: Record<string, unknown> = step.bindings ?? {};
  if (isGateway(step.kind)) {
    if (Object.keys(bindings).length > 0) check.problems.push(`${label} is a ${step.kind} and binds nothing; remove its bindings.`);
    return check;
  }
  const readable = bindableFields(step.kind);
  for (const key of Object.keys(bindings)) {
    if (!BINDABLE_STEP_FIELDS.includes(key as BindableStepField)) {
      check.problems.push(`${label} binds "${key}", which cannot be bound (bindable: ${readable.join(', ')}).`);
    }
  }
  for (const field of readable) {
    if (!(field in bindings)) continue;
    const name = bindings[field];
    const def = variables.find((v) => v.name === name);
    let problem: string | undefined;
    if (isBlank(name)) problem = `${label} binds ${field} to a variable with no name.`;
    else if (!def) problem = `${label} binds ${field} to variable "${String(name)}", which the workflow does not declare.`;
    else if (def.type !== BINDING_TYPES[field]) {
      problem = `${label} binds ${field} to variable "${def.name}" of type ${def.type}; ${field} needs a variable of type ${BINDING_TYPES[field]}.`;
    }
    if (problem) {
      check.problems.push(problem);
      check.reported.add(field);
    } else {
      check.valid[field] = name as string;
    }
  }
  return check;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/** A step problem and the field it is about, so a bound field's problem can name its variable. */
interface StepProblem {
  field?: BindableStepField;
  text: string;
}

function stepProblems(step: Step, label: string, catalog: Catalog, context?: Pick<Context, 'personal'>): StepProblem[] {
  const problems: StepProblem[] = [];
  if (isBlank(step.name)) problems.push({ text: `${label} has no name.` });
  // Absent or blank is the run's cwd; whether the directory exists is only known at dispatch.
  const cwd: unknown = step.cwd;
  const cwdIsText = cwd === undefined || typeof cwd === 'string';
  if (step.kind === 'agent') {
    if (isBlank(step.dispatch)) {
      problems.push({ field: 'dispatch', text: `${label} has no dispatch; an agent step needs instructions.` });
    }
    problems.push(...modelProblems(step, label, catalog, context));
    const ask: unknown = step.ask;
    if (ask !== undefined && typeof ask !== 'boolean') problems.push({ text: `${label} has an ask flag that is not true or false.` });
    if (!cwdIsText) problems.push({ field: 'cwd', text: `${label} has a working directory (cwd) that is not text.` });
  } else if (step.kind === 'script') {
    // Model, effort, needs and ask are ignored for script steps, so they are not checked.
    if (isBlank(step.script)) {
      problems.push({ field: 'script', text: `${label} has no script; a script step needs bash source.` });
    }
    if (!cwdIsText) problems.push({ field: 'cwd', text: `${label} has a working directory (cwd) that is not text.` });
  } else if (isGateway(step.kind)) {
    // A gateway runs nothing: its model, dispatch and script are not read, so they are not checked.
    // A cwd would look like it means something, so it is refused like a binding.
    if (cwd !== undefined && !(typeof cwd === 'string' && cwd.trim() === '')) {
      problems.push({ text: `${label} is a ${step.kind} and runs in no directory; remove its cwd.` });
    }
  } else {
    problems.push({ text: `${label} has unknown kind "${String(step.kind)}"; it must be ${joinOr([...STEP_KINDS])}.` });
  }
  return problems;
}

function modelProblems(step: Step, label: string, catalog: Catalog, context?: Pick<Context, 'personal'>): StepProblem[] {
  const available = listOrNone(catalog.models.map((m) => m.id));
  const id: unknown = step.model;
  if (isBlank(id)) {
    return [{ field: 'model', text: `${label} has a blank model; an agent step needs one (available: ${available}).` }];
  }
  const model = catalog.models.find((m) => m.id === id);
  if (!model) {
    return [
      { field: 'model', text: `${label} uses model "${String(id)}", which the broker does not offer (available: ${available}).` },
    ];
  }

  const problems: StepProblem[] = [];
  const effort: unknown = step.effort;
  if (effort !== undefined) {
    if (isBlank(effort)) {
      problems.push({ field: 'effort', text: `${label} has a blank effort; leave it unset to use the harness default.` });
    } else if (!model.efforts.some((e) => e === effort)) {
      problems.push({
        field: 'effort',
        text: `${label} uses effort "${String(effort)}", which ${model.id} does not accept (available: ${listOrNone(model.efforts)}).`,
      });
    }
  }

  // No `field` for needs: they are literals, never bound.
  const harnesses = catalog.harnesses.filter((h) => Object.hasOwn(h.models, model.id));
  const needs: unknown = step.needs;
  if (needs !== undefined && !Array.isArray(needs)) {
    problems.push({ text: `${label} has needs that are not a list.` });
  }
  const wanted = Array.isArray(needs) ? [...new Set<unknown>(needs)] : [];
  const withNeeds = harnesses.filter((h) => wanted.every((need) => h.capabilities.some((c) => c === need)));
  const fitting = fittingHarnesses(catalog, model.id, typeof effort === 'string' ? effort : undefined, wanted as Capability[]);
  if (wanted.length > 0) {
    const missing = wanted.filter((need) => !harnesses.some((h) => h.capabilities.some((c) => c === need)));
    for (const need of missing) {
      problems.push({ text: `${label} needs "${String(need)}", which no harness running ${model.id} offers.` });
    }
    // Every need is offered somewhere: one harness must have them all, and accept the effort.
    if (missing.length === 0) {
      const list = joinAnd(wanted.map((need) => `"${String(need)}"`));
      if (withNeeds.length === 0) {
        problems.push({ text: `${label} needs ${list}, which no single harness running ${model.id} offers.` });
      } else if (fitting.length === 0) {
        problems.push({
          field: 'effort',
          text: `${label} needs ${list}, which no single harness running ${model.id} offers with effort ${effort}.`,
        });
      }
    }
  }

  if (context?.personal !== true) return problems;
  if (!personalAccountRuns(catalog, model, harnesses)) {
    problems.push({ field: 'model', text: `${label} uses ${model.id}, which no personal account can run, and the context is personal.` });
  } else if (fitting.length > 0 && !personalAccountRuns(catalog, model, fitting)) {
    // When no harness fits at all, the needs or effort problem above already says so.
    problems.push({
      text: `${label} uses ${model.id}, which no personal account can run with what the step needs, and the context is personal.`,
    });
  }
  return problems;
}

/**
 * The harnesses that can run a step as it is: they run `modelId`, have every need, and accept
 * `effort` when the model has it. An effort the model lacks narrows nothing: it is reported on its
 * own. The web editor uses the same rule to say which flags a step can still take.
 */
export function fittingHarnesses(catalog: Catalog, modelId: string, effort: string | undefined, needs: Capability[]): Harness[] {
  const model = catalog.models.find((m) => m.id === modelId);
  if (!model) return [];
  const checkEffort = effort !== undefined && model.efforts.some((e) => e === effort);
  return catalog.harnesses.filter(
    (h) =>
      Object.hasOwn(h.models, modelId) &&
      needs.every((need) => h.capabilities.some((c) => c === need)) &&
      (!checkEffort || h.models[modelId].efforts.some((e) => e === effort)),
  );
}

/** True when an account of the model's provider serves personal and lists one of `harnesses`. */
function personalAccountRuns(catalog: Catalog, model: Model, harnesses: Harness[]): boolean {
  return catalog.accounts.some(
    (a) =>
      a.provider === model.provider &&
      a.serves.includes('personal') &&
      a.harnesses.some((id) => harnesses.some((h) => h.id === id)),
  );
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

/** A split takes every outgoing edge at once: two or more, each `always`. */
function splitProblems(outgoing: Edge[], label: string): string[] {
  const problems: string[] = [];
  if (outgoing.length < 2) problems.push(`${label} is a split and needs at least two outgoing edges.`);
  if (outgoing.some((e) => ruleKind(e) !== 'always')) problems.push(`${label} is a split; every edge from it must be "always".`);
  return problems;
}

/** A join waits for incoming edges from two or more steps, then takes its one `always` edge. */
function joinProblems(outgoing: Edge[], incoming: Edge[], label: string): string[] {
  const problems: string[] = [];
  if (new Set(incoming.map((e) => e.from)).size < 2) {
    problems.push(`${label} is a join and needs incoming edges from at least two steps.`);
  }
  if (outgoing.length !== 1 || ruleKind(outgoing[0]) !== 'always') {
    problems.push(`${label} is a join and needs exactly one outgoing edge, and it must be "always".`);
  }
  return problems;
}

/** Rules over the outgoing edges of an agent or script step. */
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
  return joinLast(values, 'and');
}

/** "a", "a or b", "a, b or c". */
function joinOr(values: string[]): string {
  return joinLast(values, 'or');
}

function joinLast(values: string[], word: string): string {
  if (values.length <= 1) return values.join('');
  return `${values.slice(0, -1).join(', ')} ${word} ${values[values.length - 1]}`;
}
