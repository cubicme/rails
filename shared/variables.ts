// Run variables: the inputs a workflow declares, the values a run starts with and how
// a step's bound fields take those values at dispatch. Pure: no I/O, no Node or DOM APIs.
//
// Each VariableType is a strategy that knows which values it accepts and which choices
// a form may offer for it. Everything else (start values, resolution) is type-agnostic.
// Models and their efforts come from the broker's catalog (shared/broker.ts).

import { EFFORT_LEVELS } from './types';
import type { BindableStepField, Effort, GatewayKind, Step, StepKind, VariableDef, VariableType, Vars } from './types';
import type { Catalog, Model } from './broker';

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The variable type each bindable field accepts. */
export const BINDING_TYPES: Record<BindableStepField, VariableType> = {
  model: 'model',
  effort: 'effort',
  dispatch: 'string',
  script: 'string',
  cwd: 'string',
};

/** A choice a select for a variable may offer. `group` is the provider label for models. */
export interface VariableOption {
  value: string;
  label: string;
  group?: string;
}

const PROVIDER_LABELS: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI' };

/** "Anthropic" for anthropic, "OpenAI" for openai; an unknown provider id is shown as given. */
export function providerLabel(provider: string): string {
  return Object.hasOwn(PROVIDER_LABELS, provider) ? PROVIDER_LABELS[provider] : provider;
}

/** Whether a step of this kind is a gateway: it runs nothing and reads no field. */
export function isGateway(kind: StepKind): kind is GatewayKind {
  return kind === 'split' || kind === 'join';
}

/**
 * The gateway as saved: it runs nothing, so it carries a blank model, dispatch and script and no
 * effort or needs, whatever the input held. Bindings and a cwd are not added here;
 * validation reports a gateway that binds or has a cwd.
 */
export function gatewayStep({ id, name, kind, position }: Pick<Step, 'id' | 'name' | 'kind' | 'position'>): Step {
  return { id, name, kind, model: '', dispatch: '', script: '', position };
}

/** Fields a step of this kind reads: agent steps everything but script; script steps script and cwd; gateways none. */
export function bindableFields(kind: StepKind): BindableStepField[] {
  if (isGateway(kind)) return [];
  return kind === 'script' ? ['script', 'cwd'] : ['model', 'effort', 'dispatch', 'cwd'];
}

/** Declared defaults as Vars. */
export function variableDefaults(defs: VariableDef[]): Vars {
  return Object.fromEntries(defs.map((def) => [def.name, def.default]));
}

/** Fields that an empty value unsets instead of setting to ''. */
const UNSET_WHEN_EMPTY: ReadonlySet<BindableStepField> = new Set(['model', 'effort', 'cwd']);

/**
 * Copy of `step` with each bound field replaced by vars[name] ('' when missing).
 * '' unsets model, effort and cwd: no effort is the harness default; no cwd is the run's cwd; no
 * model fails validation at dispatch, since an agent step needs one. Fields the kind ignores stay literal.
 * The result has no `bindings`: it is the step as it will be dispatched.
 */
export function resolveStep(step: Step, vars: Vars): Step {
  const { bindings, ...resolved } = step;
  for (const field of bindableFields(step.kind)) {
    const name = bindings?.[field];
    if (name === undefined) continue;
    const value = vars[name] ?? '';
    if (UNSET_WHEN_EMPTY.has(field) && value === '') delete (resolved as Partial<Step>)[field];
    else (resolved as Record<BindableStepField, string>)[field] = value;
  }
  return resolved;
}

/** One sentence naming the variable when `value` is not valid for its type, else undefined. */
export function variableValueProblem(def: VariableDef, value: string, catalog: Catalog): string | undefined {
  return VARIABLE_KINDS[def.type]?.problem(def.name, value, catalog, def);
}

/**
 * The values a run starts with: defaults overridden by `given`.
 * Problems: undeclared names (the reserved cwd included), non-string values, values invalid for their type.
 */
export function runVariables(
  defs: VariableDef[],
  given: Record<string, unknown>,
  catalog: Catalog,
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
      const problem = variableValueProblem(def, value, catalog);
      if (problem) problems.push(problem);
      else vars[name] = value;
    }
  }
  return { vars, problems };
}

/**
 * Choices a select for this variable may offer; [] for string (free text) and boolean (a checkbox).
 * Enum choices are the variable's own options.
 * Model choices are every model of the catalog, grouped by provider: the broker finds the harness.
 * Effort choices are narrowed to the efforts every model of the steps that bind the variable has
 * (when their model is literal), so a pick is valid for every step it reaches.
 */
export function variableOptions(def: VariableDef, workflow: { steps: Step[] }, catalog: Catalog): VariableOption[] {
  return VARIABLE_KINDS[def.type]?.options(bindingModels(def, workflow, catalog), catalog, def) ?? [];
}

// ---------------------------------------------------------------------------
// Variable kinds (strategy per VariableType)
// ---------------------------------------------------------------------------

interface VariableKind {
  problem(name: string, value: string, catalog: Catalog, def: VariableDef): string | undefined;
  /** `binding` are the models of steps bound to the variable ([] when none); `catalog` has them all. */
  options(binding: Model[], catalog: Catalog, def: VariableDef): VariableOption[];
}

const HARNESS_DEFAULT: VariableOption = { value: '', label: 'harness default' };

const VARIABLE_KINDS: Record<VariableType, VariableKind> = {
  string: {
    problem: () => undefined,
    options: () => [],
  },
  model: {
    problem: (name, value, catalog) =>
      value === '' || catalog.models.some((m) => m.id === value)
        ? undefined
        : `Variable "${name}" must name a model the broker offers, not "${value}" (available: ${listOrNone(catalog.models.map((m) => m.id))}).`,
    options: (_binding, catalog) =>
      catalog.models.map((m) => ({ value: m.id, label: m.label, group: providerLabel(m.provider) })),
  },
  effort: {
    problem: (name, value) =>
      value === '' || EFFORT_LEVELS.includes(value as Effort)
        ? undefined
        : `Variable "${name}" must be an effort level, not "${value}" (available: ${EFFORT_LEVELS.join(', ')}).`,
    options: (binding, catalog) => {
      const accepted = (e: Effort) =>
        binding.length > 0
          ? binding.every((m) => m.efforts.includes(e))
          : catalog.models.some((m) => m.efforts.includes(e));
      return [HARNESS_DEFAULT, ...EFFORT_LEVELS.filter(accepted).map((e) => ({ value: e, label: e }))];
    },
  },
  // No field binds an enum: steps read it as a variable (WF_VAR_<NAME>, # Variables).
  enum: {
    problem: (name, value, _catalog, def) =>
      enumOptions(def).includes(value)
        ? undefined
        : `Variable "${name}" must be one of its options, not "${value}" (available: ${listOrNone(enumOptions(def))}).`,
    options: (_binding, _catalog, def) => enumOptions(def).map((value) => ({ value, label: value })),
  },
  // A checkbox. The value is text like every other variable, so a step reads WF_VAR_<NAME>=true.
  boolean: {
    problem: (name, value) =>
      BOOLEAN_VALUES.includes(value)
        ? undefined
        : `Variable "${name}" must be true or false, not "${value}".`,
    options: () => [],
  },
};

/** The two values of a boolean variable, as the text a run stores. */
export const BOOLEAN_VALUES = ['true', 'false'];

/** The options of an enum variable; [] when the stored value is not a list. */
export function enumOptions(def: VariableDef): string[] {
  return Array.isArray(def.options) ? def.options.filter((o): o is string => typeof o === 'string') : [];
}

/** What is wrong with the option list of an enum variable, one sentence each; [] when it is sound. */
export function enumOptionProblems(def: VariableDef): string[] {
  const label = `Variable "${def.name}"`;
  if (!Array.isArray(def.options) || def.options.length === 0) return [`${label} is an enum and needs at least one option.`];
  const problems: string[] = [];
  if (def.options.some((o) => typeof o !== 'string' || o.trim() === '')) problems.push(`${label} has a blank option.`);
  const repeated = [...new Set(def.options.filter((o, i) => def.options!.indexOf(o) !== i))];
  if (repeated.length > 0) problems.push(`${label} repeats the option ${repeated.map((o) => `"${o}"`).join(', ')}.`);
  return problems;
}

/** Catalog models of the agent steps binding `def` whose model is literal (not itself bound). */
function bindingModels(def: VariableDef, workflow: { steps: Step[] }, catalog: Catalog): Model[] {
  const ids = new Set(
    workflow.steps
      .filter((s) => s.kind === 'agent' && !s.bindings?.model)
      .filter((s) => Object.values(s.bindings ?? {}).includes(def.name))
      .map((s) => s.model),
  );
  return catalog.models.filter((m) => ids.has(m.id));
}

function listOrNone(values: string[]): string {
  return values.length > 0 ? values.join(', ') : 'none';
}
