// Run variables: the inputs a workflow declares, the values a run starts with and how
// a step's bound fields take those values at dispatch. Pure: no I/O, no Node or DOM APIs.
//
// Each VariableType is a strategy that knows which values it accepts and which choices
// a form may offer for it. Everything else (start values, resolution) is type-agnostic.

import { EFFORT_LEVELS } from './types';
import type {
  Agent,
  BindableStepField,
  Effort,
  Step,
  StepKind,
  VariableDef,
  VariableType,
  Vars,
} from './types';

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The variable type each bindable field accepts. */
export const BINDING_TYPES: Record<BindableStepField, VariableType> = {
  agent: 'agent',
  model: 'model',
  effort: 'effort',
  dispatch: 'string',
  script: 'string',
};

/** A choice a select for a variable may offer. `group` is the agent label for models. */
export interface VariableOption {
  value: string;
  label: string;
  group?: string;
}

/** Fields a step of this kind reads: agent steps everything but script; script steps only script. */
export function bindableFields(kind: StepKind): BindableStepField[] {
  return kind === 'script' ? ['script'] : ['agent', 'model', 'effort', 'dispatch'];
}

/** Declared defaults as Vars. */
export function variableDefaults(defs: VariableDef[]): Vars {
  return Object.fromEntries(defs.map((def) => [def.name, def.default]));
}

/**
 * Copy of `step` with each bound field replaced by vars[name] ('' when missing).
 * '' unsets model and effort (the agent's default). Fields the kind ignores stay literal.
 * The result has no `bindings`: it is the step as it will be dispatched.
 */
export function resolveStep(step: Step, vars: Vars): Step {
  const { bindings, ...resolved } = step;
  for (const field of bindableFields(step.kind)) {
    const name = bindings?.[field];
    if (name === undefined) continue;
    const value = vars[name] ?? '';
    if ((field === 'model' || field === 'effort') && value === '') delete resolved[field];
    else (resolved as Record<BindableStepField, string>)[field] = value;
  }
  return resolved;
}

export function resolveWorkflow<T extends { steps: Step[] }>(workflow: T, vars: Vars): T {
  return { ...workflow, steps: workflow.steps.map((step) => resolveStep(step, vars)) };
}

/** One sentence naming the variable when `value` is not valid for its type, else undefined. */
export function variableValueProblem(def: VariableDef, value: string, agents: Agent[]): string | undefined {
  return VARIABLE_KINDS[def.type]?.problem(def.name, value, agents);
}

/**
 * The values a run starts with: defaults overridden by `given`.
 * Problems: undeclared names (the reserved cwd included), non-string values, values invalid for their type.
 */
export function runVariables(
  defs: VariableDef[],
  given: Record<string, unknown>,
  agents: Agent[],
): { vars: Vars; problems: string[] } {
  const vars = variableDefaults(defs);
  const problems: string[] = [];
  for (const [name, value] of Object.entries(given)) {
    const def = defs.find((d) => d.name === name);
    if (!def) {
      problems.push(`The workflow declares no variable "${name}" (declared: ${listOrNone(defs.map((d) => d.name))}).`);
    } else if (typeof value !== 'string') {
      problems.push(`The value of variable "${name}" must be text.`);
    } else {
      const problem = variableValueProblem(def, value, agents);
      if (problem) problems.push(problem);
      else vars[name] = value;
    }
  }
  return { vars, problems };
}

/**
 * Choices a select for this variable may offer; [] for string (free text).
 * Effort and model choices are narrowed to the agents of the steps that bind the variable
 * (when their agent is literal), so a pick is valid for every step it reaches.
 */
export function variableOptions(def: VariableDef, workflow: { steps: Step[] }, agents: Agent[]): VariableOption[] {
  return VARIABLE_KINDS[def.type]?.options(bindingAgents(def, workflow, agents), agents) ?? [];
}

// ---------------------------------------------------------------------------
// Variable kinds (strategy per VariableType)
// ---------------------------------------------------------------------------

interface VariableKind {
  problem(name: string, value: string, agents: Agent[]): string | undefined;
  /** `binding` are the agents of steps bound to the variable ([] when none); `all` the catalog. */
  options(binding: Agent[], all: Agent[]): VariableOption[];
}

const AGENT_DEFAULT: VariableOption = { value: '', label: 'agent default' };

const VARIABLE_KINDS: Record<VariableType, VariableKind> = {
  string: {
    problem: () => undefined,
    options: () => [],
  },
  agent: {
    problem: (name, value, agents) =>
      agents.some((a) => a.id === value)
        ? undefined
        : `Variable "${name}" must name a configured agent, not "${value}" (available: ${listOrNone(agents.map((a) => a.id))}).`,
    options: (_binding, all) => all.map((a) => ({ value: a.id, label: a.label })),
  },
  model: {
    problem: (name, value, agents) =>
      value === '' || agents.some((a) => a.models.some((m) => m.id === value))
        ? undefined
        : `Variable "${name}" must name a model of a configured agent, not "${value}" (available: ${listOrNone(agents.flatMap((a) => a.models.map((m) => m.id)))}).`,
    options: (binding, all) => [
      AGENT_DEFAULT,
      ...(binding.length > 0 ? binding : all).flatMap((a) => a.models.map((m) => ({ value: m.id, label: m.label ?? m.id, group: a.label }))),
    ],
  },
  effort: {
    problem: (name, value) =>
      value === '' || EFFORT_LEVELS.includes(value as Effort)
        ? undefined
        : `Variable "${name}" must be an effort level, not "${value}" (available: ${EFFORT_LEVELS.join(', ')}).`,
    options: (binding, all) => {
      const accepted = (e: Effort) =>
        binding.length > 0 ? binding.every((a) => a.efforts.includes(e)) : all.some((a) => a.efforts.includes(e));
      return [AGENT_DEFAULT, ...EFFORT_LEVELS.filter(accepted).map((e) => ({ value: e, label: e }))];
    },
  },
};

/** Agents of the steps binding `def` with a literal agent. */
function bindingAgents(def: VariableDef, workflow: { steps: Step[] }, agents: Agent[]): Agent[] {
  const ids = new Set(
    workflow.steps
      .filter((s) => s.kind === 'agent' && !s.bindings?.agent)
      .filter((s) => Object.values(s.bindings ?? {}).includes(def.name))
      .map((s) => s.agent),
  );
  return agents.filter((a) => ids.has(a.id));
}

function listOrNone(values: string[]): string {
  return values.length > 0 ? values.join(', ') : 'none';
}
