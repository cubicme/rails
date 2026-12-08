// Read-time migration of JSON written before domain v2. The store runs every workflow and run
// it reads through these functions and writes a changed item back once.
//
// v1 shapes (git history of shared/types.ts):
//   Edge        { outcome: string }, reserved '' (always), '*' (fallback), 'error' (error),
//               compared trimmed and case-insensitively like the v1 Fsm did
//   Run         { vars (reserved key 'cwd', blank meaning context.cwd), initialDispatch, tmuxSession }
//               and no `request` / `current`
//   StepRecord  { outcome?, lastMessage?, varsOut? } and no kind/context/protocol/artifactsOut
//
// v2 shapes before run variables:
//   Workflow    no `variables` (becomes [])
//   Run         no `variables` (becomes {})
//
// v2 shapes before round 5 (requests):
//   Run         no `requests` (becomes []) and no `pendingAnswer` (no answer pending);
//               step records keep `driver` absent (unknown)
//
// v2 shapes before round 10 (parallel steps):
//   Run         { pendingStepId, pendingAnswer, pendingRetry? } becomes `pending`: [] when pendingStepId
//               is null, else one entry { stepId, answer?: pendingAnswer, retry?: pendingRetry } without
//               `from` (its previous step falls back to the last finished record); `joins` becomes {}.
//               Both are placed after `status`; records are untouched
//
// v2 shapes before round 7 (the broker picks harness and account):
//   Step        { agent, model?, driver? }: the model becomes required (an agent without one names
//               LEGACY_AGENT_MODEL[agent]); driver 'interactive' becomes needs ['interactive'];
//               bindings.agent becomes bindings.model only when the step had no model of its own and
//               no model binding, else it is dropped (the step's own model stays)
//   VariableDef type 'agent' becomes 'model' with the mapped default ('' for an unknown agent) when a
//               step still binds it after the steps are migrated; otherwise it is dropped, and so are its
//               values in a run (run.variables, current.vars; record contexts stay as history). A run's
//               values of a kept one map the same way when they name a known agent.
//               A blank model variable ('' = the old "agent default"): each agent step bound to it ran its
//               agent's default (LEGACY_AGENT_MODEL of the agent its agent binding named, else of its
//               literal agent). One model for all of them becomes the default; different models leave
//               the default '' and each step drops the binding and names its model. A run's '' value of
//               a model variable takes the bound steps' model, or the variable's own default when no step
//               binds it. run.variables and current.vars are filled apart, each reading agent bindings and
//               blanks from its own values; the snapshot follows current.vars (what the next steps use)
//   StepRecord  { preferredAgent, agent, allocationReason, model?, effort?, driver? } becomes
//               `runner` (agent records only) with the account the agent ran with (LEGACY_AGENT_ACCOUNT)
// The workflow version is not bumped: a migration is not a save.
//
// Both functions return their input object itself (same reference) when it is already in the
// current shape, so callers can tell whether anything changed with `!==`. They never mutate
// their input.

import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { STEP_KINDS } from '../shared/types';
import type {
  Artifact,
  Capability,
  Driver,
  EdgeRule,
  Effort,
  HarnessKind,
  PendingRetry,
  PendingStep,
  Protocol,
  Report,
  Run,
  RunContext,
  RunnerRecord,
  StepKind,
  Vars,
  Workflow,
} from '../shared/types';

type Obj = Record<string, unknown>;

const LEGACY_RUN_KEYS = ['vars', 'initialDispatch', 'tmuxSession'] as const;
/** The single pending pointer before round 10; `pending` holds what they held. */
const LEGACY_PENDING_KEYS = ['pendingStepId', 'pendingAnswer', 'pendingRetry'] as const;
const LEGACY_RECORD_KEYS = ['outcome', 'lastMessage', 'varsOut'] as const;
/** Step record keys before round 7; `runner` holds what is still worth knowing. */
const LEGACY_AGENT_RECORD_KEYS = ['preferredAgent', 'agent', 'allocationReason', 'model', 'effort', 'driver'] as const;

/** The model an old step of each agent ran when it named none: keeps old claude steps off the scoped Fable week. */
export const LEGACY_AGENT_MODEL = { claude: 'opus', codex: 'gpt-6-astra' } as const;
/** The broker account each old agent ran with. */
export const LEGACY_AGENT_ACCOUNT = { claude: 'claude-work', codex: 'chatgpt' } as const;

type LegacyAgent = keyof typeof LEGACY_AGENT_MODEL;

function isLegacyAgent(value: unknown): value is LegacyAgent {
  return typeof value === 'string' && Object.hasOwn(LEGACY_AGENT_MODEL, value);
}

/** LEGACY_AGENT_MODEL[agent], or undefined for an unknown agent. */
function legacyModel(agent: unknown): string | undefined {
  return isLegacyAgent(agent) ? LEGACY_AGENT_MODEL[agent] : undefined;
}

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectObject(value: unknown, what: string): Obj {
  if (!isObject(value)) throw new TypeError(`${what} is not a JSON object`);
  return value;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isStepKind(value: unknown): value is StepKind {
  return STEP_KINDS.some((kind) => kind === value);
}

/** Flat string vars; non-string values coerced like the Fsm coerces VARS. */
function toVars(value: unknown): Vars {
  const out: Vars = {};
  if (!isObject(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    out[k] = typeof v === 'string' ? v : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

/** Copy of `obj` with `key` placed right after `after` (or last when `after` is absent). */
function withKeyAfter(obj: Obj, after: string, key: string, value: unknown): Obj {
  const out: Obj = {};
  let placed = false;
  for (const [k, v] of Object.entries(obj)) {
    if (k === key) continue;
    out[k] = v;
    if (k === after) {
      out[key] = value;
      placed = true;
    }
  }
  if (!placed) out[key] = value;
  return out;
}

/** Message artifact file name: `<index>-<slug>.md`. */
function messageArtifactName(index: number, stepName: string): string {
  const slug = stepName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${index}-${slug}.md`;
}

async function writeTextAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

function ruleFromOutcome(outcome: unknown): EdgeRule {
  const label = str(outcome).trim();
  switch (label.toLowerCase()) {
    case '':
      return { kind: 'always' };
    case '*':
      return { kind: 'fallback' };
    case 'error':
      return { kind: 'error' };
    default:
      return { kind: 'outcome', label };
  }
}

function migrateEdge(edge: unknown): unknown {
  if (!isObject(edge)) return edge;
  if (isObject(edge.rule) && !('outcome' in edge)) return edge;
  const { outcome, rule, ...rest } = edge;
  return { ...rest, rule: isObject(rule) ? rule : ruleFromOutcome(outcome) };
}

function migrateEdges(wf: Obj): Obj {
  if (!Array.isArray(wf.edges)) return wf;
  const edges = wf.edges.map(migrateEdge);
  if (edges.every((edge, i) => edge === (wf.edges as unknown[])[i])) return wf;
  return { ...wf, edges };
}

function isLegacyStep(step: unknown): step is Obj {
  return isObject(step) && ('agent' in step || 'driver' in step);
}

/**
 * Step `agent`/`driver` -> `model`/`needs`. bindings.agent -> bindings.model only when the step had no
 * model of its own and no model binding; otherwise the agent binding is dropped. Key order is kept.
 */
function migrateStep(step: unknown): unknown {
  if (!isLegacyStep(step)) return step;
  const { agent, driver, ...rest } = step;
  const ownModel = typeof rest.model === 'string' && rest.model.trim() !== '';
  // An unknown agent leaves the model blank; validation reports it. A new model goes where the agent was.
  const out: Obj = ownModel ? { ...rest } : withKeyAfter(rest, 'kind', 'model', legacyModel(agent) ?? '');
  if (driver === 'interactive') {
    const needs = Array.isArray(out.needs) ? (out.needs as Capability[]) : [];
    out.needs = needs.includes('interactive') ? needs : [...needs, 'interactive'];
  }
  if (isObject(out.bindings) && 'agent' in out.bindings) {
    const { agent: bound, ...bindings } = out.bindings;
    out.bindings = ownModel || 'model' in bindings ? bindings : { ...bindings, model: bound };
  }
  return out;
}

function isLegacyVariable(def: unknown): def is Obj {
  return isObject(def) && def.type === 'agent';
}

function withoutPersonal(step: unknown): unknown {
  if (!isObject(step) || !('personal' in step)) return step;
  const { personal: _personal, ...rest } = step;
  return rest;
}

/** An `agent` variable -> a `model` variable with the mapped default. */
function migrateVariable(def: unknown): unknown {
  if (!isLegacyVariable(def)) return def;
  return { ...def, type: 'model', default: legacyModel(def.default) ?? '' };
}

/** `items` mapped, or `items` itself when no item changed. */
function mapSame(items: unknown[], fn: (item: unknown) => unknown): unknown[] {
  const out = items.map(fn);
  return out.every((item, i) => item === items[i]) ? items : out;
}

/**
 * The model an old agent step ran when its model was left to the agent default: LEGACY_AGENT_MODEL of
 * its agent. A bound agent counts first: the agent variable's value in `values` (a run's start values),
 * else its default; the literal agent when that variable is missing. Its own model when the agent is
 * unknown. `rawStep` is the step before migrateStep, `step` after it.
 */
function agentDefaultModel(rawStep: unknown, step: Obj, rawVariables: unknown[], values?: Obj): string | undefined {
  const own = typeof step.model === 'string' && step.model.trim() !== '' ? step.model : undefined;
  if (!isObject(rawStep)) return own;
  let agent: unknown = rawStep.agent;
  const name = isObject(rawStep.bindings) ? rawStep.bindings.agent : undefined;
  const def = rawVariables.find((v) => isLegacyVariable(v) && v.name === name);
  if (typeof name === 'string' && isObject(def)) {
    agent = values && Object.hasOwn(values, name) ? values[name] : def.default;
  }
  return legacyModel(agent) ?? own;
}

interface SettledModels {
  steps: unknown[];
  /** Blank variables whose bound agent steps all ran one model. */
  agreed: Map<string, string>;
  /** Blank variables whose bound agent steps ran different models; those steps now name theirs. */
  split: Set<string>;
}

/**
 * Blank ('' = the old "agent default") model variables of a workflow written before round 7. Each agent
 * step bound to one ran its agent's default (agentDefaultModel). When those models agree, the variable
 * takes that model and the bindings stay. When they differ, each such step drops the binding and names
 * its model as a literal, so it keeps the default it had. `rawSteps` are index for index with `steps`.
 */
function settleBlankModelVariables(
  rawSteps: unknown[],
  steps: unknown[],
  rawVariables: unknown[],
  blank: Set<string>,
  values?: Obj,
): SettledModels {
  const settled: SettledModels = { steps, agreed: new Map(), split: new Set() };
  for (const name of blank) {
    const bound = new Map<number, string>();
    settled.steps.forEach((step, i) => {
      if (!isObject(step) || step.kind !== 'agent' || !isObject(step.bindings) || step.bindings.model !== name) return;
      const model = agentDefaultModel(rawSteps[i], step, rawVariables, values);
      if (model !== undefined) bound.set(i, model);
    });
    const models = new Set(bound.values());
    if (models.size === 1) {
      settled.agreed.set(name, [...models][0]);
    } else if (models.size > 1) {
      settled.split.add(name);
      settled.steps = settled.steps.map((step, i) => {
        const model = bound.get(i);
        if (model === undefined || !isObject(step) || !isObject(step.bindings)) return step;
        const { model: _bound, ...bindings } = step.bindings;
        return { ...step, model, bindings };
      });
    }
  }
  return settled;
}

/** Names of the variables any step binds a field to. */
function boundVariableNames(steps: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const step of steps) {
    if (!isObject(step) || !isObject(step.bindings)) continue;
    for (const name of Object.values(step.bindings)) if (typeof name === 'string') names.add(name);
  }
  return names;
}

interface WorkflowParts {
  workflow: Workflow;
  /**
   * Model variable -> the model a '' value of it becomes in a run whose values are `values` (see the
   * header). Empty for a workflow already in the new shape.
   */
  fillsFor(values?: Obj): Map<string, string>;
  /** Old agent variables no step binds any more; removed, and their values go too. */
  dropped: Set<string>;
}

/**
 * The migrated workflow. `values` are a run's live values (current.vars) when `raw` is that run's
 * snapshot: they say which model variables are blank now and which agent a bound agent variable names,
 * so the snapshot's steps keep the models they would run next.
 */
function migrateWorkflowParts(raw: unknown, values?: Obj): WorkflowParts {
  let wf = migrateEdges(expectObject(raw, 'workflow'));
  const parts: WorkflowParts = { workflow: wf as unknown as Workflow, fillsFor: () => new Map(), dropped: new Set() };
  const rawSteps: unknown[] = Array.isArray(wf.steps) ? wf.steps : [];
  let steps = mapSame(rawSteps, migrateStep);
  const stepsChanged = steps !== rawSteps;
  if (!Array.isArray(wf.variables)) {
    steps = mapSame(steps, withoutPersonal);
    if (steps !== rawSteps) wf = { ...wf, steps };
    parts.workflow = withKeyAfter(wf, 'initialStepId', 'variables', []) as unknown as Workflow;
    return parts;
  }
  const rawVariables: unknown[] = wf.variables;
  const agentNames = agentVariableNames(wf);
  let variables = mapSame(rawVariables, migrateVariable);
  // Only a workflow written before round 7: a new one keeps a blank default for the editor to ask about.
  if (stepsChanged || variables !== rawVariables) {
    const migratedSteps = steps;
    const models = variables.filter(
      (def): def is Obj => isObject(def) && def.type === 'model' && typeof def.name === 'string',
    );
    /** The blank model variables under `vals` (a missing value is the default), settled. */
    const settleFor = (vals?: Obj) => {
      const valueOf = (def: Obj): unknown =>
        vals && Object.hasOwn(vals, def.name as string) ? vals[def.name as string] : def.default;
      const blank = new Set(models.filter((def) => valueOf(def) === '').map((def) => def.name as string));
      return { blank, settled: settleBlankModelVariables(rawSteps, migratedSteps, rawVariables, blank, vals) };
    };
    // A '' value: the bound steps' model; with no bound step, the variable's own default.
    parts.fillsFor = (vals?: Obj) => {
      const { blank, settled } = settleFor(vals);
      const fills = new Map<string, string>();
      for (const def of models) {
        const name = def.name as string;
        if (!blank.has(name) || settled.split.has(name)) continue;
        const own = typeof def.default === 'string' && def.default.trim() !== '' ? def.default : undefined;
        const fill = settled.agreed.get(name) ?? own;
        if (fill !== undefined) fills.set(name, fill);
      }
      return fills;
    };

    const { settled } = settleFor(values);
    steps = settled.steps;
    variables = mapSame(variables, (def) =>
      isObject(def) && def.default === '' && settled.agreed.has(def.name as string)
        ? { ...def, default: settled.agreed.get(def.name as string) }
        : def,
    );

    // An old agent variable that no step binds any more (its step bound the model already) is dropped.
    const bound = boundVariableNames(steps);
    for (const name of agentNames) if (!bound.has(name)) parts.dropped.add(name);
    if (parts.dropped.size > 0) {
      variables = variables.filter((def) => !(isObject(def) && parts.dropped.has(def.name as string)));
    }
  }
  steps = mapSame(steps, withoutPersonal);
  if (steps !== rawSteps) wf = { ...wf, steps };
  if (variables !== rawVariables) wf = { ...wf, variables };
  parts.workflow = wf as unknown as Workflow;
  return parts;
}

/**
 * v1 edges `outcome` -> `rule`; missing `variables` -> []; agent steps and variables -> models; steps
 * lose `personal` (see the header). Throws when `raw` is not a JSON object.
 */
export function migrateWorkflow(raw: unknown): Workflow {
  return migrateWorkflowParts(raw).workflow;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

function isLegacyRun(run: Obj): boolean {
  return (
    typeof run.request !== 'string' ||
    !isObject(run.variables) ||
    !isObject(run.current) ||
    !Array.isArray(run.requests) ||
    !Array.isArray(run.pending) ||
    !isObject(run.joins) ||
    LEGACY_RUN_KEYS.some((k) => k in run) ||
    LEGACY_PENDING_KEYS.some((k) => k in run)
  );
}

/** The round-10 pending list from the single pointer: one entry for a pending step, none otherwise. */
function pendingFrom(run: Obj): PendingStep[] {
  if (Array.isArray(run.pending)) return run.pending as PendingStep[];
  if (typeof run.pendingStepId !== 'string' || !run.pendingStepId) return [];
  const answer = typeof run.pendingAnswer === 'string' && run.pendingAnswer ? { answer: run.pendingAnswer } : {};
  const retry = isObject(run.pendingRetry) ? { retry: run.pendingRetry as unknown as PendingRetry } : {};
  return [{ stepId: run.pendingStepId, ...answer, ...retry }];
}

/** A record written before round 7: it names the agent instead of a runner. */
function hasAgentKeys(rec: unknown): rec is Obj {
  return isObject(rec) && LEGACY_AGENT_RECORD_KEYS.some((k) => k in rec);
}

function isLegacyRecord(rec: unknown): rec is Obj {
  if (!isObject(rec)) return false;
  return (
    LEGACY_RECORD_KEYS.some((k) => k in rec) ||
    !isStepKind(rec.kind) ||
    !isObject(rec.context) ||
    !isObject(rec.protocol) ||
    !Array.isArray(rec.artifactsOut)
  );
}

/**
 * v1 run vars -> RunContext: { vars: { cwd: context.cwd, ...vars }, artifacts: [] }. An existing
 * vars.cwd wins unless blank: the v1 engine ran in context.cwd when vars.cwd was empty.
 */
function seedCurrent(run: Obj): RunContext {
  const ctx = isObject(run.context) ? run.context : {};
  const { cwd, ...vars } = toVars(run.vars);
  return { vars: { cwd: cwd?.trim() ? cwd : str(ctx.cwd), ...vars }, artifacts: [] };
}

/** Same rule as Fsm.protocolFor; v1 labels were deduplicated case-insensitively when prompted. */
function protocolFor(workflow: unknown, stepId: string, artifactsDir: string): Protocol {
  const edges = isObject(workflow) && Array.isArray(workflow.edges) ? workflow.edges : [];
  const seen = new Set<string>();
  const outcomes: string[] = [];
  for (const edge of edges) {
    if (!isObject(edge) || edge.from !== stepId || !isObject(edge.rule)) continue;
    if (edge.rule.kind !== 'outcome') continue;
    const label = str(edge.rule.label).trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    outcomes.push(label);
  }
  return { outcomes, outcomeRequired: outcomes.length >= 2, artifactsDir };
}

function kindFor(workflow: unknown, rec: Obj): StepKind {
  const steps = isObject(workflow) && Array.isArray(workflow.steps) ? workflow.steps : [];
  const step = steps.find((s): s is Obj => isObject(s) && s.id === rec.stepId);
  if (step && isStepKind(step.kind)) return step.kind;
  // The v1 engine recorded script steps with allocation reason "script".
  return rec.allocationReason === 'script' ? 'script' : 'agent';
}

/** v1 outcome/varsOut -> Report. Undefined when the step never reported (still running, cancelled). */
function reportFrom(outcome: unknown, varsOut: unknown): Report | undefined {
  if (outcome === undefined && varsOut === undefined) return undefined;
  const label = str(outcome).trim();
  return { ...(label ? { outcome: label } : {}), vars: toVars(varsOut) };
}

interface RecordMigration {
  workflow: unknown;
  /** Mutated: message artifacts are registered here as records are migrated in order. */
  current: RunContext;
  artifactsDir: string;
  /** Timestamp for a message artifact whose record has no finishedAt/startedAt. */
  fallbackCreatedAt: string;
}

async function migrateRecord(rec: Obj, position: number, m: RecordMigration): Promise<Obj> {
  const { outcome, lastMessage, varsOut, ...rest } = rec;
  const index = typeof rec.index === 'number' && Number.isInteger(rec.index) && rec.index >= 0 ? rec.index : position;
  const stepName = str(rec.stepName);

  const out = withKeyAfter(rest, 'stepName', 'kind', isStepKind(rec.kind) ? rec.kind : kindFor(m.workflow, rec));
  // Best effort: the run's migrated current as it stands when this record is reached
  // (the run's final vars, artifacts registered by earlier records).
  if (!isObject(rec.context)) out.context = structuredClone(m.current);
  if (!isObject(rec.protocol)) out.protocol = protocolFor(m.workflow, str(rec.stepId), m.artifactsDir);
  if (!isObject(rec.report)) {
    const report = reportFrom(outcome, varsOut);
    if (report) out.report = report;
  }

  if (typeof lastMessage === 'string' && typeof rec.messageArtifact !== 'string') {
    const name = messageArtifactName(index, stepName);
    await writeTextAtomic(path.join(m.artifactsDir, name), lastMessage);
    if (!m.current.artifacts.some((a) => a.name === name)) {
      const artifact: Artifact = {
        name,
        producedBy: { stepIndex: index, stepName },
        createdAt: str(rec.finishedAt) || str(rec.startedAt) || m.fallbackCreatedAt,
        bytes: Buffer.byteLength(lastMessage, 'utf8'),
      };
      m.current.artifacts.push(artifact);
    }
    out.messageArtifact = name;
  }

  // The message artifact is not one of the step's artifactsOut (see RunService.tick).
  if (!Array.isArray(rec.artifactsOut)) out.artifactsOut = [];
  return out;
}

/**
 * What ran an old agent record, as the broker would have recorded it. Undefined for a script record
 * and for a record that names no agent. An unknown agent id is kept as harness and account.
 */
function legacyRunner(rec: Obj): RunnerRecord | undefined {
  const agent = rec.agent;
  if (rec.kind !== 'agent' || typeof agent !== 'string' || agent === '') return undefined;
  const kind: HarnessKind = agent.startsWith('claude') ? 'claude' : 'codex';
  const account = isLegacyAgent(agent) ? LEGACY_AGENT_ACCOUNT[agent] : agent;
  const model = typeof rec.model === 'string' && rec.model.trim() !== '' ? rec.model : (legacyModel(agent) ?? '');
  const driver: Driver = rec.driver === 'interactive' ? 'interactive' : 'batch';
  const reason = typeof rec.allocationReason === 'string' ? rec.allocationReason : 'legacy';
  return {
    assignmentId: 'legacy',
    harness: agent,
    kind,
    account,
    model,
    harnessModel: model,
    ...(typeof rec.effort === 'string' && rec.effort !== '' ? { effort: rec.effort as Effort } : {}),
    driver,
    reason,
  };
}

/** Old agent keys -> `runner` right after `kind` (agent records only). Run after migrateRecord. */
function migrateAgentRecord(rec: Obj): Obj {
  const runner = legacyRunner(rec);
  const rest: Obj = { ...rec };
  for (const key of LEGACY_AGENT_RECORD_KEYS) delete rest[key];
  return runner ? withKeyAfter(rest, 'kind', 'runner', runner) : rest;
}

/** Names of the snapshot's variables of the old `agent` type. */
function agentVariableNames(workflow: unknown): Set<string> {
  const defs = isObject(workflow) && Array.isArray(workflow.variables) ? workflow.variables : [];
  return new Set(defs.filter(isLegacyVariable).map((def) => str(def.name)));
}

/**
 * Copy of `vars` with each value of an old agent variable that names a known agent mapped to its model,
 * each '' value of a model variable set to `fills`, and the values of `dropped` variables removed.
 */
function migrateValues(
  vars: unknown,
  agentNames: Set<string>,
  fills: Map<string, string>,
  dropped: Set<string>,
): unknown {
  if (!isObject(vars)) return vars;
  let out: Obj | undefined;
  const set = (name: string, value: string) => {
    out ??= { ...vars };
    out[name] = value;
  };
  for (const name of agentNames) {
    const model = Object.hasOwn(vars, name) ? legacyModel(vars[name]) : undefined;
    if (model !== undefined) set(name, model);
  }
  for (const [name, model] of fills) {
    if (Object.hasOwn(vars, name) && vars[name] === '') set(name, model);
  }
  for (const name of dropped) {
    if (!Object.hasOwn(vars, name)) continue;
    out ??= { ...vars };
    delete out[name];
  }
  return out ?? vars;
}

function topLevelRequestsToUser(run: Obj): Obj {
  if (run.parent !== undefined || !Array.isArray(run.requests)) return run;
  const toCaller = (r: unknown) => isObject(r) && r.to === 'caller';
  if (!run.requests.some(toCaller)) return run;
  return { ...run, requests: run.requests.map((r) => (toCaller(r) ? { ...(r as Obj), to: 'user' } : r)) };
}

/**
 * v1 run -> v2 run: the workflow snapshot's edges get rules; initialDispatch becomes `request`;
 * a missing `variables` becomes {}; a missing `requests` becomes [];
 * vars become `current` (see seedCurrent); tmuxSession is dropped; each step record gains kind,
 * context, protocol, artifactsOut and a report, and its lastMessage is written to
 * `<artifactsDir>/<index>-<slug>.md` and registered as the record's messageArtifact.
 * Round 7: the snapshot's steps and variables name models; agent records get a `runner`; the values
 * of old agent variables in `variables` and `current.vars` name the agent's model, and '' values of a
 * model variable take its migrated default.
 * Round 10: pendingStepId / pendingAnswer / pendingRetry become `pending`, and `joins` is added.
 * Context personal: the snapshot's steps lose the flag, and the context snapshot is untouched.
 * `artifactsDir` is created only when a message is written. Throws when `raw` is not a JSON object.
 */
export async function migrateRun(raw: unknown, artifactsDir: string): Promise<Run> {
  const run = topLevelRequestsToUser(expectObject(raw, 'run'));
  // The live values shape the snapshot: they are what the run's next steps resolve with.
  const live = isObject(run.current) && isObject(run.current.vars) ? run.current.vars : undefined;
  const start = isObject(run.variables) ? run.variables : undefined;
  const parts: WorkflowParts = isObject(run.workflow)
    ? migrateWorkflowParts(run.workflow, live)
    : { workflow: run.workflow as Workflow, fillsFor: () => new Map(), dropped: new Set() };
  const { workflow, dropped } = parts;
  const history = Array.isArray(run.history) ? run.history : [];
  if (
    workflow === run.workflow &&
    !isLegacyRun(run) &&
    !history.some((rec) => isLegacyRecord(rec) || hasAgentKeys(rec))
  ) {
    return run as unknown as Run;
  }

  const agentVariables = agentVariableNames(run.workflow);
  const current: RunContext = isObject(run.current)
    ? (structuredClone(run.current) as unknown as RunContext)
    : seedCurrent(run);
  if (!Array.isArray(current.artifacts)) current.artifacts = [];
  // Live and start values are migrated apart, each with its own agent bindings and blank models.
  current.vars = migrateValues(current.vars, agentVariables, parts.fillsFor(live), dropped) as Vars;

  const m: RecordMigration = {
    workflow,
    current,
    artifactsDir,
    fallbackCreatedAt: str(run.updatedAt) || str(run.createdAt),
  };
  const migratedHistory: unknown[] = [];
  for (const [position, rec] of history.entries()) {
    const v2 = isLegacyRecord(rec) ? await migrateRecord(rec, position, m) : rec;
    migratedHistory.push(hasAgentKeys(v2) ? migrateAgentRecord(v2) : v2);
  }

  const rest: Obj = { ...run };
  for (const key of [...LEGACY_RUN_KEYS, ...LEGACY_PENDING_KEYS]) delete rest[key];
  rest.workflow = workflow;
  if (Array.isArray(run.history) && migratedHistory.some((rec, i) => rec !== history[i])) {
    rest.history = migratedHistory;
  }
  const withRequests = withKeyAfter(rest, 'history', 'requests', Array.isArray(run.requests) ? run.requests : []);
  const withPending = withKeyAfter(withRequests, 'status', 'pending', pendingFrom(run));
  const withJoins = withKeyAfter(withPending, 'pending', 'joins', isObject(run.joins) ? run.joins : {});
  const request = typeof run.request === 'string' ? run.request : str(run.initialDispatch);
  const withRequest = withKeyAfter(withJoins, 'context', 'request', request);
  const variables = start ? migrateValues(start, agentVariables, parts.fillsFor(start), dropped) : {};
  const withVariables = withKeyAfter(withRequest, 'request', 'variables', variables);
  return withKeyAfter(withVariables, 'variables', 'current', current) as unknown as Run;
}
