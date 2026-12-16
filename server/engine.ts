// Engine (RunService): owns run lifecycle. tick() advances every active run one boundary
// at a time; start/pause/resume/cancel and answer/decline are the only other mutations. All
// mutations of one run are serialized through a per-run lock so a tick never overwrites an API change.
// Different runs advance side by side. The broker is asked without the lock (effects.ts): the question is saved first, and
// the answer finds the run as it is by then.
// The rules of a run that asks live in requests.ts, the rules of a step that calls a tool in calls.ts,
// and how an answered, called-back or retried step runs again in continuation.ts; this module
// orchestrates them with the store, the broker, the harness adapters and the executor. Every agent
// step asks the broker for a runner; every attempt that ran (or was
// assigned) is reported back to it, best effort.

import { randomUUID } from 'node:crypto';
import { exitTime } from './executor';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnswerInput, RequestStatusFilter, RequestSummary } from '../shared/api';
import { REQUEST_STATUS_FILTERS } from '../shared/api';
import type { Assignment, AttemptReport, Catalog, Runner, RunnerRequest, TokenUsage } from '../shared/broker';
import { activeCaller, callableTools, findTool, lineage, openCalls, openCallViews, toolView, workingCalls } from '../shared/calls';
import { attemptCwd, dispatchContext, isQuotaStop, resumeMayAsk, resumePlan, unansweredLimit } from '../shared/recovery';
import { RESERVED_VARS } from '../shared/types';
import type {
  Artifact,
  Ask,
  Call,
  CallerRef,
  CallResult,
  Context,
  PendingStep,
  Prompt,
  Request,
  ResumePoint,
  RetryLink,
  Run,
  RunContext,
  RunnerRecord,
  ShownTool,
  Step,
  StepRecord,
  Tool,
  ToolView,
  Vars,
  Workflow,
} from '../shared/types';
import { validateStep, validateWorkflow } from '../shared/validate';
import { isGateway, resolveStep, runVariables } from '../shared/variables';
import { BrokerRequestError } from './brokerClient';
import { answerCall, callerAction, childOutcome, deliver, endHold, failedResult, freezeFailedOutcome, readChildMessage, lastShownTool, makeCall, releaseCalls, type ChildOutcome, upgradeLegacyReleases } from './calls';
import {
  commandForSession,
  continuationCommand,
  continuationEnv,
  continuationOf,
  continuesOf,
  pinStep,
  promptContinuation,
  checkAssignedRunner,
  runnerRequest,
  type Continuation,
} from './continuation';
import { createEffects, type Effect } from './effects';
import { EngineError } from './errors';
import { messageBody, resolveCwd } from './fsm';
import { snapshotReview, syncReview, type ReviewInbox } from './plannotator';
import { runDetached } from './hooks';
import { createLocks } from './locks';
import { createReports } from './reports';
import { pendingTermination, TERMINAL, terminationRecords } from './termination';
import { callResultName, messageArtifactName } from './names';
import type {
  AgentInvocation,
  AppConfig,
  BrokerClient,
  Executor,
  Fsm,
  HarnessAdapter,
  HarnessAdapters,
  PromptInput,
  RunService,
  ScriptRunner,
  StartRunOptions,
  Store,
  Transition,
} from './interfaces';
import { answerRequest, CALLER, cancelOpenRequests, declineRequest, openRequestOf, quotaAsk, raiseRequest } from './requests';
import { blocksFor, capacityLink, chainOf, firstAttemptOf, isCapacityRetry, notBeforeOf, originOf, planRetry, restartEntry, stepForRetry } from './retries';

export interface EngineDeps {
  store: Store;
  broker: BrokerClient;
  harnesses: HarnessAdapters;
  scripts: ScriptRunner;
  executor: Executor;
  fsm: Fsm;
  config: AppConfig;
  /** Fires config.onRequest (fire and forget). Defaults to runDetached; tests pass a fake. */
  reviews?: ReviewInbox;
  notify?: (command: string, env: Record<string, string>) => void;
  /** The clock for every time the engine writes or compares: attempt times and deadlines. Tests advance it without sleeping. */
  now?: () => number;
}

export { EngineError };

export const DEFAULT_LOG_TAIL_BYTES = 20_000;
export const DEFAULT_ARTIFACT_TAIL_BYTES = 1_000_000;
/** Exit code recorded when a step's session vanished without writing an exit file. */
export const LOST_SESSION_EXIT_CODE = 137;

/** What a script step, or a workflow of script steps, is validated against: it names no model, so it never asks the broker. */
export const NO_CATALOG: Catalog = { models: [], harnesses: [], accounts: [] };

/**
 * Whether checking `workflow` needs the broker's catalog: it has an agent step, or a model or effort
 * variable. A workflow of script steps with string variables is checked against NO_CATALOG, so it
 * saves and starts while the broker is down. Used by the API and by start.
 */
export function needsCatalog(workflow: Pick<Workflow, 'steps' | 'variables'>): boolean {
  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  const variables = Array.isArray(workflow.variables) ? workflow.variables : [];
  return steps.some((step) => step.kind === 'agent') || variables.some((v) => v.type === 'model' || v.type === 'effort');
}

/** WF_VAR_<KEY>: key upper-cased, anything outside [A-Z0-9] replaced by `_`. */
export function varEnvName(key: string): string {
  return `WF_VAR_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The runner's identity as a record keeps it: never its env, command templates or model args. */
export function runnerRecordOf(runner: Runner): RunnerRecord {
  const record: RunnerRecord = {
    assignmentId: runner.assignmentId,
    harness: runner.harness,
    kind: runner.kind,
    account: runner.account,
    model: runner.model,
    harnessModel: runner.harnessModel,
    driver: runner.driver,
    reason: runner.reason,
  };
  if (runner.effort !== undefined) record.effort = runner.effort;
  return record;
}

/** `total` minus `earlier`, count by count, never below 0. A count `earlier` lacks is 0. */
function addedTokens(total: TokenUsage, earlier: TokenUsage | undefined): TokenUsage {
  const minus = (now: number, before = 0) => Math.max(0, now - before);
  const added: TokenUsage = { input: minus(total.input, earlier?.input), output: minus(total.output, earlier?.output) };
  if (total.cached !== undefined) added.cached = minus(total.cached, earlier?.cached);
  if (total.cacheWrite !== undefined) added.cacheWrite = minus(total.cacheWrite, earlier?.cacheWrite);
  return added;
}

/** The session total the latest earlier attempt of `rec`'s session saved; undefined when none did. */
function earlierSessionTotal(run: Run, rec: StepRecord): TokenUsage | undefined {
  if (rec.session === undefined) return undefined;
  for (let i = rec.index - 1; i >= 0; i--) {
    const earlier = run.history[i];
    if (earlier.session === rec.session && earlier.sessionTokens !== undefined) return earlier.sessionTokens;
  }
  return undefined;
}

/** The records still running, in history order. */
function running(run: Run): StepRecord[] {
  return run.history.filter((rec) => rec.status === 'running');
}

function withModelOf(step: Step, from: Pick<Step, 'model' | 'effort'>): Step {
  const { effort: _effort, ...rest } = step;
  return { ...rest, model: from.model, ...(from.effort !== undefined ? { effort: from.effort } : {}) };
}

function asRequested(step: Step, request: RunnerRequest): Step {
  const { needs: _needs, ...rest } = withModelOf(step, request);
  return { ...rest, ...(request.needs !== undefined ? { needs: [...request.needs] } : {}) };
}

/** What a decision on a run came to: whether the run must be saved, and what to ask for once it is. */
interface Decided {
  changed: boolean;
  due: Effect[];
}

const NOTHING: Decided = { changed: false, due: [] };

/** The catalog as it was read for a decision, or why it could not be. */
type CatalogRead = { catalog: Catalog } | { error: unknown };

function catalogOf(read: CatalogRead): Catalog {
  if ('error' in read) throw read.error;
  return read.catalog;
}

/** What came of a lookup. A runner is named also when it could not be checked, so that it can be handed back. */
type LookupAnswer =
  | { kind: 'none'; reason: string; retryAt?: string; runner?: undefined }
  | { kind: 'runner'; runner: Runner; problems: string[]; blockedOnly: boolean }
  | { kind: 'failed'; error: unknown; runner?: Runner };

interface AttemptPlan {
  continuation?: Continuation;
  kind?: 'capacity' | 'fresh' | 'wait';
  source?: StepRecord;
  pinned?: StepRecord;
  ranIn?: StepRecord;
  chain?: StepRecord[];
  origin?: StepRecord;
}

/** What the dispatch of an entry is decided with. It follows from the saved run, so it is worked out again when the broker has answered. */
interface Dispatch {
  plan: AttemptPlan;
  step: Step;
  index: number;
  context: RunContext;
  stepDir: string;
  cwd: string;
  /** Set when the step runs in a directory of its own. */
  ownCwd?: string;
}

function stepFiles(stepDir: string) {
  return {
    promptFile: path.join(stepDir, 'prompt.md'),
    logFile: path.join(stepDir, 'log.txt'),
    lastMessageFile: path.join(stepDir, 'last.md'),
  };
}

function tailSize(tailBytes: number | undefined, fallback: number): number {
  return tailBytes !== undefined && Number.isFinite(tailBytes) && tailBytes > 0 ? Math.floor(tailBytes) : fallback;
}

/** A file's text; '' when it does not exist. */
async function readOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

/** Reads the last `bytes` bytes of a file, dropping a split UTF-8 sequence at the start. */
async function readTail(file: string, bytes: number): Promise<string> {
  let fh;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
  try {
    const { size } = await fh.stat();
    const length = Math.min(size, bytes);
    if (length <= 0) return '';
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, size - length);
    let start = 0;
    if (length < size) while (start < bytesRead && (buf[start] & 0xc0) === 0x80) start++;
    return buf.subarray(start, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

export function createEngine(deps: EngineDeps): RunService & { syncReviews(): Promise<void> } {
  const { store, broker, harnesses, scripts, executor: defaultExecutor, fsm, config } = deps;
  const notify = deps.notify ?? runDetached;
  const now = deps.now ?? Date.now;
  const nowIso = (): string => new Date(now()).toISOString();

  // ---- per-run serialization ------------------------------------------------

  const withLock = createLocks();
  const effects = createEffects(withLock);
  const records = terminationRecords(store);
  const reports = createReports(broker);

  function executorFor({ sessionNamespace }: Pick<Run, 'sessionNamespace'>): Executor {
    const { namespace } = defaultExecutor;
    if (sessionNamespace === undefined || sessionNamespace === namespace?.name) return defaultExecutor;
    if (!namespace) throw new Error('cannot reach the original execution server');
    return namespace.bind(sessionNamespace);
  }

  /** Without a saved server, an empty session list on this instance proves nothing about earlier work.
   * Adopt the current server only if it owns the session or the steps can no longer be running. */
  async function adoptLegacySession(run: Run): Promise<boolean> {
    const { namespace } = defaultExecutor;
    if (!namespace || run.sessionNamespace !== undefined) return false;
    for (const rec of run.history) {
      if (rec.kind !== 'agent' && rec.kind !== 'script') continue;
      if (rec.status !== 'running' && rec.exitCode !== undefined && rec.exitCode !== LOST_SESSION_EXIT_CODE) continue;
      if (await defaultExecutor.stepExit(store.stepDir(run.id, rec.index)) !== undefined) continue;
      if (!(await defaultExecutor.isSessionAlive(run.id))) {
        throw new Error(`step ${rec.index} has no exit file and its original execution server is unknown`);
      }
      break;
    }
    run.sessionNamespace = namespace.name;
    return true;
  }

  async function loadRun(runId: string): Promise<Run> {
    const run = await records.get(runId);
    if (!run) throw new EngineError(404, `run ${runId} not found`);
    return run;
  }

  const announcedUpTo = new WeakMap<Run, number>();
  /** The assignments that the end of a run leaves unused, until that end is saved. */
  const unused = new WeakMap<Run, string[]>();

  /** Saves a decision on a run, then makes known outside what it settled: after the write that succeeds, also when an earlier one was rejected. */
  async function save(run: Run): Promise<void> {
    const before = Date.parse(run.updatedAt);
    await records.put(run, now() > before ? nowIso() : new Date(before + 1).toISOString());
    for (const assignmentId of unused.get(run) ?? []) handBack(run.id, run.history.length, assignmentId);
    unused.delete(run);
    const from = announcedUpTo.get(run);
    if (from === undefined) return;
    for (const request of run.requests.slice(from)) announce(run, request);
    announcedUpTo.set(run, run.requests.length);
  }

  // ---- helpers ---------------------------------------------------------------

  /** The run's directory: the reserved `cwd` var. A step without a directory of its own runs there. */
  function runCwdOf(context: RunContext): string {
    return context.vars[RESERVED_VARS.cwd] ?? '';
  }

  /**
   * The directory `step` has of its own, absolute; undefined when it runs in the run's cwd. A
   * continuation or a retry runs where the earlier attempt (`ranIn`) ran: its own directory, or the
   * run's cwd when it had none. Otherwise the resolved step's cwd: blank is none, and a relative path
   * resolves against `runCwd`.
   */
  function ownCwdOf(step: Step, runCwd: string, ranIn: StepRecord | undefined): string | undefined {
    if (ranIn) return ranIn.cwd;
    const dir = step.cwd?.trim();
    return dir ? resolveCwd(dir, runCwd) : undefined;
  }

  /** Throws unless `dir` is an existing absolute directory; `stepName` names the step whose own directory it is. */
  async function assertDirectory(dir: string, stepName?: string): Promise<void> {
    if (!dir) throw new Error(`working directory is not set (vars.${RESERVED_VARS.cwd} is empty)`);
    let ok = false;
    try {
      ok = path.isAbsolute(dir) && (await stat(dir)).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        stepName === undefined ? `working directory does not exist: ${dir}` : `working directory of step "${stepName}" does not exist: ${dir}`,
      );
    }
  }

  function buildEnv(run: Run, current: RunContext, index: number, stepDir: string, cwd: string, artifactsDir: string): Record<string, string> {
    const env: Record<string, string> = {
      WF_RUN_ID: run.id,
      WF_STEP_INDEX: String(index),
      WF_STEP_DIR: stepDir,
      WF_CWD: cwd,
      WF_REQUEST: run.request,
      WF_ARTIFACTS_DIR: artifactsDir,
      WF_ARTIFACTS_JSON: JSON.stringify(current.artifacts),
      WF_VARS_JSON: JSON.stringify(current.vars),
    };
    for (const [key, value] of Object.entries(current.vars)) env[varEnvName(key)] = value;
    return env;
  }

  function findStep(run: Run, stepId: string): Step {
    const step = run.workflow.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`step ${stepId} not found in workflow`);
    return step;
  }

  /**
   * The step `entry` dispatches, resolved with the current variables, then given the model and effort
   * of what it runs again: a pinned attempt's model, effort and driver needs (pinStep); for a fresh
   * attempt after a usage limit, the model and effort its chain's first dispatch resolved to (originOf),
   * so neither a later binding nor a fallback the broker picked opens a third model; for a saved lookup,
   * what it asked for. `vars` are the run's variables, or those a saved lookup was decided with. Then
   * validated against `catalog`: the broker's for an agent step, none for a script step.
   */
  function stepToDispatch(run: Run, entry: PendingStep, plan: AttemptPlan, vars: Vars, catalog: Catalog): Step {
    const workflowStep = findStep(run, entry.stepId);
    let step = resolveStep(workflowStep, vars);
    if (plan.pinned) step = pinStep(step, plan.pinned);
    else if (plan.origin) step = withModelOf(step, resolveStep(workflowStep, plan.origin.context.vars));
    if (entry.selection?.kind === 'asking') step = asRequested(step, entry.selection.request);
    const problems = validateStep(step, catalog, run.context);
    if (problems.length) {
      throw new Error(`step "${step.name}" cannot be dispatched with the current variables: ${problems.join(' ')}`);
    }
    return step;
  }

  /** The broker's answer for an agent step. A refusal (400) names the step; an unreachable broker throws the client's error. */
  async function requestRunner(step: Pick<Step, 'name'>, request: RunnerRequest): Promise<Assignment> {
    try {
      return await broker.requestRunner(request);
    } catch (err) {
      if (err instanceof BrokerRequestError) throw new Error(`broker refused step "${step.name}": ${err.message}`);
      throw err;
    }
  }

  // ---- attempt reports -------------------------------------------------------

  function invocationOf(run: Run, rec: StepRecord): AgentInvocation {
    return { ...stepFiles(store.stepDir(run.id, rec.index)), cwd: attemptCwd(rec) };
  }

  /** The adapter of an agent record's runner; undefined for a script record or an agent record without a runner. */
  function adapterOf(rec: StepRecord): HarnessAdapter | undefined {
    return rec.kind === 'agent' && rec.runner !== undefined ? harnesses.get(rec.runner.kind) : undefined;
  }

  /**
   * Reads the ended attempt's session and the session's token total onto the record, and what the
   * attempt added: the total minus the total the latest earlier attempt of the session saved.
   */
  async function readSessionAndTokens(run: Run, rec: StepRecord): Promise<void> {
    const adapter = adapterOf(rec);
    if (adapter === undefined) return;
    const inv = invocationOf(run, rec);
    // A session that cannot be read only means a continuation starts fresh.
    const session = await adapter.readSession(inv).catch(() => undefined);
    if (session) rec.session = session;
    const total = await adapter.readSessionTokens?.(inv);
    if (total === undefined) return;
    rec.sessionTokens = total;
    rec.tokens = addedTokens(total, earlierSessionTotal(run, rec));
  }

  /**
   * Closes an agent attempt, whichever way it ended: reads its session and tokens onto the record
   * (readSessionAndTokens), then reports status, exit code, the classified provider failure, the
   * tokens the attempt added and the finish time to the broker. Best effort: the report is not
   * awaited and nothing here throws. Script records and records without a runner are skipped.
   */
  async function reportAttempt(run: Run, rec: StepRecord, status: AttemptReport['status']): Promise<void> {
    const runner = rec.kind === 'agent' ? rec.runner : undefined;
    if (runner === undefined) return;
    try {
      await readSessionAndTokens(run, rec);
    } catch {
      // Token counts are optional: a log that cannot be read only means none are reported.
    }
    sendReport(run.id, rec.index, runner.assignmentId, {
      status,
      ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
      ...(rec.failure !== undefined ? { failure: { kind: rec.failure.kind, message: rec.failure.message } } : {}),
      ...(rec.tokens !== undefined ? { tokens: { ...rec.tokens } } : {}),
      finishedAt: rec.finishedAt ?? nowIso(),
    });
  }

  /** Sends one report without waiting for it. */
  function sendReport(runId: string, index: number, assignmentId: string, report: AttemptReport): void {
    reports.send(assignmentId, report, `run ${runId}: report for step ${index}`);
  }

  function handBack(runId: string, index: number, assignmentId: string): void {
    sendReport(runId, index, assignmentId, { status: 'cancelled', finishedAt: nowIso() });
  }

  /**
   * Lets go of the assignments of the entries that a run drops when it ends: no step will use them, and the save of that end hands them
   * back. The recovery point forgets them too, so that they are handed back once. Resume asks with the same key, and the broker gives the same runner.
   */
  function releaseAssignments(run: Run): void {
    unused.set(run, run.pending.flatMap(({ selection }) => (selection?.kind === 'asking' && selection.assignmentId !== undefined ? [selection.assignmentId] : [])));
    for (const { selection } of run.resumePoint?.pending ?? []) if (selection?.kind === 'asking') delete selection.assignmentId;
  }

  function endRun(run: Run, status: 'done' | 'failed' | 'cancelled', error?: string): void {
    run.status = status;
    run.pending = [];
    run.joins = {};
    run.pauseRequested = false;
    if (error !== undefined) run.error = error;
    releaseCalls(run, nowIso());
  }

  async function failRun(run: Run, reason: string, { point, cause }: { point?: ResumePoint; cause?: StepRecord } = {}): Promise<void> {
    fatal.delete(run);
    run.resumePoint = point ?? null;
    run.error = reason;
    run.failedStep = cause?.index ?? null;
    cancelOpenRequests(run);
    releaseCalls(run, nowIso());
    await saveFailureDecision(run);
    await terminate(run, { kind: 'failure', reason });
  }

  async function saveFailureDecision(run: Run): Promise<void> {
    try {
      await save(run);
      return;
    } catch {
      // Retry the same decision once before switching to the fallback.
    }
    try {
      await save(run);
    } catch (err) {
      if (running(run).length === 0) throw err;
      await records.defer(run);
      throw new Error(`saved a fallback failure record after two rejected writes (${errorText(err)}). Cleanup will retry`);
    }
  }

  async function terminate(run: Run, intent = pendingTermination(run)): Promise<boolean> {
    if (!intent) return false;
    let killError: string | undefined;
    try {
      await adoptLegacySession(run);
      await executorFor(run).killSession(run.id);
    } catch (err) {
      killError = `could not kill the run's session: ${errorText(err)}`;
    }
    let applyError: string | undefined;
    if (intent.kind === 'failure' && !killError && run.resumePoint) {
      try {
        await finishLate(run, run.resumePoint);
      } catch (err) {
        fatal.delete(run);
        applyError = errorText(err);
      }
    }
    const live = running(run);
    for (const rec of live) {
      rec.status = 'failed';
      rec.finishedAt = nowIso();
      rec.error = intent.kind === 'failure' ? `run failed: ${intent.reason}` : 'cancelled';
    }
    await Promise.all(live.map((rec) => reportAttempt(run, rec, 'cancelled')));
    cancelOpenRequests(run);
    releaseAssignments(run);
    if (intent.kind === 'cancel') {
      const error = intent.reason && killError ? `${intent.reason} (${killError})` : intent.reason ?? killError;
      endRun(run, 'cancelled', error);
    } else {
      const why = killError ?? applyError;
      if (why !== undefined) run.resumePoint = null;
      endRun(run, 'failed', why !== undefined ? `${intent.reason} (${why})` : intent.reason);
      const marked = live.length > 0 ? `; marked ${live.length} running step(s) failed` : '';
      const kill = killError ? `; ${killError}, their processes may still run` : '';
      console.error(`[engine] run ${run.id}: run failed: ${intent.reason}${marked}${kill}`);
    }
    await save(run);
    return true;
  }

  async function finishLate(run: Run, point: ResumePoint): Promise<void> {
    const executor = executorFor(run);
    const late: StepRecord[] = [];
    for (const rec of running(run)) {
      const exit = await executor.stepExit(store.stepDir(run.id, rec.index));
      if (exit === undefined) continue;
      // A nonzero exit alone may be the kill. Only a provider refusal proves the login is spent.
      const limit = await unclassifiedLimit(run, rec, exit);
      if (exit !== 0 && !limit) continue;
      await finishStep(run, rec, exit, false, limit);
      late.push(rec);
    }
    if (late.length === 0) return;
    const queued = run.pending.length;
    for (const rec of late) await afterStep(run, rec);
    const again = fatal.get(run)?.sources ?? [];
    fatal.delete(run);
    const done = new Set(late.filter((rec) => !again.includes(rec)).map((rec) => rec.index));
    point.pending = [...point.pending.filter((e) => !(e.retry !== undefined && done.has(e.retry.stepIndex))), ...structuredClone(run.pending.slice(queued))];
    point.joins = structuredClone(run.joins);
    point.reopen.push(...run.requests.filter((request) => request.status === 'open').map((request) => request.id));
  }

  /** The record as the prompt's previous step names it; undefined when it has no message. */
  function previousSection(rec: StepRecord | undefined): PromptInput['previous'] {
    if (!rec?.messageArtifact) return undefined;
    return {
      stepName: rec.stepName,
      ...(rec.report?.outcome !== undefined ? { outcome: rec.report.outcome } : {}),
      messageArtifact: rec.messageArtifact,
    };
  }

  /**
   * The step that led to `entry`, as the prompt names it: the record at `entry.from`, or the record
   * before it when that is a split. An entry without
   * `from` (the initial step, its retries, an entry saved before round 10) falls back to the last
   * finished record before the dispatch, or before the first attempt a retry runs again.
   */
  function previousOf(run: Run, entry: PendingStep, source: StepRecord | undefined): PromptInput['previous'] {
    if (entry.from !== undefined) {
      // A split writes no message: a step after it names the step before the split.
      let rec: StepRecord | undefined = run.history[entry.from];
      while (rec?.kind === 'split' && rec.from !== undefined) rec = run.history[rec.from];
      return previousSection(rec);
    }
    const before = source ? firstAttemptOf(run, source).index : run.history.length;
    let i = before - 1;
    while (i >= 0 && run.history[i].status === 'running') i--;
    return previousSection(run.history[i]);
  }

  /** Queues `entry` for dispatch; an undefined `from` (no record led here) is left out. */
  function pushPending(run: Run, { from, ...entry }: PendingStep): void {
    run.pending.push({ ...entry, ...(from !== undefined ? { from } : {}) });
  }

  /** Removes `entry` from the pending list: its dispatch has started, or its runner was reported as failed. */
  function takePending(run: Run, entry: PendingStep): void {
    const i = run.pending.indexOf(entry);
    if (i >= 0) run.pending.splice(i, 1);
  }

  // ---- artifacts -------------------------------------------------------------

  async function describeArtifact(dir: string, name: string, producedBy: Artifact['producedBy']): Promise<Artifact | undefined> {
    try {
      const info = await stat(path.join(dir, name));
      if (!info.isFile()) return undefined;
      return { name, producedBy, createdAt: nowIso(), bytes: info.size };
    } catch {
      return undefined; // vanished between listing and stat
    }
  }

  /** Regular files in `dir` whose names are not in `known`, sorted by name. */
  async function newArtifacts(dir: string, known: ReadonlySet<string>, producedBy: Artifact['producedBy']): Promise<Artifact[]> {
    const names = (await readdir(dir)).filter((n) => !known.has(n)).sort();
    const found: Artifact[] = [];
    for (const name of names) {
      const artifact = await describeArtifact(dir, name, producedBy);
      if (artifact) found.push(artifact);
    }
    return found;
  }

  // ---- step completion -------------------------------------------------------

  async function finishStep(run: Run, rec: StepRecord, exitCode: number, lostSession: boolean, knownFailure?: StepRecord['failure']): Promise<void> {
    // Where the step ran: a relative cwd it reports resolves against it.
    const stepCwd = attemptCwd(rec);
    const inv: AgentInvocation = { ...stepFiles(store.stepDir(run.id, rec.index)), cwd: stepCwd };

    const errors: string[] = [];
    if (lostSession) errors.push('session ended before the step wrote an exit code');

    const adapter = adapterOf(rec);
    let output: string | undefined;
    try {
      output = rec.kind === 'script' ? await scripts.readLastMessage(inv) : await adapter?.readLastMessage(inv);
    } catch (err) {
      errors.push(`could not read last message: ${errorText(err)}`);
    }

    // The step's message becomes an artifact; any other new file in the directory is the step's too.
    const artifactsDir = store.artifactsDir(run.id);
    await mkdir(artifactsDir, { recursive: true });
    const producedBy = { stepIndex: rec.index, stepName: rec.stepName };
    const messageName = messageArtifactName(rec.index, rec.stepName);
    await writeFile(path.join(artifactsDir, messageName), output ?? '');
    const message = await describeArtifact(artifactsDir, messageName, producedBy);
    const known = new Set(run.current.artifacts.map((a) => a.name));
    known.add(messageName);
    const produced = await newArtifacts(artifactsDir, known, producedBy);

    if (adapter !== undefined && exitCode !== 0 && !lostSession) {
      try {
        const failure = knownFailure ?? await adapter.readFailure?.(inv);
        if (failure) {
          rec.failure = failure;
          errors.push(failure.message);
        }
      } catch (err) {
        errors.push(`could not read failure: ${errorText(err)}`);
      }
    }

    // An interrupted attempt cannot change variables or report a workflow outcome.
    const report = fsm.parseReport(rec.failure ? undefined : output, rec.protocol);
    const next = fsm.applyReport(run.current, report, stepCwd);
    const kept = run.current.artifacts.filter((a) => a.name !== messageName);
    run.current = { ...next, artifacts: [...kept, ...(message ? [message] : []), ...produced] };

    const observed = nowIso();
    rec.finishedAt = lostSession || rec.kind !== 'agent'
      ? observed
      : await exitTime(store.stepDir(run.id, rec.index), rec.startedAt, observed);
    rec.exitCode = exitCode;
    rec.status = exitCode === 0 ? 'succeeded' : 'failed';
    rec.report = report;
    if (message) rec.messageArtifact = messageName;
    rec.artifactsOut = produced.map((a) => a.name);
    if (errors.length) rec.error = errors.join('; ');
    await reportAttempt(run, rec, exitCode === 0 ? 'succeeded' : 'failed');
  }

  /**
   * What a finished record leads to: another attempt (retries.ts, planRetry), a request when it asked,
   * else its transition. Runs after every record of the tick has finished, in history order.
   */
  async function afterStep(run: Run, rec: StepRecord): Promise<void> {
    const plan = planRetry(run, rec, config, now());
    if (plan.kind === 'queue') {
      pushPending(run, plan.entry);
      return;
    }
    if (plan.kind === 'ask') {
      await raise(run, rec, quotaAsk(rec, plan.workedMs), 'quota');
      return;
    }
    if (plan.note) rec.error += plan.note;

    const exitCode = rec.exitCode ?? 1;
    const report = rec.report ?? { vars: {} };
    // A step that asks, calls or answers a call ends its turn without an outcome: its branch waits for
    // what comes back, its siblings go on.
    if (exitCode === 0 && report.call) {
      makeCall(run, rec, report.call, { id: randomUUID(), at: nowIso() });
      return;
    }
    if (exitCode === 0 && report.answer) {
      answerCall(run, rec, report.answer, nowIso());
      return;
    }
    if (exitCode === 0 && report.ask) {
      await raise(run, rec, report.ask);
      return;
    }
    const t = fsm.transition(run.workflow, rec.stepId, { exitCode, report });
    await follow(run, rec, t, t.kind === 'fail' && rec.failure ? `${t.reason}: ${rec.error}` : undefined);
  }

  async function raise(run: Run, rec: StepRecord, ask: Ask, purpose?: 'quota'): Promise<void> {
    const request = raiseRequest(run, rec, ask, { id: randomUUID(), at: nowIso(), purpose });
    if (!deps.reviews || request.to !== 'user') return;
    const previous = run.requests.find((r) => r.review?.threadId)?.review?.threadId;
    request.review = previous ? { replyTo: previous } : {};
    if (purpose === 'quota') return;
    try {
      await snapshotReview(run, request, store);
    } catch (err) {
      request.review.error = errorText(err);
    }
  }

  /**
   * Applies `rec`'s transition: next queues its targets (arrive), done ends only the branch, fail
   * fails the run with `failReason`, or the transition's own reason (failAt).
   */
  async function follow(run: Run, rec: StepRecord, t: Transition, failReason?: string): Promise<void> {
    if (t.kind === 'next') arrive(run, rec, t.targets);
    else if (t.kind === 'fail') await failAt(run, rec, failReason ?? t.reason);
  }

  const fatal = new WeakMap<Run, { reason: string; sources: StepRecord[] }>();

  async function failAt(run: Run, rec: StepRecord, reason: string): Promise<void> {
    if (rec.kind !== 'agent' && rec.kind !== 'script') return failRun(run, reason, { cause: rec });
    const found = fatal.get(run);
    if (found) found.sources.push(rec);
    else fatal.set(run, { reason, sources: [rec] });
  }

  async function failAtPoint(run: Run): Promise<void> {
    const found = fatal.get(run);
    if (found === undefined || TERMINAL.has(run.status)) return;
    await failRun(run, found.reason, { point: pointOf(run, found.sources), cause: found.sources[0] });
  }

  function pointOf(run: Run, sources: StepRecord[]): ResumePoint {
    const again = [...new Set([...sources, ...running(run)])].sort((a, b) => a.index - b.index);
    return structuredClone({
      pending: [...again.map((rec) => restartEntry(rec, 'fresh')), ...run.pending],
      joins: run.joins,
      reopen: run.requests.filter((request) => request.status === 'open').map((request) => request.id),
    });
  }

  /**
   * Queues each target of `rec`'s transition. A join target records the arrival on its incoming edge
   * and is queued once every incoming edge has one, with the arrived records in incoming-edge order.
   */
  function arrive(run: Run, rec: StepRecord, targets: { stepId: string; edgeId: string }[]): void {
    for (const { stepId, edgeId } of targets) {
      if (findStep(run, stepId).kind !== 'join') {
        pushPending(run, { stepId, from: rec.index });
        continue;
      }
      // Ids are user text ("__proto__", "constructor"): read own keys only, write with computed keys,
      // which define own properties instead of calling an inherited setter.
      const arrivals = { ...arrivalsAt(run, stepId), [edgeId]: rec.index };
      const incoming = run.workflow.edges.filter((e) => e.to === stepId);
      if (incoming.every((e) => Object.hasOwn(arrivals, e.id))) {
        pushPending(run, { stepId, from: rec.index, joined: incoming.map((e) => arrivals[e.id]) });
        delete run.joins[stepId];
      } else {
        run.joins = { ...run.joins, [stepId]: arrivals };
      }
    }
  }

  /** The arrivals recorded at join `joinId`: its own entry in run.joins, never an inherited property. */
  function arrivalsAt(run: Run, joinId: string): Record<string, number> {
    return Object.hasOwn(run.joins, joinId) ? run.joins[joinId] : {};
  }

  // ---- gateways ----------------------------------------------------------------

  /**
   * The join's message: per arrived record, in incoming-edge order, a heading with its name, index
   * and outcome, then its message text. A record without a message, or whose file is gone, has an
   * empty body. Written to <index>-<slug(join name)>.md and registered as the join's artifact.
   * Throws when the entry does not name one finished record per incoming edge, or the file cannot be
   * written or registered: the run fails with that reason.
   */
  async function writeJoinMessage(run: Run, rec: StepRecord, joined: number[] | undefined): Promise<void> {
    const incoming = run.workflow.edges.filter((e) => e.to === rec.stepId).length;
    const branches = (joined ?? []).map((index) => run.history[index]);
    if (!joined || joined.length !== incoming || branches.some((b) => b === undefined || b.status === 'running')) {
      throw new Error(`join "${rec.stepName}": its pending entry does not name one finished record per incoming edge (${JSON.stringify(joined ?? null)})`);
    }
    const artifactsDir = store.artifactsDir(run.id);
    const name = messageArtifactName(rec.index, rec.stepName);
    let message: Artifact | undefined;
    try {
      const parts = await Promise.all(
        branches.map(async (branch) => {
          const body = branch.messageArtifact ? await readOrEmpty(path.join(artifactsDir, branch.messageArtifact)) : '';
          return `## ${branch.stepName} (#${branch.index}, outcome ${branch.report?.outcome ?? 'none'})\n\n${body.trimEnd()}\n`;
        }),
      );
      await mkdir(artifactsDir, { recursive: true });
      await writeFile(path.join(artifactsDir, name), parts.join('\n'));
      message = await describeArtifact(artifactsDir, name, { stepIndex: rec.index, stepName: rec.stepName });
      if (!message) throw new Error('the written file is not a readable file');
    } catch (err) {
      throw new Error(`join "${rec.stepName}": could not write its message: ${errorText(err)}`);
    }
    rec.joined = [...joined];
    rec.messageArtifact = name;
    run.current = { ...run.current, artifacts: [...run.current.artifacts.filter((a) => a.name !== name), message] };
  }

  /**
   * A gateway fires at once: its record is succeeded, exit 0, started = finished, with no runner,
   * prompt, process or window. A join first writes its message. Then its transition is followed:
   * a split queues every branch, a join its one next step.
   */
  async function fireGateway(run: Run, entry: PendingStep, step: Step): Promise<void> {
    const at = nowIso();
    const rec: StepRecord = {
      index: run.history.length,
      stepId: step.id,
      stepName: step.name,
      kind: step.kind,
      ...(entry.from !== undefined ? { from: entry.from } : {}),
      context: structuredClone(run.current),
      protocol: fsm.protocolFor(run.workflow, step.id, store.artifactsDir(run.id)),
      startedAt: at,
      finishedAt: at,
      exitCode: 0,
      status: 'succeeded',
      report: { vars: {} },
      artifactsOut: [],
    };
    if (step.kind === 'join') await writeJoinMessage(run, rec, entry.joined);
    run.history.push(rec);
    takePending(run, entry);
    await follow(run, rec, fsm.transition(run.workflow, step.id, { exitCode: 0, report: rec.report! }));
  }

  async function toolViews(run: Run): Promise<{ views: ToolView[]; shown: ShownTool[] }> {
    const views: ToolView[] = [];
    const shown: ShownTool[] = [];
    for (const tool of callableTools(run)) {
      const left = `[engine] run ${run.id}: tool "${tool.name}" is left out of the tool list`;
      let workflow: Workflow | undefined;
      try {
        workflow = await store.workflows.get(tool.workflowId);
      } catch (err) {
        console.error(`${left}: could not read workflow ${tool.workflowId}: ${errorText(err)}`);
        continue;
      }
      if (!workflow) {
        console.error(`${left}: its workflow ${tool.workflowId} is gone`);
        continue;
      }
      views.push(toolView(tool, workflow));
      shown.push({ name: tool.name, workflowId: tool.workflowId, version: workflow.version });
    }
    return { views, shown };
  }

  function sameTools(before: ShownTool[] | undefined, shown: ShownTool[]): boolean {
    if (before === undefined) return false;
    const key = (t: ShownTool) => JSON.stringify([t.name, t.workflowId, t.version]);
    const [a, b] = [before.map(key).sort(), shown.map(key).sort()];
    return a.length === b.length && a.every((k, i) => k === b[i]);
  }

  async function withMessage(run: Run, call: Call, to: number | undefined, childId: string, outcome: ChildOutcome): Promise<CallResult> {
    const waiter = to === undefined ? undefined : run.history[to];
    if (!outcome.childMessage || !waiter) return outcome.result;
    const text = await readChildMessage(store, childId, outcome);
    const artifactsDir = store.artifactsDir(run.id);
    await mkdir(artifactsDir, { recursive: true });
    const registered = new Set(run.current.artifacts.map((a) => a.name));
    const name = await writeNewFile(artifactsDir, (attempt) => callResultName(waiter.index, call.tool, attempt), messageBody(text), registered);
    const message = await describeArtifact(artifactsDir, name, { stepIndex: waiter.index, stepName: waiter.stepName });
    if (!message) return outcome.result;
    run.current = { ...run.current, artifacts: [...run.current.artifacts.filter((a) => a.name !== name), message] };
    return { ...outcome.result, messageArtifact: name };
  }

  async function writeNewFile(dir: string, nameOf: (attempt: number) => string, text: string, registered: ReadonlySet<string>): Promise<string> {
    for (let attempt = 1; attempt <= 100; attempt++) {
      const name = nameOf(attempt);
      let file;
      try {
        file = await open(path.join(dir, name), 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const leftByCrashedTick = !registered.has(name) && (await readOrEmpty(path.join(dir, name))) === text;
        if (leftByCrashedTick) return name;
        continue;
      }
      try {
        await file.writeFile(text);
      } finally {
        await file.close();
      }
      return name;
    }
    throw new Error(`no free file name in ${dir} after 100 attempts at ${nameOf(1)}`);
  }

  /** `read` is the catalog, once it was read for this decision. Without it, a tool that needs it starts after it is read. */
  async function syncCalls(run: Run, read: CatalogRead | undefined): Promise<{ changed: boolean; needsCatalog: boolean }> {
    let changed = false;
    let needsCatalog = false;
    for (const call of run.calls ?? []) {
      if (TERMINAL.has(run.status)) break;
      if (call.status === 'ready' && call.childRunId !== undefined) {
        const outcome = childOutcome(await records.get(call.childRunId), call, nowIso());
        if (outcome && outcome.result.state !== 'ready') {
          const askedStep = call.answers.at(-1)?.stepIndex ?? call.stepIndex;
          endHold(call, await withMessage(run, call, askedStep, call.childRunId, outcome));
          changed = true;
        }
        continue;
      }
      if (call.status !== 'working') continue;
      if (call.childRunId === undefined) {
        if (run.pauseRequested) continue;
        const tool = findTool(run.context.tools, call.tool);
        if (!tool || call.workflowId === undefined) {
          deliver(run, call, failedResult(`no tool is called "${call.tool}" in this run's context`, nowIso()));
          changed = true;
          continue;
        }
        try {
          const child = await startChild(run, call, tool, read);
          if (child === 'needs the catalog') {
            needsCatalog = true;
            continue;
          }
          call.childRunId = child.id;
          changed = true;
        } catch (err) {
          if (!(err instanceof EngineError)) throw err;
          deliver(run, call, failedResult(`tool "${tool.name}" could not start: ${err.message}`, nowIso()));
          changed = true;
        }
        continue;
      }
      const child = await records.get(call.childRunId);
      const outcome = childOutcome(child, call, nowIso());
      if (!outcome) continue;
      deliver(run, call, await withMessage(run, call, call.waiter, call.childRunId, outcome));
      changed = true;
    }
    return { changed, needsCatalog };
  }

  async function syncCaller(run: Run): Promise<boolean> {
    const caller = activeCaller(run);
    if (!caller || TERMINAL.has(run.status)) return false;
    const action = callerAction(run, await records.get(caller.runId));
    if (!action) return false;
    if (action.kind === 'cancel') {
      await terminate(run, { kind: 'cancel', reason: action.reason });
      return true;
    }
    for (const { requestId, input } of action.answers) answerRequest(run, requestId, input, nowIso(), CALLER);
    return true;
  }

  // ---- step dispatch ---------------------------------------------------------

  function retrySourceOf(run: Run, entry: PendingStep): StepRecord | undefined {
    const { retry } = entry;
    if (retry === undefined) return undefined;
    const found: StepRecord | undefined = run.history[retry.stepIndex];
    const source = found?.stepId === entry.stepId ? found : undefined;
    if (isCapacityRetry(retry)) {
      if (source?.status !== 'failed' || source.failure?.kind !== 'capacity') throw new Error('pending retry does not name a failed capacity attempt');
      return source;
    }
    const executable = source?.kind === 'agent' || source?.kind === 'script';
    const ended = source?.status === 'failed' || (source?.status === 'succeeded' && failsRun(run, source));
    if (!source || !executable || !ended || (retry.kind === 'wait' && source.runner === undefined)) {
      throw new Error(`pending ${retry.kind} retry does not name an ended attempt of step ${entry.stepId}`);
    }
    return source;
  }

  function failsRun(run: Run, rec: StepRecord): boolean {
    const report = rec.report ?? { vars: {} };
    return !report.ask && !report.call && !report.answer && fsm.transition(run.workflow, rec.stepId, { exitCode: rec.exitCode ?? 0, report }).kind === 'fail';
  }

  function attemptPlan(run: Run, entry: PendingStep): AttemptPlan {
    const continuation = continuationOf(run, entry);
    const source = retrySourceOf(run, entry);
    const kind = entry.retry === undefined ? undefined : isCapacityRetry(entry.retry) ? 'capacity' : entry.retry.kind;
    const ranIn = source ?? continuation?.asking;
    if (kind !== 'fresh') return { continuation, kind, source, pinned: ranIn, ranIn };
    const chain = chainOf(run, source!);
    return { continuation, kind, source, ranIn, chain, origin: originOf(chain) };
  }

  function lookupKey(run: Run, index: number): string {
    const deferred = run.pending.some((e) => e.selection?.kind === 'waiting');
    return deferred ? freshKey(run, index) : `${run.id}/${index}`;
  }

  function freshKey(run: Run, index: number): string {
    return `${run.id}/${index}/${randomUUID()}`;
  }

  function retryLinkOf(retry: NonNullable<PendingStep['retry']>, source: StepRecord, resumed: boolean): RetryLink {
    if (!isCapacityRetry(retry)) return { kind: retry.kind, of: source.index, resumed };
    return { of: capacityLink(source.retry)?.of ?? source.index, attempt: retry.attempt, resumed };
  }

  /**
   * Starts the dispatch of `entry`: a gateway fires and a script is launched at once. An agent step first needs the catalog, then a
   * runner; the effect that gets the one it needs is returned, and the entry stays. `read` is the catalog, once it was read for this decision.
   */
  async function dispatch(run: Run, entry: PendingStep, read: CatalogRead | undefined, refused: ReadonlySet<string>): Promise<Effect | undefined> {
    if (run.history.length >= config.maxStepsPerRun) {
      await failRun(run, 'step limit reached');
      return undefined;
    }
    const next = findStep(run, entry.stepId);
    if (isGateway(next.kind)) {
      await fireGateway(run, entry, next);
      return undefined;
    }
    if (next.kind !== 'agent') {
      await launch(run, entry, await prepareDispatch(run, entry, NO_CATALOG), undefined);
      return undefined;
    }
    if (!read) return readCatalog(run.id, refused);
    const catalog = catalogOf(read);
    const { plan, step, index, context } = await prepareDispatch(run, entry, catalog);
    const sent = entry.selection?.kind === 'asking' ? entry.selection : undefined;
    const request = sent
      ? sent.request
      : runnerRequest(lookupKey(run, index), step, run.context, plan.pinned,
        plan.chain && blocksFor(plan.chain, now(), entry.selection?.kind === 'waiting'));
    entry.selection = { ...sent, kind: 'asking', request, context: structuredClone(context) };
    await save(run);
    return askForRunner(run.id, { index, stepName: step.name, request, catalog, assignmentId: sent?.assignmentId }, refused);
  }

  async function prepareDispatch(run: Run, entry: PendingStep, catalog: Catalog): Promise<Dispatch> {
    // An answer or tool result continues the step that asked for it.
    const plan = attemptPlan(run, entry);
    const context: RunContext = structuredClone(dispatchContext(run, entry));
    const step = stepToDispatch(run, entry, plan, context.vars, catalog);
    const index = run.history.length;
    const stepDir = store.stepDir(run.id, index);
    await mkdir(stepDir, { recursive: true });
    // A leftover exit file would make the new step look finished immediately.
    await rm(path.join(stepDir, 'exit'), { force: true });
    // A step with a directory of its own runs there; it never changes the run's cwd.
    const runCwd = runCwdOf(context);
    const ownCwd = ownCwdOf(step, runCwd, plan.ranIn);
    const cwd = ownCwd ?? runCwd;
    await assertDirectory(cwd, ownCwd === undefined ? undefined : step.name);
    return { plan, step, index, context, stepDir, cwd, ...(ownCwd !== undefined ? { ownCwd } : {}) };
  }

  /** What the record of an attempt keeps of the entry that led to it. */
  function linksOf(entry: PendingStep, { plan: { continuation, source }, ownCwd }: Dispatch, resumed: boolean): Pick<StepRecord, 'continues' | 'retry' | 'from' | 'cwd'> {
    return {
      ...(continuation ? { continues: continuesOf(continuation, resumed) } : {}),
      ...(entry.retry && source ? { retry: retryLinkOf(entry.retry, source, resumed) } : {}),
      ...(entry.from !== undefined ? { from: entry.from } : {}),
      ...(ownCwd !== undefined ? { cwd: ownCwd } : {}),
    };
  }

  // ---- the broker, asked without the lock ----------------------------------------

  function readCatalog(runId: string, refused: ReadonlySet<string>): Effect {
    return {
      key: `${runId}/catalog`,
      async perform() {
        const read: CatalogRead = await broker.catalog().then((catalog) => ({ catalog }), (error: unknown) => ({ error }));
        return () => decideOn(runId, (run) => callsAndDispatch(run, read, refused));
      },
    };
  }

  interface Lookup {
    index: number;
    stepName: string;
    request: RunnerRequest;
    /** What the request was checked against, and the runner is. */
    catalog: Catalog;
    /** The answer, when it came before and the entry kept it. Who drops the entry hands that one back. */
    assignmentId: string | undefined;
  }

  /** Sends a saved request. The broker's key is the effect's: the broker gives the same answer to it every time. */
  function askForRunner(runId: string, lookup: Lookup, refused: ReadonlySet<string>): Effect {
    return {
      key: lookup.request.key,
      async perform() {
        const answer = await lookUp(lookup);
        return () => takeAnswer(runId, lookup, answer, refused);
      },
    };
  }

  async function lookUp({ stepName, request, catalog }: Lookup): Promise<LookupAnswer> {
    let runner: Runner | undefined;
    try {
      const assignment = await requestRunner({ name: stepName }, request);
      if (assignment.kind === 'none') return assignment;
      runner = assignment.runner;
      return { kind: 'runner', runner, ...(await checkAssignedRunner(request, runner, catalog, broker)) };
    } catch (error) {
      return { kind: 'failed', error, ...(runner ? { runner } : {}) };
    }
  }

  /**
   * The answer goes to the entry that still holds its request. Meanwhile the run may have been paused: then the entry keeps its request
   * and which runner it got, and Resume sends it again for the same answer. When no entry holds it any more (Cancel, a failure), a
   * runner is handed back.
   */
  async function takeAnswer(runId: string, lookup: Lookup, answer: LookupAnswer, refused: ReadonlySet<string>): Promise<Effect[]> {
    let held = false;
    const due = await decideOn(runId, async (run) => {
      const entry = run.pending.find(({ selection }) => selection?.kind === 'asking' && selection.request.key === lookup.request.key);
      held = entry !== undefined;
      if (!entry) return NOTHING;
      if (!mayDispatch(run)) return { changed: keepAssignment(entry, answer), due: [] };
      const stillRefused = new Set(refused);
      await orFail(run, async () => {
        await settleLookup(run, entry, lookup, answer);
        if (entry.selection?.kind === 'waiting') stillRefused.add(JSON.stringify(entry));
      });
      return { changed: true, due: (await dispatchAndSettle(run, undefined, stillRefused)).due };
    });
    const assignmentId = answer.runner?.assignmentId;
    if (held || assignmentId === undefined || assignmentId === lookup.assignmentId) return due;
    // Another answer to the same key may have been first: then its attempt uses this assignment.
    const run = await records.get(runId);
    if (!run?.history.some((rec) => rec.runner?.assignmentId === assignmentId)) handBack(runId, lookup.index, assignmentId);
    return due;
  }

  /** The entry keeps which runner it got until a step starts with it: who drops the entry before that hands the runner back. */
  function keepAssignment({ selection }: PendingStep, { runner }: LookupAnswer): boolean {
    if (selection?.kind !== 'asking' || !runner || selection.assignmentId === runner.assignmentId) return false;
    selection.assignmentId = runner.assignmentId;
    return true;
  }

  async function settleLookup(run: Run, entry: PendingStep, { index, stepName, request, catalog }: Lookup, answer: LookupAnswer): Promise<void> {
    keepAssignment(entry, answer);
    if (answer.kind === 'failed') throw answer.error;
    if (answer.kind === 'runner') {
      if (answer.problems.length === 0) return launch(run, entry, await prepareDispatch(run, entry, catalog), answer.runner);
      sendReport(run.id, index, answer.runner.assignmentId, { status: 'failed', finishedAt: nowIso() });
      const misfit = `broker gave step "${stepName}" a runner that does not fit its request: ${answer.problems.join('; ')}`;
      if (!answer.blockedOnly) {
        takePending(run, entry);
        return failRun(run, misfit);
      }
      entry.selection = { kind: 'asking', request: { ...request, key: freshKey(run, index) }, context: structuredClone(dispatchContext(run, entry)) };
      return failRun(run, misfit, { point: pointOf(run, []) });
    }
    const prepared = await prepareDispatch(run, entry, catalog);
    const { step, context } = prepared;
    if (answer.retryAt !== undefined && waitsForRunner(run, step, entry, prepared.plan)) {
      entry.selection = { kind: 'waiting', notBefore: answer.retryAt, reason: answer.reason };
      return;
    }
    takePending(run, entry);
    const protocol = fsm.protocolFor(run.workflow, step.id, store.artifactsDir(run.id));
    await noRunner(run, { index, stepId: step.id, stepName: step.name, kind: step.kind, ...linksOf(entry, prepared, false), context, protocol }, answer.reason);
  }

  async function launch(run: Run, entry: PendingStep, prepared: Dispatch, runner: Runner | undefined): Promise<void> {
    const { plan, step, index, context, stepDir, cwd } = prepared;
    const { continuation, source } = plan;
    const artifactsDir = store.artifactsDir(run.id);
    await mkdir(artifactsDir, { recursive: true });

    const protocol = fsm.protocolFor(run.workflow, step.id, artifactsDir);
    const inv: AgentInvocation = { ...stepFiles(stepDir), cwd };
    const { views: tools, shown } = await toolViews(run);
    const calls = openCallViews(run);
    const env = {
      ...buildEnv(run, context, index, stepDir, cwd, artifactsDir),
      // The interactive claude driver reads it to stop pointing the model at ASK.
      ...(protocol.ask === false ? { WF_ASK: '0' } : {}),
      WF_TOOLS_JSON: JSON.stringify(tools),
      WF_CALLS_JSON: JSON.stringify(calls),
      ...(continuation ? continuationEnv(continuation) : {}),
    };
    const executor = executorFor(run);
    let prompt: Prompt | undefined;
    let resumed = false;
    let command: string;
    let sessionTools = shown;
    try {
      if (runner === undefined) {
        command = await scripts.command(inv, step.script);
      } else {
        const adapter = harnesses.get(runner.kind);
        if (plan.kind === 'fresh' && source?.failure?.kind !== 'usage_limit') command = adapter.command(inv, runner);
        else if (source) ({ command, resumed } = commandForSession(adapter, inv, runner, source));
        else if (continuation) ({ command, resumed } = continuationCommand(adapter, inv, runner, continuation));
        else command = adapter.command(inv, runner);
        const resumes = continuation !== undefined && !source && resumed;
        const toolsShown = resumes && sameTools(continuation.asking.tools, shown) ? undefined : tools;
        const keepsEarlierTools = resumes && !toolsShown?.length;
        if (keepsEarlierTools) sessionTools = continuation.asking.tools ?? shown;
        prompt = fsm.composePrompt({
          step: source ? stepForRetry(step, source) : step,
          project: { text: run.context.text, cwd },
          request: run.request,
          context,
          protocol,
          previous: previousOf(run, entry, source),
          // Retry prompts retain full context and any answer or tool result, even when resuming a session.
          ...(continuation ? { ...promptContinuation(continuation), resumed: resumes } : {}),
          ...(toolsShown !== undefined ? { tools: toolsShown } : {}),
          toolsCwd: run.context.cwd,
          calls,
          caller: activeCaller(run) !== undefined && protocol.ask !== false,
        });
        await writeFile(inv.promptFile, fsm.renderPrompt(prompt));
      }
      await executor.ensureSession(run.id, cwd);
    } catch (err) {
      if (runner === undefined) throw err;
      takePending(run, entry);
      sendReport(run.id, index, runner.assignmentId, { status: 'failed', finishedAt: nowIso() });
      await failRun(run, errorText(err));
      return;
    }

    const rec: StepRecord = {
      index,
      stepId: step.id,
      stepName: step.name,
      kind: step.kind,
      ...(runner ? { runner: runnerRecordOf(runner) } : {}),
      ...linksOf(entry, prepared, resumed),
      tools: sessionTools,
      context,
      protocol,
      ...(prompt ? { prompt } : {}),
      startedAt: nowIso(),
      status: 'running',
      artifactsOut: [],
    };
    run.history.push(rec);
    takePending(run, entry);
    // Persist before launching: after a crash a recorded-but-unstarted step is recoverable
    // (cancel), whereas an unrecorded-but-started one would be dispatched twice.
    await save(run);

    try {
      await executor.runStep({ runId: run.id, stepIndex: index, stepName: step.name, cwd, command, env, stepDir });
    } catch (err) {
      rec.status = 'failed';
      rec.finishedAt = nowIso();
      rec.error = `could not start step: ${errorText(err)}`;
      await reportAttempt(run, rec, 'failed');
      await failAt(run, rec, rec.error);
    }
  }

  function waitsForRunner(run: Run, step: Step, entry: PendingStep, plan: AttemptPlan): boolean {
    const switched = plan.kind === 'fresh' && plan.source?.failure?.kind === 'usage_limit' && !unansweredLimit(run, entry);
    if (plan.kind === 'wait' || switched) return true;
    if (plan.kind === 'capacity') return false;
    return fsm.transition(run.workflow, step.id, { exitCode: 1, report: { vars: {} } }).kind === 'fail';
  }

  /**
   * The broker has no runner for the step: the attempt is recorded as failed without starting a
   * process, then the run moves on as after any failed step (exit 1): the error edge when there is
   * one, else the run fails with the record's error. It is not a provider failure, so it is never
   * retried as one.
   */
  async function noRunner(
    run: Run,
    base: Pick<StepRecord, 'index' | 'stepId' | 'stepName' | 'kind' | 'continues' | 'retry' | 'from' | 'cwd' | 'context' | 'protocol'>,
    reason: string,
  ): Promise<void> {
    const at = nowIso();
    const rec: StepRecord = {
      ...base,
      startedAt: at,
      finishedAt: at,
      exitCode: 1,
      status: 'failed',
      artifactsOut: [],
      error: `no runner: ${reason}`,
    };
    run.history.push(rec);
    await follow(run, rec, fsm.transition(run.workflow, rec.stepId, { exitCode: 1, report: { vars: {} } }), rec.error);
  }

  // ---- tick ------------------------------------------------------------------

  async function advance(run: Run): Promise<Decided> {
    const finished = await finishRunning(run);
    for (const rec of finished) {
      if (TERMINAL.has(run.status)) break;
      await afterStep(run, rec);
    }
    // Starting a child saves the caller. Record a sibling's failure first so it survives a crash.
    if (fatal.has(run)) {
      await failAtPoint(run);
      return { changed: true, due: [] };
    }
    const synced = await syncCaller(run);
    const rest = await callsAndDispatch(run, undefined, new Set());
    return { changed: finished.length > 0 || synced || rest.changed, due: rest.due };
  }

  async function callsAndDispatch(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>): Promise<Decided> {
    const calls = await syncCalls(run, read);
    const rest = await dispatchAndSettle(run, read, refused);
    return {
      changed: calls.changed || rest.changed,
      due: calls.needsCatalog ? [readCatalog(run.id, refused), ...rest.due] : rest.due,
    };
  }

  async function dispatchAndSettle(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>): Promise<Decided> {
    const dispatched = await dispatchPending(run, read, refused);
    await failAtPoint(run);
    const settled = await settle(run);
    return { changed: dispatched.changed || settled, due: dispatched.due };
  }

  /** Finishes every running record that ended. The session is asked at most once, and only when a record has no exit file. */
  async function finishRunning(run: Run): Promise<StepRecord[]> {
    const finished: StepRecord[] = [];
    const executor = executorFor(run);
    let alive: boolean | 'unknown' | undefined;
    for (const rec of running(run)) {
      const stepDir = store.stepDir(run.id, rec.index);
      let exitCode = await executor.stepExit(stepDir);
      let lostSession = false;
      if (exitCode === undefined) {
        alive ??= await executor.isSessionAlive(run.id).catch((err) => {
          console.warn(`[engine] run ${run.id}: cannot check session, will retry: ${errorText(err)}`);
          return 'unknown' as const;
        });
        if (alive !== false) continue;
        // The step may have finished between the two checks.
        exitCode = await executor.stepExit(stepDir);
        if (exitCode === undefined) {
          exitCode = LOST_SESSION_EXIT_CODE;
          lostSession = true;
        }
      }
      await finishStep(run, rec, exitCode, lostSession);
      finished.push(rec);
    }
    return finished;
  }

  function mayDispatch(run: Run): boolean {
    return !TERMINAL.has(run.status) && !fatal.has(run) && !run.pauseRequested && running(run).length < config.maxParallel;
  }

  /**
   * Dispatches pending entries in order while the run goes on, no pause is requested and fewer than
   * config.maxParallel records run. A saved lookup goes first, and alone: its key names the next index, which no
   * other entry may take before the broker answered. An entry whose deadline is ahead (a capacity retry, a selection that
   * waits) is skipped, not waited on, and so is one in `refused`: an entry the broker
   * refused for now stays where it is and asks again on a later tick. Entries queued meanwhile (a
   * split's branches) are dispatched in the same pass.
   */
  async function dispatchPending(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>): Promise<Decided> {
    const reserved = run.pending.find((e) => e.selection?.kind === 'asking');
    if (reserved?.selection?.kind === 'asking' && effects.underWay(reserved.selection.request.key)) return NOTHING;
    let changed = false;
    while (mayDispatch(run)) {
      const entry = reserved ?? run.pending.find((e) => {
        const notBefore = notBeforeOf(e);
        return (notBefore === undefined || now() >= notBefore) && !refused.has(JSON.stringify(e));
      });
      if (!entry) break;
      const due = await orFail(run, () => dispatch(run, entry, read, refused));
      if (due) return { changed, due: [due] };
      changed = true;
    }
    return { changed, due: [] };
  }

  /** Runs a part of a dispatch. An error fails the run, with a recovery point that keeps the entry. */
  async function orFail<T>(run: Run, part: () => Promise<T>): Promise<T | undefined> {
    try {
      return await part();
    } catch (err) {
      if (TERMINAL.has(run.status) || pendingTermination(run)) throw err;
      await failRun(run, errorText(err), { point: pointOf(run, []) });
      return undefined;
    }
  }

  async function settle(run: Run): Promise<boolean> {
    if (TERMINAL.has(run.status)) return false;
    const before = run.status;
    const working = workingCalls(run);
    if (running(run).length > 0 || working.some((c) => c.childRunId !== undefined)) run.status = 'running';
    else if (run.pending.length > 0 || working.length > 0) run.status = run.pauseRequested ? 'paused' : 'running';
    else if (openRequestOf(run)) run.status = 'waiting';
    else if (Object.keys(run.joins).length === 0) endRun(run, 'done');
    else await failRun(run, stuckReason(run));
    return run.status !== before;
  }

  /** `stuck: join "<name>" waits for "<step>", ...`, one clause per waiting join in workflow order. */
  function stuckReason(run: Run): string {
    const clauses = run.workflow.steps
      .filter((step) => Object.hasOwn(run.joins, step.id))
      .map((join) => {
        const arrivals = arrivalsAt(run, join.id);
        const missing = run.workflow.edges
          .filter((e) => e.to === join.id && !Object.hasOwn(arrivals, e.id))
          .map((e) => `"${run.workflow.steps.find((s) => s.id === e.from)?.name ?? e.from}"`);
        return `join "${join.name}" waits for ${[...new Set(missing)].join(', ')}`;
      });
    return `stuck: ${clauses.join('; ')}`;
  }

  async function failFromError(run: Run, err: unknown): Promise<void> {
    const message = errorText(err);
    if (pendingTermination(run)) {
      console.error(`[engine] run ${run.id}: could not record failure in run.json, processes may still run: ${message}`);
      return;
    }
    try {
      if (TERMINAL.has(run.status)) await save(run);
      else await failRun(run, message);
    } catch (saveErr) {
      console.error(`[engine] run ${run.id}: could not record failure (${message}), processes may still run:`, saveErr);
    }
  }

  function ticks(run: Run): boolean {
    if (pendingTermination(run)) return true;
    if (run.status === 'running' || run.status === 'paused') return true;
    return run.status === 'waiting' && (activeCaller(run) !== undefined || openCalls(run).length > 0);
  }

  /** One decision on a run that goes on, under its lock: loads it, ends it if that was decided before, else applies `act` and saves. */
  async function decideOn(runId: string, act: (run: Run) => Promise<Decided>): Promise<Effect[]> {
    const run = await records.get(runId);
    if (!run || !ticks(run)) return [];
    // Leave an unverified legacy run untouched. The next tick can retry if its server returns.
    const adopted = await adoptLegacySession(run);
    announcedUpTo.set(run, run.requests.length);
    try {
      if (await terminate(run)) return [];
      const { changed, due } = await act(run);
      if ((changed || adopted) && run.status !== 'failed' && run.status !== 'cancelled') await save(run);
      return due;
    } catch (err) {
      await failFromError(run, err);
      return [];
    }
  }

  function announce(run: Run, request: Request): void {
    if (!config.onRequest || request.to === CALLER || request.status !== 'open') return;
    try {
      notify(config.onRequest, {
        WF_RUN_ID: run.id,
        WF_REQUEST_ID: request.id,
        WF_REQUEST_TITLE: request.title,
        WF_STEP_NAME: request.stepName,
        WF_WORKFLOW_NAME: run.workflow.name,
      });
    } catch (err) {
      console.error(`[engine] run ${run.id}: onRequest hook failed:`, err);
    }
  }

  let listing: Promise<Run[]> | undefined;

  /** Every run advances on its own. Resolves when all that this call started is done; what an earlier tick started is not waited for. */
  async function tick(): Promise<void> {
    let runs: Run[];
    try {
      listing ??= records.list().finally(() => { listing = undefined; });
      runs = await listing;
    } catch (err) {
      console.error('[engine] tick: could not list runs:', err);
      return;
    }
    await Promise.all(runs.filter(ticks).map(async ({ id }) => {
      try {
        await effects.advance(id, () => decideOn(id, advance));
      } catch (err) {
        console.error(`[engine] tick: run ${id}:`, err);
      }
    }));
  }

  // ---- public API --------------------------------------------------------------

  /** The broker's catalog for start; 503 when it cannot be read. */
  async function startCatalog(read: () => Promise<Catalog>): Promise<Catalog> {
    try {
      return await read();
    } catch (err) {
      throw new EngineError(503, `broker unavailable: ${errorText(err)}`);
    }
  }

  /** The values a run of `workflow` starts with. 400 when a value is invalid or makes a bound step invalid. */
  function startVariables(workflow: Workflow, given: Record<string, string>, catalog: Catalog): Vars {
    const { vars, problems } = runVariables(workflow.variables, given, catalog);
    if (problems.length) throw new EngineError(400, `run variables are invalid: ${problems.join(' ')}`, problems);
    const stepProblems = validateWorkflow(workflow, catalog, vars);
    if (stepProblems.length) {
      throw new EngineError(400, `run variables make the workflow invalid: ${stepProblems.join(' ')}`, stepProblems);
    }
    return vars;
  }

  async function createRun(
    workflow: Workflow,
    context: Context,
    init: { id: string; request: string; variables: Record<string, string>; parent?: CallerRef },
    readCatalog: () => Promise<Catalog>,
  ): Promise<Run> {
    const catalog = needsCatalog(workflow) ? await startCatalog(readCatalog) : NO_CATALOG;
    const problems = validateWorkflow(workflow, catalog);
    if (problems.length) {
      throw new EngineError(409, `workflow ${workflow.name} is invalid: ${problems.join(' ')}`, problems);
    }
    const variables = startVariables(workflow, init.variables, catalog);
    const contextProblems = validateWorkflow(workflow, catalog, variables, context);
    if (contextProblems.length) {
      throw new EngineError(409, `workflow ${workflow.name} cannot run in context ${context.name}: ${contextProblems.join(' ')}`, contextProblems);
    }
    const initial = workflow.initialStepId;
    if (!initial || !workflow.steps.some((s) => s.id === initial)) {
      throw new EngineError(409, `workflow ${workflow.name} has no initial step`);
    }
    const at = nowIso();
    const run: Run = {
      id: init.id,
      ...(defaultExecutor.namespace ? { sessionNamespace: defaultExecutor.namespace.name } : {}),
      workflowId: workflow.id,
      workflow: structuredClone(workflow),
      contextId: context.id,
      context: structuredClone(context),
      request: init.request,
      variables,
      current: { vars: { [RESERVED_VARS.cwd]: context.cwd, ...variables }, artifacts: [] },
      status: 'running',
      pending: [{ stepId: initial }],
      joins: {},
      pauseRequested: false,
      history: [],
      requests: [],
      ...(init.parent ? { parent: structuredClone(init.parent) } : {}),
      createdAt: at,
      updatedAt: at,
    };
    await store.runs.put(run);
    return run;
  }

  async function start(opts: StartRunOptions): Promise<Run> {
    const workflow = await store.workflows.get(opts.workflowId);
    if (!workflow) throw new EngineError(404, `workflow ${opts.workflowId} not found`);
    const context = await store.contexts.get(opts.contextId);
    if (!context) throw new EngineError(404, `context ${opts.contextId} not found`);
    return createRun(workflow, context, { id: randomUUID(), request: opts.request ?? '', variables: opts.variables ?? {} }, () => broker.catalog());
  }

  async function startChild(caller: Run, call: Call, tool: Tool, read: CatalogRead | undefined): Promise<Run | 'needs the catalog'> {
    await save(caller);
    const existing = await records.get(call.id);
    if (existing) return existing;
    let workflow: Workflow | undefined;
    try {
      workflow = await store.workflows.get(tool.workflowId);
    } catch (err) {
      throw new EngineError(409, `could not read workflow ${tool.workflowId}: ${errorText(err)}`);
    }
    if (!workflow) throw new EngineError(404, `workflow ${tool.workflowId} not found`);
    const seen = lastShownTool(caller.history, call.stepIndex, tool);
    if (seen && seen.version !== workflow.version) {
      throw new EngineError(
        409,
        `its workflow changed after the step was shown it (version ${seen.version}, now ${workflow.version}); the step sees the current listing when it continues`,
      );
    }
    if (needsCatalog(workflow) && !read) return 'needs the catalog';
    return createRun(workflow, caller.context, {
      id: call.id,
      request: '',
      variables: { ...tool.fixed, ...call.input },
      parent: { runId: caller.id, callId: call.id, tool: tool.name, chain: lineage(caller) },
    }, async () => catalogOf(read!));
  }

  function pause(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      await terminate(run);
      if (run.status === 'waiting') throw new EngineError(409, 'cannot pause a waiting run: answer the open request');
      if (run.status !== 'running') throw new EngineError(409, `cannot pause a ${run.status} run`);
      if (!run.pauseRequested) {
        run.pauseRequested = true;
        await save(run);
      }
      return run;
    });
  }

  function resume(runId: string, opts: { expectedUpdatedAt?: string } = {}): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      await terminate(run);
      if (opts.expectedUpdatedAt !== undefined && opts.expectedUpdatedAt !== run.updatedAt) {
        throw new EngineError(409, `run ${runId} changed since the version you saw (${opts.expectedUpdatedAt}, now ${run.updatedAt}): look at it again`);
      }
      if (run.status === 'failed' && opts.expectedUpdatedAt === undefined) {
        throw new EngineError(409, `run ${runId} has failed: look at it again and send the version you saw (expectedUpdatedAt) to resume it`);
      }
      if (run.status === 'failed') return recover(run);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot resume a ${run.status} run`);
      if (run.status === 'waiting') throw new EngineError(409, 'cannot resume a waiting run: answer the open request');
      if (run.status === 'running' && !run.pauseRequested) return run;
      run.pauseRequested = false;
      run.status = 'running';
      await save(run);
      return run;
    });
  }

  async function recover(run: Run): Promise<Run> {
    const refuse = (why: string) => new EngineError(409, `cannot resume this failed run: ${why}`);
    const plan = resumePlan(run);
    if (!plan.ok) throw refuse(plan.reason);
    if (run.history.length >= config.maxStepsPerRun) throw refuse(`it has used its ${config.maxStepsPerRun} steps`);
    let alive: boolean;
    try {
      await adoptLegacySession(run);
      alive = await executorFor(run).isSessionAlive(run.id);
    } catch (err) {
      throw refuse(`cannot verify that its session ended: ${errorText(err)}`);
    }
    if (alive) throw refuse('its session is still alive, so a step may still run');
    // Freeze the call's result before reissuing questions or clearing the failure. The caller
    // can read it on either side of this save, and the resumed run answers to the user.
    if (run.parent) run.parent.returned ??= await freezeFailedOutcome(store, run);
    const tail = run.history.at(-1)!;
    const limit = plan.legacy ? await unclassifiedLimit(run, tail) : undefined;
    if (limit) tail.failure = limit;
    if (plan.legacy) upgradeLegacyReleases(run);
    const questions: [StepRecord, Ask][] = [];
    const pending = plan.pending.filter((entry) => {
      const source = resumeMayAsk(run, entry);
      if (!source) return true;
      const next = planRetry(run, source, config, now());
      if (next.kind !== 'ask') return true;
      questions.push([source, quotaAsk(source, next.workedMs)]);
      return false;
    });
    const before = run.requests.length;
    for (const id of plan.reopen) await reissue(run, id);
    for (const [source, question] of questions) await raise(run, source, question, 'quota');
    run.pending = pending;
    run.joins = plan.joins;
    run.pauseRequested = false;
    run.status = pending.length > 0 ? 'running' : 'waiting';
    delete run.error;
    delete run.failedStep;
    delete run.resumePoint;
    await save(run);
    for (const request of run.requests.slice(before)) announce(run, request);
    return run;
  }

  async function unclassifiedLimit(run: Run, rec: StepRecord, exit = rec.exitCode): Promise<StepRecord['failure']> {
    if (rec.failure !== undefined || exit === undefined || exit === 0 || exit === LOST_SESSION_EXIT_CODE) return undefined;
    try {
      const failure = await adapterOf(rec)?.readFailure?.(invocationOf(run, rec));
      return failure?.kind === 'usage_limit' ? failure : undefined;
    } catch {
      return undefined;
    }
  }

  async function reissue(run: Run, id: string): Promise<void> {
    const { title, options, questions, document, to, purpose, stepIndex } = run.requests.find((r) => r.id === id)!;
    const ask: Ask = { title, options: [...options], to, ...(questions ? { questions: structuredClone(questions) } : {}), ...(document !== undefined ? { document } : {}) };
    await raise(run, run.history[stepIndex], ask, purpose);
  }

  function cancel(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      await terminate(run);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot cancel a ${run.status} run`);
      await terminate(run, { kind: 'cancel' });
      return run;
    });
  }

  async function decide(run: Run, requestId: string, input: AnswerInput): Promise<void> {
    const request = answerRequest(run, requestId, input, nowIso());
    if (!isQuotaStop(request)) return;
    run.status = 'running';
    run.pauseRequested = true;
    await save(run);
    await terminate(run);
  }

  // ---- requests ----------------------------------------------------------------

  /** Runs `fn` on the run that holds request `requestId`, under that run's lock, and saves it. 404 when no run has it. */
  async function withRequestRun(requestId: string, fn: (run: Run) => void | Promise<void>): Promise<Run> {
    const holder = (await records.list()).find((r) => r.requests.some((q) => q.id === requestId));
    if (!holder) throw new EngineError(404, `request ${requestId} not found`);
    return withLock(holder.id, async () => {
      const run = await loadRun(holder.id);
      if (pendingTermination(run)?.kind === 'cancel') await terminate(run);
      await fn(run);
      if (!TERMINAL.has(run.status)) await save(run);
      return run;
    });
  }

  async function syncRunReviews(run: Run, inbox: ReviewInbox): Promise<void> {
    for (const request of run.requests) {
      if (request.to !== 'user' || request.review?.settled ||
          (request.status !== 'open' && !request.review)) continue;
      let input: AnswerInput | undefined;
      const before = JSON.stringify(request.review);
      try {
        input = await syncReview(run, request, store, inbox);
        delete request.review!.error;
      } catch (err) {
        (request.review ??= {}).error = errorText(err);
      }
      if (!input && before === JSON.stringify(request.review)) continue;
      // The CLI runs outside the lock. A direct Rails answer or cancellation can win meanwhile.
      await withLock(run.id, async () => {
        const live = await loadRun(run.id);
        if (pendingTermination(live)?.kind === 'cancel') await terminate(live);
        const target = live.requests.find((r) => r.id === request.id)!;
        target.review = request.review;
        if (input && target.status === 'open') {
          target.review!.settled = true;
          await decide(live, target.id, input);
          if (TERMINAL.has(live.status)) return;
        }
        await save(live);
      });
    }
  }

  // Separate from engine ticks: a slow or unavailable Inbox must not delay unrelated steps.
  let reviewPass: Promise<void> | undefined;
  async function syncReviews(): Promise<void> {
    const inbox = deps.reviews;
    if (!inbox) return;
    reviewPass ??= records.list().then(async (runs) => {
      for (const run of runs) {
        try {
          await syncRunReviews(run, inbox);
        } catch (err) {
          console.error(`[plannotator] could not sync run ${run.id}:`, err);
        }
      }
    }).finally(() => { reviewPass = undefined; });
    await reviewPass;
  }

  function answer(requestId: string, input: AnswerInput): Promise<Run> {
    return withRequestRun(requestId, (run) => decide(run, requestId, input));
  }

  function decline(requestId: string): Promise<Run> {
    return withRequestRun(requestId, async (run) => {
      const request = declineRequest(run, requestId);
      await failRun(run, `request declined: ${request.title}`);
    });
  }

  function summaryOf(run: Run, request: Request, top: Run | undefined): RequestSummary {
    const messageArtifact = run.history[request.stepIndex]?.messageArtifact;
    return {
      request,
      workflowName: run.workflow.name,
      contextName: run.context.name,
      runStatus: run.status,
      ...(messageArtifact !== undefined ? { messageArtifact } : {}),
      ...(top ? { topRun: { id: top.id, workflowName: top.workflow.name } } : {}),
    };
  }

  function topRunOf(run: Run, byId: Map<string, Run>): Run | undefined {
    let top = run;
    const seen = new Set([run.id]);
    for (let ref = activeCaller(top); ref && !seen.has(ref.runId); ref = activeCaller(top)) {
      const parent = byId.get(ref.runId);
      if (!parent) break;
      seen.add(ref.runId);
      top = parent;
    }
    return top === run ? undefined : top;
  }

  async function requests(status: RequestStatusFilter): Promise<RequestSummary[]> {
    if (!REQUEST_STATUS_FILTERS.includes(status)) {
      throw new EngineError(400, `unknown request status "${status}" (expected one of: ${REQUEST_STATUS_FILTERS.join(', ')})`);
    }
    const runs = await records.list();
    const byId = new Map(runs.map((r) => [r.id, r]));
    const summaries: RequestSummary[] = [];
    for (const run of runs) {
      for (const request of run.requests) {
        if (request.to === CALLER) continue;
        if (status === 'all' || request.status === status) summaries.push(summaryOf(run, request, topRunOf(run, byId)));
      }
    }
    return summaries.sort((a, b) => b.request.createdAt.localeCompare(a.request.createdAt));
  }

  async function recordAt(runId: string, index: number): Promise<StepRecord> {
    const run = await loadRun(runId);
    const rec = Number.isInteger(index) ? run.history.find((r) => r.index === index) : undefined;
    if (!rec) throw new EngineError(404, `run ${runId} has no step ${index}`);
    return rec;
  }

  async function stepLog(runId: string, index: number, tailBytes?: number): Promise<string> {
    await recordAt(runId, index);
    return readTail(stepFiles(store.stepDir(runId, index)).logFile, tailSize(tailBytes, DEFAULT_LOG_TAIL_BYTES));
  }

  async function stepPrompt(runId: string, index: number): Promise<string> {
    const rec = await recordAt(runId, index);
    if (rec.kind !== 'agent') throw new EngineError(404, `step ${index} of run ${runId} is a ${rec.kind} step and has no prompt`);
    try {
      return await readFile(stepFiles(store.stepDir(runId, index)).promptFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // The file is gone (or never written by this version): render the stored prompt.
    if (rec.prompt) return fsm.renderPrompt(rec.prompt);
    throw new EngineError(404, `step ${index} of run ${runId} has no prompt`);
  }

  async function artifact(runId: string, name: string, tailBytes?: number): Promise<string> {
    const run = await loadRun(runId);
    // Only registered names are served, so `name` can never escape the artifacts directory.
    if (!run.current.artifacts.some((a) => a.name === name)) {
      throw new EngineError(404, `run ${runId} has no artifact ${name}`);
    }
    return readTail(path.join(store.artifactsDir(runId), name), tailSize(tailBytes, DEFAULT_ARTIFACT_TAIL_BYTES));
  }

  function attachCommand(runId: string, sessionNamespace?: string): string {
    return executorFor({ sessionNamespace }).attachCommand(runId);
  }

  return { start, pause, resume, cancel, answer, decline, requests, tick, syncReviews, stepLog, stepPrompt, artifact, attachCommand };
}
