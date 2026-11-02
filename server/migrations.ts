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
//   Run         no `requests` (becomes []) and no `pendingAnswer` (becomes null);
//               step records keep `driver` absent (unknown)
//
// v2 shapes before round 7 (the broker picks harness and account):
//   Step        { agent, model?, driver? }: the model becomes required (an agent without one names
//               LEGACY_AGENT_MODEL[agent]); driver 'interactive' becomes needs ['interactive'];
//               bindings.agent becomes bindings.model only when the step had no model of its own and
//               no model binding, else it is dropped (the step's own model stays)
//   VariableDef type 'agent' becomes 'model' with the mapped default ('' for an unknown agent); a run's
//               values of such a variable (run.variables, current.vars) map the same way when they name
//               a known agent. A model variable whose default is '' (the old "agent default"): each agent
//               step bound to it ran its agent's default (LEGACY_AGENT_MODEL). One model for all of them
//               becomes the default; different models leave the default '' and each step drops the
//               binding and names its model. No binding step: the default stays ''. A run's '' value of
//               any model variable (started with the agent default) takes the variable's migrated default
//               when that is not ''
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
import type {
  Artifact,
  Capability,
  Driver,
  EdgeRule,
  Effort,
  HarnessKind,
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
  return value === 'agent' || value === 'script';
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
 * Blank ('' = the old "agent default") model variables of a workflow written before round 7. Each agent
 * step bound to one ran its agent's default: LEGACY_AGENT_MODEL[agent], or its own model when the agent
 * is unknown. When those models agree, the variable defaults to it and the bindings stay. When they
 * differ, the variable keeps '' and each such step drops the binding and names its model as a literal.
 * `rawSteps` are the steps before migrateStep, index for index with `steps`.
 */
function settleBlankModelVariables(
  rawSteps: unknown[],
  steps: unknown[],
  variables: unknown[],
): { steps: unknown[]; defaults: Map<string, string> } {
  const defaults = new Map<string, string>();
  let out = steps;
  for (const def of variables) {
    if (!isObject(def) || def.type !== 'model' || def.default !== '' || typeof def.name !== 'string') continue;
    const bound = new Map<number, string>();
    out.forEach((step, i) => {
      if (!isObject(step) || step.kind !== 'agent' || !isObject(step.bindings) || step.bindings.model !== def.name) return;
      const raw = rawSteps[i];
      const own = typeof step.model === 'string' && step.model.trim() !== '' ? step.model : undefined;
      const model = legacyModel(isObject(raw) ? raw.agent : undefined) ?? own;
      if (model !== undefined) bound.set(i, model);
    });
    const models = new Set(bound.values());
    if (models.size === 1) {
      defaults.set(def.name, [...models][0]);
    } else if (models.size > 1) {
      out = out.map((step, i) => {
        const model = bound.get(i);
        if (model === undefined || !isObject(step) || !isObject(step.bindings)) return step;
        const { model: _bound, ...bindings } = step.bindings;
        return { ...step, model, bindings };
      });
    }
  }
  return { steps: out, defaults };
}

/** Model variables -> their default, for those whose default is not blank. */
function modelDefaults(variables: unknown[]): Map<string, string> {
  const defaults = new Map<string, string>();
  for (const def of variables) {
    if (!isObject(def) || def.type !== 'model' || typeof def.name !== 'string') continue;
    if (typeof def.default === 'string' && def.default.trim() !== '') defaults.set(def.name, def.default);
  }
  return defaults;
}

/**
 * The migrated workflow, and for a workflow written before round 7 the model a run's '' value of each
 * model variable becomes: the variable's migrated default when it is not blank (see the header).
 */
function migrateWorkflowParts(raw: unknown): { workflow: Workflow; fills: Map<string, string> } {
  let wf = migrateEdges(expectObject(raw, 'workflow'));
  let fills = new Map<string, string>();
  const rawSteps: unknown[] = Array.isArray(wf.steps) ? wf.steps : [];
  let steps = mapSame(rawSteps, migrateStep);
  const stepsChanged = steps !== rawSteps;
  if (!Array.isArray(wf.variables)) {
    if (stepsChanged) wf = { ...wf, steps };
    return { workflow: withKeyAfter(wf, 'initialStepId', 'variables', []) as unknown as Workflow, fills };
  }
  let variables = mapSame(wf.variables, migrateVariable);
  // Only a workflow written before round 7: a new one keeps a blank default for the editor to ask about.
  if (stepsChanged || variables !== wf.variables) {
    const settled = settleBlankModelVariables(rawSteps, steps, variables);
    steps = settled.steps;
    variables = mapSame(variables, (def) =>
      isObject(def) && typeof def.name === 'string' && settled.defaults.has(def.name)
        ? { ...def, default: settled.defaults.get(def.name) }
        : def,
    );
    fills = modelDefaults(variables);
  }
  if (steps !== rawSteps) wf = { ...wf, steps };
  if (variables !== wf.variables) wf = { ...wf, variables };
  return { workflow: wf as unknown as Workflow, fills };
}

/**
 * v1 edges `outcome` -> `rule`; missing `variables` -> []; agent steps and variables -> models
 * (see the header). Throws when `raw` is not a JSON object.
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
    !('pendingAnswer' in run) ||
    LEGACY_RUN_KEYS.some((k) => k in run)
  );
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
 * and each '' value of a model variable set to `fills` (its migrated default).
 */
function migrateValues(vars: unknown, agentNames: Set<string>, fills: Map<string, string>): unknown {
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
  return out ?? vars;
}

/**
 * v1 run -> v2 run: the workflow snapshot's edges get rules; initialDispatch becomes `request`;
 * a missing `variables` becomes {}; a missing `requests` becomes [] and a missing `pendingAnswer` null;
 * vars become `current` (see seedCurrent); tmuxSession is dropped; each step record gains kind,
 * context, protocol, artifactsOut and a report, and its lastMessage is written to
 * `<artifactsDir>/<index>-<slug>.md` and registered as the record's messageArtifact.
 * Round 7: the snapshot's steps and variables name models; agent records get a `runner`; the values
 * of old agent variables in `variables` and `current.vars` name the agent's model, and '' values of a
 * model variable take its migrated default.
 * `artifactsDir` is created only when a message is written. Throws when `raw` is not a JSON object.
 */
export async function migrateRun(raw: unknown, artifactsDir: string): Promise<Run> {
  const run = expectObject(raw, 'run');
  const { workflow, fills } = isObject(run.workflow)
    ? migrateWorkflowParts(run.workflow)
    : { workflow: run.workflow, fills: new Map<string, string>() };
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
  current.vars = migrateValues(current.vars, agentVariables, fills) as Vars;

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
  for (const key of LEGACY_RUN_KEYS) delete rest[key];
  rest.workflow = workflow;
  if (Array.isArray(run.history) && migratedHistory.some((rec, i) => rec !== history[i])) {
    rest.history = migratedHistory;
  }
  const withRequests = withKeyAfter(rest, 'history', 'requests', Array.isArray(run.requests) ? run.requests : []);
  const withAnswer = withKeyAfter(withRequests, 'requests', 'pendingAnswer', 'pendingAnswer' in run ? run.pendingAnswer : null);
  const request = typeof run.request === 'string' ? run.request : str(run.initialDispatch);
  const withRequest = withKeyAfter(withAnswer, 'context', 'request', request);
  const variables = isObject(run.variables) ? migrateValues(run.variables, agentVariables, fills) : {};
  const withVariables = withKeyAfter(withRequest, 'request', 'variables', variables);
  return withKeyAfter(withVariables, 'variables', 'current', current) as unknown as Run;
}
