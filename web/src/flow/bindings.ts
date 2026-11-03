// Editing step bindings and run variables in the workflow editor. Pure, like convert.ts.
//
// A select for a bindable field offers both literal values and the variables it may bind.
// A variable's option value is `var:<name>`, so one select value says which one was chosen.
import type { Catalog } from '../../../shared/broker';
import { RESERVED_VARS, type BindableStepField, type Effort, type VariableDef } from '../../../shared/types';
import { BINDING_TYPES, VARIABLE_NAME } from '../../../shared/variables';
import { changeModel, type StepNode, type StepNodeData } from './convert';

const BINDING_PREFIX = 'var:';

/** The option value that stands for binding to `name`. */
export function bindingValue(name: string): string {
  return BINDING_PREFIX + name;
}

export function isBinding(value: string): boolean {
  return value.startsWith(BINDING_PREFIX);
}

/** Variables of the type `field` takes. */
export function bindableVariables(field: BindableStepField, variables: VariableDef[]): VariableDef[] {
  return variables.filter((v) => v.type === BINDING_TYPES[field]);
}

/** What a field's select shows: `var:<name>` when bound, else the literal value. */
export function fieldValue(data: StepNodeData, field: BindableStepField): string {
  const name = data.bindings[field];
  return name ? bindingValue(name) : data[field];
}

/**
 * Patch for a field's select or text value. A binding value binds the field and keeps its literal
 * value for when it is unbound again; any other value unbinds the field and sets it.
 */
export function chooseFieldValue(
  data: StepNodeData,
  field: BindableStepField,
  value: string,
  catalog: Pick<Catalog, 'models'>,
): Partial<StepNodeData> {
  if (isBinding(value)) return { bindings: { ...data.bindings, [field]: value.slice(BINDING_PREFIX.length) } };
  const { [field]: _unbound, ...bindings } = data.bindings;
  const literal: Partial<StepNodeData> =
    field === 'model'
      ? changeModel(data, value, catalog)
      : field === 'effort'
        ? { effort: value as Effort | '' }
        : { [field]: value };
  return { ...literal, bindings };
}

/**
 * The model a step runs when the run keeps its defaults: the default of the model variable it binds,
 * else its literal model. Its efforts are the ones the step may pick.
 */
export function effectiveModel(data: StepNodeData, variables: VariableDef[]): string {
  const name = data.bindings.model;
  if (!name) return data.model;
  return variables.find((v) => v.name === name && v.type === 'model')?.default ?? '';
}

/** The effort the step runs with by default: its own, or the default of the variable it is bound to. '' means the harness default. */
export function effectiveEffort(data: StepNodeData, variables: VariableDef[]): string {
  const name = data.bindings.effort;
  if (!name) return data.effort;
  return variables.find((v) => v.name === name && v.type === 'effort')?.default ?? '';
}

/** The variables and the step nodes bound to them, which a rename changes together. */
export interface VariableGraph {
  variables: VariableDef[];
  nodes: StepNode[];
}

/**
 * Renames variable `index` to the trimmed `to` and moves every binding to it along.
 * Refused, with nothing changed, when the name is empty, invalid, reserved or another variable's (ignoring case).
 * Keeping the name returns `graph` itself.
 */
export function renameVariable(graph: VariableGraph, index: number, to: string): VariableGraph | { problem: string } {
  const from = graph.variables[index].name;
  const name = to.trim();
  if (name === from) return graph;
  if (!name) return { problem: 'A variable needs a name.' };
  if (!VARIABLE_NAME.test(name)) return { problem: 'Use letters, digits and _, starting with a letter or _.' };
  const key = name.toLowerCase();
  if (key === RESERVED_VARS.cwd) return { problem: `"${RESERVED_VARS.cwd}" is reserved for the run directory.` };
  if (graph.variables.some((v, i) => i !== index && v.name.toLowerCase() === key)) {
    return { problem: `Another variable is already named "${name}".` };
  }
  return {
    variables: graph.variables.map((v, i) => (i === index ? { ...v, name } : v)),
    nodes: renameBindings(graph.nodes, from, name),
  };
}

/** Nodes with every binding to `from` pointing at `to`; nodes without one are returned as they are. */
export function renameBindings(nodes: StepNode[], from: string, to: string): StepNode[] {
  return nodes.map((node) => {
    const entries = Object.entries(node.data.bindings);
    if (!entries.some(([, name]) => name === from)) return node;
    const bindings = Object.fromEntries(entries.map(([field, name]) => [field, name === from ? to : name]));
    return { ...node, data: { ...node.data, bindings } };
  });
}

/**
 * The name of a variable extracted from `field` of the step named `stepName`: `<step>_<field>`, the step
 * name lowered with every other run of characters turned into `_` (so "Code review" gives
 * `code_review_effort`). `_2`, `_3`... is added while a declared variable has the name (ignoring case).
 */
export function extractedVariableName(stepName: string, field: BindableStepField, existing: VariableDef[]): string {
  const slug = stepName.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const step = /^[a-z_]/.test(slug) ? slug : slug ? `step_${slug}` : 'step';
  const stem = `${step}_${field}`;
  const taken = new Set(existing.map((v) => v.name.toLowerCase()));
  let name = stem;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}_${n}`;
  return name;
}

/**
 * Declares a run variable from `field` of the step node `id` and binds the field to it. The variable
 * takes the field's type, the field's current value as its default and a name after the step and the
 * field (extractedVariableName). A field that is already bound, or an unknown node, returns `graph` itself.
 */
export function extractVariable(graph: VariableGraph, id: string, field: BindableStepField): VariableGraph {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.data.bindings[field]) return graph;
  const variable: VariableDef = {
    name: extractedVariableName(node.data.name, field, graph.variables),
    type: BINDING_TYPES[field],
    default: node.data[field],
  };
  const bound: StepNode = { ...node, data: { ...node.data, bindings: { ...node.data.bindings, [field]: variable.name } } };
  return {
    variables: [...graph.variables, variable],
    nodes: graph.nodes.map((n) => (n === node ? bound : n)),
  };
}

/** A string variable named `varN` with the smallest free N. */
export function newVariable(existing: VariableDef[]): VariableDef {
  const taken = new Set(existing.map((v) => v.name));
  let n = 1;
  while (taken.has(`var${n}`)) n++;
  return { name: `var${n}`, type: 'string', default: '' };
}
