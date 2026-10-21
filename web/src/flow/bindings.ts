// Editing step bindings and run variables in the workflow editor. Pure, like convert.ts.
//
// A select for a bindable field offers both literal values and the variables it may bind.
// A variable's option value is `var:<name>`, so one select value says which one was chosen.
import type { Agent, AgentId, BindableStepField, Effort, VariableDef } from '../../../shared/types';
import { BINDING_TYPES } from '../../../shared/variables';
import { changeAgent, type StepNode, type StepNodeData } from './convert';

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
  agents: Agent[],
): Partial<StepNodeData> {
  if (isBinding(value)) return { bindings: { ...data.bindings, [field]: value.slice(BINDING_PREFIX.length) } };
  const { [field]: _unbound, ...bindings } = data.bindings;
  const literal: Partial<StepNodeData> =
    field === 'agent'
      ? changeAgent(data, value as AgentId, agents)
      : field === 'effort'
        ? { effort: value as Effort | '' }
        : { [field]: value };
  return { ...literal, bindings };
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

/** A string variable named `varN` with the smallest free N. */
export function newVariable(existing: VariableDef[]): VariableDef {
  const taken = new Set(existing.map((v) => v.name));
  let n = 1;
  while (taken.has(`var${n}`)) n++;
  return { name: `var${n}`, type: 'string', default: '' };
}
