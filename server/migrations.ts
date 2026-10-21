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
// Both functions return their input object itself (same reference) when it is already in the
// current shape, so callers can tell whether anything changed with `!==`. They never mutate
// their input.

import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  Artifact,
  EdgeRule,
  Protocol,
  Report,
  Run,
  RunContext,
  StepKind,
  Vars,
  Workflow,
} from '../shared/types';

type Obj = Record<string, unknown>;

const LEGACY_RUN_KEYS = ['vars', 'initialDispatch', 'tmuxSession'] as const;
const LEGACY_RECORD_KEYS = ['outcome', 'lastMessage', 'varsOut'] as const;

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

/** v1 edges `outcome` -> `rule`; missing `variables` -> []. Throws when `raw` is not a JSON object. */
export function migrateWorkflow(raw: unknown): Workflow {
  const wf = migrateEdges(expectObject(raw, 'workflow'));
  if (Array.isArray(wf.variables)) return wf as unknown as Workflow;
  return withKeyAfter(wf, 'initialStepId', 'variables', []) as unknown as Workflow;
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
 * v1 run -> v2 run: the workflow snapshot's edges get rules; initialDispatch becomes `request`;
 * a missing `variables` becomes {}; a missing `requests` becomes [] and a missing `pendingAnswer` null;
 * vars become `current` (see seedCurrent); tmuxSession is dropped; each step record gains kind,
 * context, protocol, artifactsOut and a report, and its lastMessage is written to
 * `<artifactsDir>/<index>-<slug>.md` and registered as the record's messageArtifact.
 * `artifactsDir` is created only when a message is written. Throws when `raw` is not a JSON object.
 */
export async function migrateRun(raw: unknown, artifactsDir: string): Promise<Run> {
  const run = expectObject(raw, 'run');
  const workflow = isObject(run.workflow) ? migrateWorkflow(run.workflow) : run.workflow;
  const history = Array.isArray(run.history) ? run.history : [];
  if (workflow === run.workflow && !isLegacyRun(run) && !history.some(isLegacyRecord)) {
    return run as unknown as Run;
  }

  const current: RunContext = isObject(run.current)
    ? (structuredClone(run.current) as unknown as RunContext)
    : seedCurrent(run);
  if (!Array.isArray(current.artifacts)) current.artifacts = [];

  const m: RecordMigration = {
    workflow,
    current,
    artifactsDir,
    fallbackCreatedAt: str(run.updatedAt) || str(run.createdAt),
  };
  const migratedHistory: unknown[] = [];
  for (const [position, rec] of history.entries()) {
    migratedHistory.push(isLegacyRecord(rec) ? await migrateRecord(rec, position, m) : rec);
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
  const variables = isObject(run.variables) ? run.variables : {};
  const withVariables = withKeyAfter(withRequest, 'request', 'variables', variables);
  return withKeyAfter(withVariables, 'variables', 'current', current) as unknown as Run;
}
