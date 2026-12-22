// Engine (RunService): owns run lifecycle. tick() advances every active run one boundary
// at a time; start/pause/resume/cancel/confirmEnded and answer/decline are the only other mutations. All
// mutations of one run are serialized through a per-run lock so a tick never overwrites an API change.
// Different runs advance side by side. The broker is asked without the lock (effects.ts): the question is saved first, and
// the answer finds the run as it is by then.
// The rules of a run that asks live in requests.ts, the rules of a step that calls a tool in calls.ts,
// and how an answered, called-back or retried step runs again in continuation.ts; this module
// orchestrates them with the store, the broker, the harness adapters and the workload ports. Every agent
// step asks the broker for a runner; every attempt that ran (or was
// assigned) is reported back to it, best effort.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Attempt, LaunchAnswer, Lifecycle, Observation } from '../shared/attempt';
import type { AnswerInput, ConfirmEndedInput, RequestStatusFilter, RequestSummary } from '../shared/api';
import { REQUEST_STATUS_FILTERS } from '../shared/api';
import type { Assignment, AttemptReport, Catalog, Runner, RunnerRequest, TokenUsage } from '../shared/broker';
import { activeCaller, callableTools, findTool, lineage, openCallViews, toolView, workingCalls } from '../shared/calls';
import { attemptCwd, dispatchContext, endingOf, isQuotaStop, resumeMayAsk, resumePlan, unansweredLimit } from '../shared/recovery';
import { RESERVED_VARS } from '../shared/types';
import type {
  AgentFailure,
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
import { answerCall, callerAction, childOutcome, deliver, endHold, failedResult, freezeFailedOutcome, readChildMessage, lastShownTool, makeCall, releaseCalls, type ChildOutcome } from './calls';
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
import { attestEnded, authorizeAttempt, dueEffects, launchAnswered, mayReplay, observeAttempt, type Effect as AttemptEffect } from './domain/attempt';
import { adoptEnding, closeLate, completeEnding, decideEnding, goesOn, isOver, running, spoilResume, stoppedText, TERMINAL } from './domain/ending';
import { isClosable } from './domain/close';
import { adoptLegacyWork, alreadyRetried, awaitingSource, hasSavedReplay } from './domain/legacy';
import { createEffects, type Effect } from './effects';
import { EngineError } from './errors';
import { messageBody, resolveCwd } from './fsm';
import { snapshotReview, syncReview, type ReviewInbox } from './plannotator';
import { runDetached } from './hooks';
import { createLocks, type Lock } from './locks';
import { createReports, type Departure } from './reports';
import { terminationRecords } from './termination';
import type { RunIndex } from './runIndex';
import { callResultName, messageArtifactName, stepLabel } from './names';
import type {
  AgentInvocation,
  AppConfig,
  AttemptRef,
  BrokerClient,
  Fsm,
  HarnessAdapter,
  HarnessAdapters,
  LegacyWorkload,
  PromptInput,
  RunService,
  ScriptRunner,
  StartRunOptions,
  Store,
  TerminalPlan,
  Transition,
  WorkloadPort,
} from './interfaces';
import { answerRequest, CALLER, declineRequest, openRequestOf, quotaAsk, raiseRequest } from './requests';
import { blocksFor, capacityLink, chainOf, firstAttemptOf, isCapacityRetry, notBeforeOf, originOf, planRetry, restartEntry, stepForRetry } from './retries';

export interface EngineDeps {
  store: Store;
  broker: BrokerClient;
  harnesses: HarnessAdapters;
  scripts: ScriptRunner;
  workload: WorkloadPort;
  /** The name of the terminal server's socket for new runs. A run keeps the one it was started with. */
  terminalSocket: string;
  /** Only for steps that were started before attempts had a supervisor. */
  legacy: LegacyWorkload;
  /** Told when a launch of the run was answered, so that its terminal can be looked at (terminal/access.ts). Must not throw or wait. */
  terminalOpened?: (runId: string) => void;
  fsm: Fsm;
  config: AppConfig;
  /** Fires config.onRequest (fire and forget). Defaults to runDetached; tests pass a fake. */
  reviews?: ReviewInbox;
  notify?: (command: string, env: Record<string, string>) => void;
  /** The clock for every time the engine writes or compares: attempt times and deadlines. Tests advance it without sleeping. */
  now?: () => number;
  /** The per-run serialization of decisions. Defaults to createLocks(); tests pass one that shows who holds it. */
  locks?: Lock;
}

export { EngineError };

export const DEFAULT_LOG_TAIL_BYTES = 20_000;
export const DEFAULT_ARTIFACT_TAIL_BYTES = 1_000_000;
/** How long Cancel, and an answer that ends a run, wait for its steps to stop before they return the run as it is. */
export const STOP_WAIT_MS = 2_500;
const STOP_POLL_MS = 100;
/** How often a provider log that cannot be read is read in one decision, and how long Rails waits between those reads. */
const PROVIDER_READS = 3;
const PROVIDER_READ_GAP_MS = 50;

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

/** The diagnostic of a provider log that could not be read: the step is taken as an exit without a provider failure. */
function unreadableText({ why }: { why: string }): string {
  return `could not read the provider's failure, so the step is taken as an exit without one: ${why}`;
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

/**
 * One tick, or one wait of a control, for one run. It makes several decisions, each on what the one before asked for. `asked`: what
 * was asked for an attempt, each thing once. `looked`: the running steps were looked at, so only what follows from that is still due.
 */
interface Pass { asked: Set<string>; looked: boolean }
const newPass = (): Pass => ({ asked: new Set(), looked: false });

/** How a record's work ended. `at` is missing when only the time of the look is known. */
type Over =
  | { kind: 'exited'; code: number; at?: string; stopped: boolean | 'unresolved' }
  | { kind: 'lost'; why: string }
  | { kind: 'never-started'; why: string };

interface Finished { rec: StepRecord; over: Over }

/**
 * What the provider's log says of an attempt that exited nonzero: the failure it classified, or none (`failure` undefined). A log that
 * cannot be read is not a log without a failure: `unreadable` says why, and proves no refusal.
 */
type ProviderEvidence = { kind: 'read'; failure: AgentFailure | undefined } | { kind: 'unreadable'; why: string };

const NO_PROVIDER_FAILURE: ProviderEvidence = { kind: 'read', failure: undefined };

const LOST_TEXT: Record<'reboot' | 'released' | 'no-process' | 'operator', string> = {
  reboot: 'the Mac was restarted while it ran',
  released: 'its main command is gone',
  'no-process': 'no process of it can be found',
  operator: 'you confirmed that it ended',
};

function overOf({ lifecycle, host }: Attempt): Over | undefined {
  if (lifecycle.kind !== 'ended') return undefined;
  const { end, at } = lifecycle;
  if (end.kind === 'exited') return { kind: 'exited', code: end.code, at, stopped: end.stopped };
  if (end.kind === 'never-started') return end;
  const unseen = end.evidence === 'reboot' ? '' : '. Something that it started can still run where Rails cannot see it: make sure that this has ended';
  return { kind: 'lost', why: `lost: this step ended without a result, because ${LOST_TEXT[end.evidence]}${unseen}${unseen ? ', and' : '. Make sure'} that its work may be repeated before you ${host === 'legacy' ? 'start a new run' : 'resume'}` };
}

/** What the broker hears of work that ended while its run ended: how it ended, when it ended by itself; else that it was cancelled. */
function endedBy(over: Over): AttemptReport['status'] {
  if (over.kind !== 'exited' || over.stopped !== false) return 'cancelled';
  return over.code === 0 ? 'succeeded' : 'failed';
}

/** Thrown when an ending could not be saved. What to do about that was done already. */
class EndingNotSaved extends Error {}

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
  const { store, broker, harnesses, scripts, workload, terminalSocket, fsm, config } = deps;
  const notify = deps.notify ?? runDetached;
  const now = deps.now ?? Date.now;
  const nowIso = (): string => new Date(now()).toISOString();

  // ---- per-run serialization ------------------------------------------------

  const withLock = deps.locks ?? createLocks();
  const effects = createEffects(withLock);
  const records = terminationRecords(store);
  const reports = createReports(broker);

  const { legacy } = deps;

  async function loadRun(runId: string): Promise<Run> {
    const run = await records.get(runId);
    if (!run) throw new EngineError(404, `run ${runId} not found`);
    return run;
  }

  const announcedUpTo = new WeakMap<Run, number>();
  /**
   * What the decisions on a run tell the broker, in the order they were decided, until one of them is kept: a report of how an attempt
   * ended, or an assignment handed back. A decision that is not kept tells nothing. It is made again from what was kept, with its reports.
   */
  const outbox = new WeakMap<Run, { assignmentId: string; report: AttemptReport; about: string }[]>();

  /**
   * Sends what the decisions kept so far told, without waiting for it. Only after they are on disk, and only once the decision has let
   * go of the run: a broker that is slow to take a connection holds up nothing. Each report takes its place among its assignment's now.
   */
  function sendKept(run: Run): void {
    for (const { assignmentId, report, about } of outbox.get(run) ?? []) reports.send(assignmentId, report, about, outsideLockOf(run.id));
    outbox.delete(run);
  }

  /** Lets a report leave once the decision on run `runId` that is under way, if any, is done. */
  function outsideLockOf(runId: string): Departure {
    return (go) => withLock.afterRelease(runId, go);
  }

  /** Saves a decision on a run, then makes known outside what it settled: after the write that succeeds, also when an earlier one was rejected. */
  async function save(run: Run): Promise<void> {
    const before = Date.parse(run.updatedAt);
    await records.put(run, now() > before ? nowIso() : new Date(before + 1).toISOString());
    sendKept(run);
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
    if (hasSavedReplay(run, rec)) return; // The old engine already closed this assignment.
    const runner = rec.kind === 'agent' ? rec.runner : undefined;
    if (runner === undefined) return;
    try {
      await readSessionAndTokens(run, rec);
    } catch {
      // Token counts are optional: a log that cannot be read only means none are reported.
    }
    stageReport(run, rec.index, runner.assignmentId, {
      status,
      ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
      ...(rec.failure !== undefined ? { failure: { kind: rec.failure.kind, message: rec.failure.message } } : {}),
      ...(rec.tokens !== undefined ? { tokens: { ...rec.tokens } } : {}),
      finishedAt: rec.finishedAt ?? nowIso(),
    });
  }

  /** Tells the broker `report` once the decision that makes it is kept (save). */
  function stageReport(run: Run, index: number, assignmentId: string, report: AttemptReport): void {
    outbox.set(run, [...(outbox.get(run) ?? []), { assignmentId, report, about: `run ${run.id}: report for step ${index}` }]);
  }

  /** Hands back a runner that no kept decision uses. Not staged: the saved run is what showed that. */
  function handBack(runId: string, index: number, assignmentId: string): void {
    reports.send(assignmentId, { status: 'cancelled', finishedAt: nowIso() }, `run ${runId}: report for step ${index}`, outsideLockOf(runId));
  }

  /**
   * Lets go of the assignments of the entries that a run drops when it ends: no step will use them, and the save of that end hands them
   * back. The recovery point forgets them too, so that they are handed back once. Resume asks with the same key, and the broker gives the same runner.
   */
  function releaseAssignments(run: Run): void {
    for (const entry of run.pending) releaseSelection(run, entry);
    for (const { selection } of run.resumePoint?.pending ?? []) if (selection?.kind === 'asking') delete selection.assignmentId;
  }

  function releaseSelection(run: Run, { selection }: PendingStep): void {
    if (selection?.kind === 'asking' && selection.assignmentId !== undefined) {
      stageReport(run, run.history.length, selection.assignmentId, { status: 'cancelled', finishedAt: nowIso() });
    }
  }

  /** Decides that the run fails, unless its end is decided already. Nothing is stopped before this is saved. */
  async function failRun(run: Run, reason: string, { point, cause }: { point?: ResumePoint; cause?: StepRecord } = {}): Promise<void> {
    fatal.delete(run);
    adoptLegacyWork(run);
    decideEnding(run, { kind: 'failure', reason, ...(point ? { point } : {}), ...(cause ? { failedStep: cause.index } : {}) }, now());
    await continueEnding(run, []);
  }

  /** The same for a cancel. */
  async function cancelRun(run: Run, reason?: string): Promise<void> {
    fatal.delete(run);
    adoptLegacyWork(run);
    decideEnding(run, { kind: 'cancel', ...(reason === undefined ? {} : { reason }) }, now());
    await continueEnding(run, []);
  }

  /** Takes in what ended since, and ends the run once nothing of it runs. Whether the run changed. */
  async function continueEnding(run: Run, ended: Finished[]): Promise<boolean> {
    const adopted = adoptEnding(run, now());
    const ending = endingOf(run);
    if (!ending) return false;
    // Also an attempt whose end was read before, but could not be taken into the run.
    const known = running(run).flatMap((rec) => {
      const over = ended.find((e) => e.rec === rec)?.over ?? (rec.attempt && overOf(rec.attempt));
      return over ? [{ rec, over }] : [];
    });
    // Earlier retries already took their transitions and closed their assignments.
    for (const result of known) if (alreadyRetried(run, result.rec)) recordLegacyEnd(result);
    const current = known.filter(({ rec }) => rec.status === 'running');
    if (ending.kind === 'failure' && run.resumePoint && current.length > 0) {
      try {
        await finishLate(run, run.resumePoint, current);
      } catch (err) {
        fatal.delete(run);
        spoilResume(run, errorText(err));
      }
      closeLate(run, now());
    }
    // The rest takes no transition and no retry. What is known of how its work ended is kept all the same: the real exit, and the
    // provider's failure, whoever ended it.
    const stopped = known.filter(({ rec }) => rec.status === 'running');
    for (const { rec, over } of stopped) {
      rec.status = 'failed';
      rec.finishedAt = (over.kind === 'exited' ? over.at : undefined) ?? nowIso();
      rec.error = stoppedText(ending);
      if (over.kind !== 'exited') continue;
      rec.exitCode = over.code;
      const evidence = await providerEvidence(run, rec, over.code);
      if (evidence.kind === 'unreadable') rec.error += `; ${unreadableText(evidence)}`;
      else if (evidence.failure) rec.failure = evidence.failure;
    }
    await Promise.all(stopped.map(({ rec, over }) => reportAttempt(run, rec, endedBy(over))));
    if (running(run).length > 0) return adopted || known.length > 0;
    releaseAssignments(run);
    completeEnding(run, now());
    if (run.status === 'failed') {
      const marked = run.history.filter((rec) => rec.error?.startsWith(stoppedText(ending))).length;
      console.error(`[engine] run ${run.id}: run failed: ${run.error}${marked > 0 ? `; marked ${marked} running step(s) failed` : ''}`);
    }
    return true;
  }

  /** Saves a decided or finished ending. One more try, and then, for a failure, the fallback record: nothing is stopped that is not saved. */
  async function saveEnding(run: Run): Promise<void> {
    try {
      await save(run);
      return;
    } catch {
      // The same decision again before switching to the fallback.
    }
    try {
      await save(run);
    } catch (err) {
      if (endingOf(run)?.kind !== 'failure') throw new EndingNotSaved(errorText(err));
      await records.defer(run);
      // The next decision goes on from this record, so it does not tell again what this one told.
      sendKept(run);
      throw new EndingNotSaved(`saved a fallback failure record after two rejected writes (${errorText(err)}). Cleanup will retry`);
    }
  }

  /**
   * Applies the steps that did their work before the stop reached them, in place of a fresh attempt of them. An exit 0 counts unless
   * Rails had sent a stop before it. Another exit alone may be the stop: only a provider's refusal proves that the login is spent, or
   * that the model was busy. Those take the path of an ordinary end (afterStep): a busy model gets its capacity retry, pinned and delayed,
   * and only a spent series takes the step's transition.
   */
  async function finishLate(run: Run, point: ResumePoint, ended: Finished[]): Promise<void> {
    const late: StepRecord[] = [];
    const queued = run.pending.length;
    for (const { rec, over } of ended) {
      if (over.kind !== 'exited') continue;
      const evidence = await providerEvidence(run, rec, over.code);
      const failure = evidence.kind === 'read' ? evidence.failure : undefined;
      const succeeded = over.code === 0 && over.stopped === false;
      // A provider failure takes the path it takes outside an ending: a quota question, or a capacity
      // retry with its delay, account and series limit, queued in the resume point. The broker hears who ended it, as for the rest.
      if (!succeeded && failure?.kind !== 'usage_limit' && failure?.kind !== 'capacity') continue;
      await finishStep(run, rec, over, endedBy(over));
      late.push(rec);
    }
    if (late.length === 0) return;
    for (const rec of late) await afterStep(run, rec);
    const again = fatal.get(run)?.sources ?? [];
    fatal.delete(run);
    const done = new Set(late.filter((rec) => !again.includes(rec)).map((rec) => rec.index));
    point.pending = [...point.pending.filter((e) => !(e.retry !== undefined && done.has(e.retry.stepIndex))), ...structuredClone(run.pending.slice(queued))];
    point.joins = structuredClone(run.joins);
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

  /** Takes the end of a step's work into its record and the run. Only this and continueEnding end a record whose work ran. */
  async function finishStep(run: Run, rec: StepRecord, over: Exclude<Over, { kind: 'never-started' }>, reportAs?: AttemptReport['status']): Promise<void> {
    // An older Rails may already have reported a failure inferred from the session.
    const alreadyReported = rec.status !== 'running';
    const exitCode = over.kind === 'exited' ? over.code : undefined;
    // Where the step ran: a relative cwd it reports resolves against it.
    const stepCwd = attemptCwd(rec);
    const inv: AgentInvocation = { ...stepFiles(store.stepDir(run.id, rec.index)), cwd: stepCwd };

    const errors: string[] = [];
    if (over.kind === 'lost') errors.push(over.why);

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

    if (over.kind === 'exited') {
      const evidence = await providerEvidence(run, rec, over.code);
      if (evidence.kind === 'unreadable') errors.push(unreadableText(evidence));
      else if (evidence.failure) {
        rec.failure = evidence.failure;
        errors.push(evidence.failure.message);
      }
    }

    // An interrupted attempt cannot change variables or report a workflow outcome.
    const report = fsm.parseReport(rec.failure ? undefined : output, rec.protocol);
    const next = fsm.applyReport(run.current, report, stepCwd);
    const kept = run.current.artifacts.filter((a) => a.name !== messageName);
    run.current = { ...next, artifacts: [...kept, ...(message ? [message] : []), ...produced] };

    rec.finishedAt = (over.kind === 'exited' ? over.at : rec.attempt?.lifecycle.kind === 'ended' ? rec.attempt.lifecycle.at : undefined) ?? nowIso();
    if (exitCode !== undefined) rec.exitCode = exitCode;
    rec.status = exitCode === 0 ? 'succeeded' : 'failed';
    rec.report = report;
    if (message) rec.messageArtifact = messageName;
    rec.artifactsOut = produced.map((a) => a.name);
    if (errors.length) rec.error = errors.join('; ');
    if (!alreadyReported) await reportAttempt(run, rec, reportAs ?? (exitCode === 0 ? 'succeeded' : 'failed'));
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
    await follow(run, rec, t, t.kind !== 'fail' ? undefined : rec.exitCode === undefined ? rec.error : rec.failure ? `${t.reason}: ${rec.error}` : undefined);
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
    if (found === undefined || isOver(run)) return;
    await failRun(run, found.reason, { point: pointOf(run, found.sources), cause: found.sources[0] });
  }

  function pointOf(run: Run, sources: StepRecord[]): ResumePoint {
    const again = [...new Set([...sources, ...running(run).filter((rec) => !hasSavedReplay(run, rec))])].sort((a, b) => a.index - b.index);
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
      if (isOver(run)) break;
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
    if (!caller || isOver(run)) return false;
    const action = callerAction(run, await records.get(caller.runId));
    if (!action) return false;
    if (action.kind === 'cancel') {
      await cancelRun(run, action.reason);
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
    // A corrected legacy result can discard a saved selection without consuming its history index.
    const upgraded = run.history.some((rec) => rec.attempt?.host === 'legacy');
    return deferred || upgraded ? freshKey(run, index) : `${run.id}/${index}`;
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
  async function dispatch(run: Run, entry: PendingStep, read: CatalogRead | undefined, refused: ReadonlySet<string>, pass: Pass): Promise<Effect | undefined> {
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
    if (!read) return readCatalog(run.id, refused, pass);
    const catalog = catalogOf(read);
    const { plan, step, index, context } = await prepareDispatch(run, entry, catalog);
    const sent = entry.selection?.kind === 'asking' ? entry.selection : undefined;
    const request = sent
      ? sent.request
      : runnerRequest(lookupKey(run, index), step, run.context, plan.pinned,
        plan.chain && blocksFor(plan.chain, now(), entry.selection?.kind === 'waiting'));
    entry.selection = { ...sent, kind: 'asking', request, context: structuredClone(context) };
    await save(run);
    return askForRunner(run.id, { index, stepName: step.name, request, catalog, assignmentId: sent?.assignmentId }, refused, pass);
  }

  async function prepareDispatch(run: Run, entry: PendingStep, catalog: Catalog): Promise<Dispatch> {
    // An answer or tool result continues the step that asked for it.
    const plan = attemptPlan(run, entry);
    const context: RunContext = structuredClone(dispatchContext(run, entry));
    const step = stepToDispatch(run, entry, plan, context.vars, catalog);
    const index = run.history.length;
    const stepDir = store.stepDir(run.id, index);
    await mkdir(stepDir, { recursive: true });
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

  function readCatalog(runId: string, refused: ReadonlySet<string>, pass: Pass): Effect {
    return {
      key: `${runId}/catalog`,
      async perform() {
        const read: CatalogRead = await broker.catalog().then((catalog) => ({ catalog }), (error: unknown) => ({ error }));
        return () => decideOn(runId, pass, (run) => callsAndDispatch(run, read, refused, pass));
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
  function askForRunner(runId: string, lookup: Lookup, refused: ReadonlySet<string>, pass: Pass): Effect {
    return {
      key: lookup.request.key,
      async perform() {
        const answer = await lookUp(lookup);
        return () => takeAnswer(runId, lookup, answer, refused, pass);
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
  async function takeAnswer(runId: string, lookup: Lookup, answer: LookupAnswer, refused: ReadonlySet<string>, pass: Pass): Promise<Effect[]> {
    let held = false;
    const due = await decideOn(runId, pass, async (run) => {
      if (isOver(run)) return NOTHING;
      const entry = run.pending.find(({ selection }) => selection?.kind === 'asking' && selection.request.key === lookup.request.key);
      held = entry !== undefined;
      if (!entry) return NOTHING;
      if (!mayDispatch(run) || awaitingSource(run, entry)) return { changed: keepAssignment(entry, answer), due: [] };
      const stillRefused = new Set(refused);
      await orFail(run, async () => {
        await settleLookup(run, entry, lookup, answer);
        if (entry.selection?.kind === 'waiting') stillRefused.add(JSON.stringify(entry));
      });
      return { changed: true, due: (await dispatchAndSettle(run, undefined, stillRefused, pass)).due };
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
      stageReport(run, index, answer.runner.assignmentId, { status: 'failed', finishedAt: nowIso() });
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

  /** Records a new attempt of the step, with everything it needs on disk. The saved record is what has it started (dueFor). */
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
    let prompt: Prompt | undefined;
    let resumed = false;
    let command: string;
    let sessionTools = shown;
    let attempt: Attempt;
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
      attempt = authorize(plan);
      await workload.prepare({ stepDir, attemptId: attempt.id }, { cwd, command, env });
    } catch (err) {
      if (runner === undefined) throw err;
      takePending(run, entry);
      stageReport(run, index, runner.assignmentId, { status: 'failed', finishedAt: nowIso() });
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
      attempt,
      artifactsOut: [],
    };
    run.history.push(rec);
    takePending(run, entry);
  }

  /** The attempts whose work a new one repeats or goes on with must all have ended. */
  function authorize({ source, continuation, chain }: AttemptPlan): Attempt {
    const before = new Set([source, continuation?.asking, ...(chain ?? [])]);
    const attempt = authorizeAttempt({ id: randomUUID(), replaces: [...before].flatMap((rec) => rec?.attempt ?? []) }, now());
    if ('refused' in attempt) throw new Error(attempt.refused);
    return attempt;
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

  /** The first decision of a pass. Steps that run are looked at before anything else is decided: what comes next can depend on them. */
  async function advance(run: Run, pass: Pass): Promise<Decided> {
    if (isOver(run)) return NOTHING;
    const looks = looksDue(run, pass);
    return looks.length > 0 ? { changed: false, due: looks } : goOn(run, [], pass);
  }

  /** Acts on the steps that ended, in history order, then on everything else that can go on. */
  async function goOn(run: Run, ended: Finished[], pass: Pass): Promise<Decided> {
    if (isOver(run)) return NOTHING;
    const ordinary = ended.filter(({ rec }) => !hasSavedReplay(run, rec));
    for (const { rec, over } of ordinary) {
      if (over.kind !== 'never-started') {
        await finishStep(run, rec, over);
        continue;
      }
      rec.status = 'failed';
      rec.finishedAt = nowIso();
      rec.error = `could not start step: ${over.why}`;
      await reportAttempt(run, rec, 'failed');
    }
    for (const result of ended) {
      const { rec, over } = result;
      if (hasSavedReplay(run, rec)) {
        recordLegacyEnd(result);
        await reconcileReplay(run, result);
      } else if (over.kind === 'never-started') await failAt(run, rec, rec.error!);
      else await afterStep(run, rec);
    }
    // Starting a child saves the caller. Record a sibling's failure first so it survives a crash.
    if (fatal.has(run)) {
      await failAtPoint(run);
      return { changed: true, due: [] };
    }
    const synced = await syncCaller(run);
    const rest = await callsAndDispatch(run, undefined, new Set(), pass);
    return { changed: ended.length > 0 || synced || rest.changed, due: rest.due };
  }

  async function callsAndDispatch(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>, pass: Pass): Promise<Decided> {
    if (isOver(run)) return NOTHING;
    const calls = await syncCalls(run, read);
    const rest = await dispatchAndSettle(run, read, refused, pass);
    return {
      changed: calls.changed || rest.changed,
      due: calls.needsCatalog ? [readCatalog(run.id, refused, pass), ...rest.due] : rest.due,
    };
  }

  async function dispatchAndSettle(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>, pass: Pass): Promise<Decided> {
    const dispatched = await dispatchPending(run, read, refused, pass);
    await failAtPoint(run);
    const settled = await settle(run);
    return { changed: dispatched.changed || settled, due: dispatched.due };
  }

  // ---- attempts ----------------------------------------------------------------

  /** The looks that are being taken, as `<attempt>/<kind>`. Another pass does not repeat them, but it can ask for something else. */
  const underWay = new Set<string>();
  let lookCount = 0;
  const lookKey = ({ attemptId, kind }: AttemptEffect): string => `${attemptId}/${kind}`;

  const refOf = (run: Run, rec: StepRecord): AttemptRef => ({ stepDir: store.stepDir(run.id, rec.index), attemptId: rec.attempt!.id });

  /** What is due for the attempts of this run, by kind, apart from what this pass asked for already. The saved attempt alone decides it. */
  function dueFor(run: Run, pass: Pass, wanted: (kind: AttemptEffect['kind']) => boolean, of?: StepRecord): { rec: StepRecord; effect: AttemptEffect }[] {
    return (of ? [of] : running(run)).flatMap((rec) => (rec.attempt ? dueEffects(rec.attempt, now()).map((effect) => ({ rec, effect })) : [])).filter(({ effect }) => {
      const key = lookKey(effect);
      if (!wanted(effect.kind) || pass.asked.has(key) || underWay.has(key)) return false;
      pass.asked.add(key);
      return true;
    });
  }

  /** The looks with which a pass begins. */
  function looksDue(run: Run, pass: Pass): Effect[] {
    if (pass.looked) return [];
    pass.looked = true;
    return [...lookAt(run, dueFor(run, pass, (kind) => kind !== 'launch'), pass), ...closeTurns(run)];
  }

  /** What a decision that is now saved asks for: to start attempts, and to stop or withdraw them. */
  function attemptsDue(run: Run, pass: Pass): Effect[] {
    const launches = dueFor(run, pass, (kind) => kind === 'launch').map(({ rec, effect }) => startAttempt(run, rec, effect, pass));
    const stops = dueFor(run, pass, (kind) => kind !== 'launch' && kind !== 'observe');
    return [...launches, ...lookAt(run, stops, pass)];
  }

  /** Interactive agents wait at their prompt after their turn until someone ends them. That they ended is seen like any other end. */
  function closeTurns(run: Run): Effect[] {
    const { id: runId } = run;
    return running(run).filter(isClosable).map((rec) => {
      const ref = refOf(run, rec);
      const mayClose = async () => {
        const live = (await records.get(runId))?.history[rec.index];
        return live?.attempt?.id === ref.attemptId && isClosable(live);
      };
      return {
        key: `${ref.attemptId}/close`,
        async perform() {
          await workload.closeTurn(ref, { runId, mayClose }).catch((err: unknown) => console.warn(`[engine] run ${runId}: cannot close the agent of step ${rec.index}, will retry: ${errorText(err)}`));
          return async () => [];
        },
      };
    });
  }

  function startAttempt(run: Run, rec: StepRecord, effect: AttemptEffect, pass: Pass): Effect {
    const { id: runId, sessionNamespace } = run;
    const { index } = rec;
    const ref = refOf(run, rec);
    const plan: TerminalPlan = { socket: sessionNamespace ?? terminalSocket, runId, label: stepLabel(index, rec.stepName), cwd: attemptCwd(rec) };
    return {
      key: `${ref.attemptId}/launch`,
      async perform() {
        const answer = await launchIn(ref, plan);
        if (answer.kind === 'sent') deps.terminalOpened?.(runId);
        return () => decideOn(runId, pass, async (live) => {
          const own = live.history[index];
          if (!own?.attempt) return NOTHING;
          const { attempt, changed } = launchAnswered(own.attempt, { attemptId: effect.attemptId, revision: effect.revision, answer }, now());
          own.attempt = attempt;
          // One look at once: it may have been claimed, or even be over, long ago, when the answer to an earlier launch was lost.
          const look = dueFor(live, pass, (kind) => kind === 'observe', own);
          return { changed: changed !== 'nothing', due: lookAt(live, look, pass) };
        });
      },
    };
  }

  async function launchIn(ref: AttemptRef, plan: TerminalPlan): Promise<LaunchAnswer> {
    try {
      return await workload.launch(ref, plan);
    } catch (err) {
      return { kind: 'unknown', why: errorText(err) };
    }
  }

  type Look = { index: number; effect: AttemptEffect; seen: Observation };

  /** Observes, stops or withdraws attempts, side by side. What was seen of all of them goes into one decision. */
  function lookAt(run: Run, due: { rec: StepRecord; effect: AttemptEffect }[], pass: Pass): Effect[] {
    if (due.length === 0) return [];
    const { id: runId } = run;
    const looks = due.map(({ rec, effect }) => ({ index: rec.index, effect, perform: observation(run, rec, effect) }));
    return [{
      key: `${runId}/looks/${++lookCount}`,
      async perform() {
        const keys = looks.map(({ effect }) => lookKey(effect));
        for (const key of keys) underWay.add(key);
        const seen = await Promise.all(looks.map(async ({ index, effect, perform }): Promise<Look> => ({ index, effect, seen: await perform() })));
        for (const key of keys) underWay.delete(key);
        return () => decideOn(runId, pass, (live) => takeLooks(live, seen, pass));
      },
    }];
  }

  /** Capture only the address and the action. The run is loaded again for the answer. */
  function observation(run: Run, rec: StepRecord, effect: AttemptEffect): () => Promise<Observation> {
    const ref = refOf(run, rec);
    const step = { stepDir: ref.stepDir, runId: run.id, index: rec.index, startedAt: rec.startedAt };
    const old = rec.attempt!.host === 'legacy';
    return async () => {
      try {
        if (old) return await (effect.kind === 'stop' || effect.kind === 'forceStop'
          ? legacy.stop(step, effect.kind === 'forceStop') : legacy.observe(step));
        switch (effect.kind) {
          case 'revoke': return await workload.revoke(ref, effect.why);
          case 'stop': return await workload.stop(ref);
          case 'forceStop': return await workload.forceStop(ref);
          default: return await workload.observe(ref);
        }
      } catch (err) {
        return { kind: 'unknown', reason: old ? 'Could not inspect the legacy step' : errorText(err) };
      }
    };
  }

  async function takeLooks(run: Run, looks: Look[], pass: Pass): Promise<Decided> {
    let changed = false;
    const ended: Finished[] = [];
    for (const { index, effect, seen } of looks) {
      const rec = run.history[index];
      if (!rec?.attempt || effect.kind === 'launch') continue;
      const next = observeAttempt(rec.attempt, { attemptId: effect.attemptId, revision: effect.revision, by: effect.kind, seen }, now());
      if (next.changed === 'nothing') continue;
      changed = true;
      rec.attempt = next.attempt;
      // Until it was claimed, nothing of it worked: that time is nobody's.
      const claimedAt = claimOf(next.attempt.lifecycle);
      if (claimedAt !== undefined) rec.startedAt = claimedAt;
      const over = overOf(next.attempt);
      if (over) ended.push({ rec, over });
    }
    return afterLooks(run, ended, changed, pass);
  }

  const claimOf = (lifecycle: Lifecycle): string | undefined => (lifecycle.kind === 'launching' ? undefined : lifecycle.claimedAt);

  async function afterLooks(run: Run, ended: Finished[], changed: boolean, pass: Pass): Promise<Decided> {
    if (isOver(run)) return { changed: (await continueEnding(run, ended)) || changed, due: [] };
    const rest = await goOn(run, ended, pass);
    return { changed: changed || rest.changed, due: rest.due };
  }

  function mayDispatch(run: Run): boolean {
    return !isOver(run) && !fatal.has(run) && !run.pauseRequested && running(run).length < config.maxParallel;
  }

  /**
   * Dispatches pending entries in order while the run goes on, no pause is requested and fewer than
   * config.maxParallel records run. A saved lookup goes first, and alone: its key names the next index, which no
   * other entry may take before the broker answered. An entry whose deadline is ahead (a capacity retry, a selection that
   * waits) is skipped, not waited on, and so is one in `refused`: an entry the broker
   * refused for now stays where it is and asks again on a later tick. Entries queued meanwhile (a
   * split's branches) are dispatched in the same pass.
   */
  async function dispatchPending(run: Run, read: CatalogRead | undefined, refused: ReadonlySet<string>, pass: Pass): Promise<Decided> {
    const reserved = run.pending.find((e) => e.selection?.kind === 'asking');
    if (reserved?.selection?.kind === 'asking' && (awaitingSource(run, reserved) || effects.underWay(reserved.selection.request.key))) return NOTHING;
    let changed = false;
    while (mayDispatch(run)) {
      const entry = reserved ?? run.pending.find((e) => {
        if (awaitingSource(run, e)) return false;
        const notBefore = notBeforeOf(e);
        return (notBefore === undefined || now() >= notBefore) && !refused.has(JSON.stringify(e));
      });
      if (!entry) break;
      const due = await orFail(run, () => dispatch(run, entry, read, refused, pass));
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
      if (isOver(run)) throw err;
      await failRun(run, errorText(err), { point: pointOf(run, []) });
      return undefined;
    }
  }

  async function settle(run: Run): Promise<boolean> {
    if (isOver(run)) return false;
    const before = run.status;
    const working = workingCalls(run);
    if (running(run).length > 0 || working.some((c) => c.childRunId !== undefined)) run.status = 'running';
    else if (run.pending.length > 0 || working.length > 0) run.status = run.pauseRequested ? 'paused' : 'running';
    else if (openRequestOf(run)) run.status = 'waiting';
    else if (Object.keys(run.joins).length === 0) finishRun(run);
    else await failRun(run, stuckReason(run));
    return run.status !== before;
  }

  function finishRun(run: Run): void {
    run.status = 'done';
    run.pauseRequested = false;
    releaseCalls(run, nowIso());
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
    try {
      if (err instanceof EndingNotSaved) throw err;
      if (!TERMINAL.has(run.status)) await failRun(run, message);
      await saveEnding(run);
    } catch (saveErr) {
      const left = running(run).length > 0 ? ', so its steps may still run' : '';
      console.error(`[engine] run ${run.id}: could not record failure (${message})${left}. Rails tries again${saveErr === err ? '' : `: ${errorText(saveErr)}`}`);
    }
  }

  const ticks = goesOn;

  /**
   * One decision on a run that goes on, under its lock: loads it, applies `act`, takes an ending further and saves. Returns what `act`
   * asks for and what the saved run does. Nothing is asked for that is not saved.
   */
  async function decideOn(runId: string, pass: Pass, act: (run: Run) => Promise<Decided>): Promise<Effect[]> {
    const run = await records.get(runId);
    if (!run || !ticks(run)) return [];
    return decideLoaded(run, pass, act);
  }

  async function decideLoaded(run: Run, pass: Pass, act: (run: Run) => Promise<Decided>): Promise<Effect[]> {
    announcedUpTo.set(run, run.requests.length);
    try {
      const adopted = adoptLegacyWork(run);
      const result = await act(run);
      const { due } = result;
      const changed = adopted || result.changed;
      if (isOver(run) && run.status !== 'done') {
        if ((await continueEnding(run, [])) || changed) await saveEnding(run);
      } else if (changed) await save(run);
      return [...due, ...(TERMINAL.has(run.status) ? [] : attemptsDue(run, pass))];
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

  let listing: Promise<RunIndex[]> | undefined;

  /** Every run advances on its own. Resolves when all that this call started is done; what an earlier tick started is not waited for. */
  async function tick(): Promise<void> {
    let runs: RunIndex[];
    try {
      listing ??= records.list().finally(() => { listing = undefined; });
      runs = await listing;
    } catch (err) {
      console.error('[engine] tick: could not list runs:', err);
      return;
    }
    await Promise.all(runs.filter(run => run.advances).map(async ({ id }) => {
      try {
        const pass = newPass();
        await effects.advance(id, () => decideOn(id, pass, (run) => advance(run, pass)));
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
      sessionNamespace: terminalSocket,
      workflowId: workflow.id,
      workflow: structuredClone(workflow),
      contextId: context.id,
      context: structuredClone(context),
      request: init.request,
      variables,
      current: { vars: { [RESERVED_VARS.cwd]: context.cwd, ...variables }, artifacts: [] },
      execution: 'supervised',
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

  function refuseWhileEnding(run: Run, what: string): void {
    const ending = endingOf(run);
    if (ending) throw new EngineError(409, `cannot ${what} this run: it ${ending.kind === 'cancel' ? 'was cancelled' : `failed (${ending.reason})`}, and Rails is still stopping its steps`);
  }

  /**
   * Waits until the steps of a run whose end was just decided have stopped, and the run has ended, but not for long. Rails goes on
   * stopping them all the same.
   */
  async function waitForEnd(runId: string): Promise<Run> {
    const deadline = Date.now() + STOP_WAIT_MS;
    for (;;) {
      const run = await loadRun(runId);
      const left = deadline - Date.now();
      if (!endingOf(run) || left <= 0) return run;
      const pass = newPass();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, left); });
      const stopping = effects.advance(runId, () => decideOn(runId, pass, (live) => advance(live, pass)))
        .then(() => new Promise<void>((resolve) => { setTimeout(resolve, STOP_POLL_MS); }), (err) => { console.error(`[engine] run ${runId}:`, err); });
      await Promise.race([stopping, late]);
      clearTimeout(timer);
    }
  }

  function pause(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      refuseWhileEnding(run, 'pause');
      if (run.status === 'waiting') throw new EngineError(409, 'cannot pause a waiting run: answer the open request');
      if (run.status !== 'running') throw new EngineError(409, `cannot pause a ${run.status} run`);
      if (!run.pauseRequested) {
        run.pauseRequested = true;
        await save(run);
      }
      return run;
    });
  }

  async function resume(runId: string, opts: { expectedUpdatedAt?: string } = {}): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      refuseWhileEnding(run, 'resume');
      if (opts.expectedUpdatedAt !== undefined && opts.expectedUpdatedAt !== run.updatedAt) {
        throw new EngineError(409, `run ${runId} changed since the version you saw (${opts.expectedUpdatedAt}, now ${run.updatedAt}): look at it again`);
      }
      if (run.status === 'failed' && opts.expectedUpdatedAt === undefined) {
        throw new EngineError(409, `run ${runId} has failed: look at it again and send the version you saw (expectedUpdatedAt) to resume it`);
      }
      if (run.status === 'failed') return recover(run);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot resume a ${run.status} run`);
      if (run.status === 'waiting') throw new EngineError(409, 'cannot resume a waiting run: answer the open request');
      const old = running(run).filter((rec) => !rec.attempt || rec.attempt.host === 'legacy');
      if (old.length) {
        const replay = mayReplay(old.flatMap((rec) => rec.attempt ?? []));
        throw new EngineError(409, replay.ok ? 'Rails must check the running legacy step first' : replay.reason);
      }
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
    const replay = mayReplay(run.history.flatMap((rec) => rec.attempt ?? []));
    if (!replay.ok) throw refuse(replay.reason);
    // Freeze the call's result before reissuing questions or clearing the failure. The caller
    // can read it on either side of this save, and the resumed run answers to the user.
    if (run.parent) run.parent.returned ??= await freezeFailedOutcome(store, run);
    const before = run.requests.length;
    const questions: [StepRecord, Ask][] = [];
    const pending = plan.pending.filter((entry) => {
      const source = resumeMayAsk(run, entry);
      if (!source) return true;
      const next = planRetry(run, source, config, now());
      if (next.kind !== 'ask') return true;
      questions.push([source, quotaAsk(source, next.workedMs)]);
      return false;
    });
    for (const id of plan.reopen) await reissue(run, id);
    for (const [source, question] of questions) await raise(run, source, question, 'quota');
    run.pending = pending;
    run.joins = plan.joins;
    run.pauseRequested = false;
    run.status = 'running';
    delete run.error;
    delete run.failedStep;
    delete run.resumePoint;
    if (run.status === 'running' && !run.pending.length && openRequestOf(run)) run.status = 'waiting';
    await save(run);
    for (const request of run.requests.slice(before)) announce(run, request);
    return run;
  }

  /** Correct the old failure in place. Its successful output, if any, is applied only for work
   * Resume would repeat. Unrelated history must never run its transition again. */
  function recordLegacyEnd({ rec, over }: Finished): void {
    rec.status = over.kind === 'exited' && over.code === 0 ? 'succeeded' : 'failed';
    if (over.kind === 'exited') {
      rec.exitCode = over.code;
      rec.finishedAt = over.at;
      delete rec.error;
    } else {
      delete rec.exitCode;
      rec.error = over.why;
      if (rec.attempt?.lifecycle.kind === 'ended') rec.finishedAt = rec.attempt.lifecycle.at;
    }
  }

  /** A saved Resume already authorizes a replacement for loss or an ordinary failure. Only a newly
   * established success or provider refusal supersedes that choice. Never report the source twice. */
  async function reconcileReplay(run: Run, { rec, over }: Finished): Promise<void> {
    const entry = run.pending.find((e) => e.retry?.stepIndex === rec.index);
    if (!entry || over.kind !== 'exited') return;
    if (over.code === 0) {
      delete rec.failure;
      await finishStep(run, rec, over);
    } else {
      const evidence = await providerEvidence(run, rec, over.code);
      if (evidence.kind !== 'read' || !evidence.failure) return;
      rec.failure = evidence.failure;
      rec.error = evidence.failure.message;
    }
    releaseSelection(run, entry);
    takePending(run, entry);
    await afterStep(run, rec);
  }

  /**
   * The one reading of the provider's log that every decision on this exit uses, for its policy (a retry, a quota question, an edge) and
   * for what the record, the API and the broker show. A failure kept on the record before (an older Rails) stands. A read that fails is
   * tried again a few times; if it keeps failing, the evidence is unreadable, which is no refusal.
   */
  function providerEvidence(run: Run, rec: StepRecord, exit: number): Promise<ProviderEvidence> {
    if (exit === 0) return Promise.resolve(NO_PROVIDER_FAILURE);
    if (rec.failure !== undefined) return Promise.resolve({ kind: 'read', failure: rec.failure });
    let read = providerReads.get(rec);
    if (!read) {
      read = readProvider(run, rec);
      providerReads.set(rec, read);
    }
    return read;
  }

  /** Read once per loaded record: a decision does not see one reading for its policy and another for its report. */
  const providerReads = new WeakMap<StepRecord, Promise<ProviderEvidence>>();

  async function readProvider(run: Run, rec: StepRecord): Promise<ProviderEvidence> {
    const adapter = adapterOf(rec);
    if (adapter?.readFailure === undefined) return NO_PROVIDER_FAILURE;
    let why = '';
    for (let i = 0; i < PROVIDER_READS; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, PROVIDER_READ_GAP_MS));
      try {
        return { kind: 'read', failure: await adapter.readFailure(invocationOf(run, rec)) };
      } catch (err) {
        why = errorText(err);
      }
    }
    return { kind: 'unreadable', why };
  }

  async function reissue(run: Run, id: string): Promise<void> {
    const { title, options, questions, document, to, purpose, stepIndex } = run.requests.find((r) => r.id === id)!;
    const ask: Ask = { title, options: [...options], to, ...(questions ? { questions: structuredClone(questions) } : {}), ...(document !== undefined ? { document } : {}) };
    await raise(run, run.history[stepIndex], ask, purpose);
  }

  async function confirmEnded(runId: string, index: number, input: ConfirmEndedInput): Promise<Run> {
    function current(run: Run) {
      const rec = run.history[index];
      if (!rec) throw new EngineError(404, `step ${index} of run ${runId} not found`);
      const attempt = ticks(run) && rec.status === 'running' ? rec.attempt : undefined;
      if (run.updatedAt !== input.expectedUpdatedAt || !attempt || attempt.id !== input.attemptId) {
        throw new EngineError(409, 'This attempt is no longer current. Check the run again.');
      }
      return { rec, attempt };
    }
    const before = await loadRun(runId);
    const { rec, attempt } = current(before);
    const effect = { kind: 'observe', attemptId: input.attemptId, revision: attempt.revision } as const;
    const seen = await observation(before, { ...rec, attempt }, effect)();
    await effects.execute(runId, async () => {
      const run = await loadRun(runId);
      const live = current(run);
      const next = attestEnded(live.attempt, effect, now(), seen);
      if ('refused' in next) throw new EngineError(409, next.refused);
      const pass = newPass();
      return decideLoaded(run, pass, async () => {
        live.rec.attempt = next.attempt;
        return afterLooks(run, [{ rec: live.rec, over: overOf(next.attempt)! }], true, pass);
      });
    });
    return loadRun(runId);
  }

  async function cancel(runId: string): Promise<Run> {
    await withLock(runId, async () => {
      const run = await loadRun(runId);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot cancel a ${run.status} run`);
      if (endingOf(run)?.kind === 'cancel') return;
      if (endingOf(run)) refuseWhileEnding(run, 'cancel');
      await cancelRun(run);
      await save(run);
    });
    return waitForEnd(runId);
  }

  async function decide(run: Run, requestId: string, input: AnswerInput): Promise<void> {
    refuseWhileEnding(run, 'answer a question of');
    const request = answerRequest(run, requestId, input, nowIso());
    if (isQuotaStop(request)) await cancelRun(run);
  }

  // ---- requests ----------------------------------------------------------------

  /** Runs `fn` on the run that holds request `requestId`, under that run's lock, and saves it. 404 when no run has it. */
  async function withRequestRun(requestId: string, fn: (run: Run) => void | Promise<void>): Promise<Run> {
    const holder = (await records.list()).find((r) => r.requests.some((q) => q.id === requestId));
    if (!holder) throw new EngineError(404, `request ${requestId} not found`);
    await withLock(holder.id, async () => {
      const run = await loadRun(holder.id);
      await fn(run);
      await (run.status === 'failed' || endingOf(run)?.kind === 'failure' ? saveEnding(run) : save(run));
    });
    return waitForEnd(holder.id);
  }

  function needsReview(request: Request): boolean {
    return request.to === 'user' && !request.review?.settled && (request.status === 'open' || !!request.review);
  }

  async function syncRunReviews(run: Run, inbox: ReviewInbox): Promise<void> {
    for (const request of run.requests) {
      if (!needsReview(request)) continue;
      let input: AnswerInput | undefined;
      const before = JSON.stringify(request.review);
      try {
        input = await syncReview(run, request, store, inbox);
        delete request.review!.error;
      } catch (err) {
        (request.review ??= {}).error = errorText(err);
      }
      if (!input && before === JSON.stringify(request.review)) continue;
      let answered = false;
      // The CLI runs outside the lock. A direct Rails answer or cancellation can win meanwhile.
      await withLock(run.id, async () => {
        const live = await loadRun(run.id);
        const target = live.requests.find((r) => r.id === request.id)!;
        target.review = request.review;
        if (input && target.status === 'open') {
          target.review!.settled = true;
          await decide(live, target.id, input);
          answered = true;
        }
        await save(live);
      });
      if (answered) await waitForEnd(run.id);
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
          if (run.requests.some(needsReview)) await syncRunReviews(await loadRun(run.id), inbox);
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
      refuseWhileEnding(run, 'decline a question of');
      const request = declineRequest(run, requestId);
      await failRun(run, `request declined: ${request.title}`);
    });
  }

  function summaryOf(run: RunIndex, request: Request, top: RunIndex | undefined): RequestSummary {
    const messageArtifact = run.messages.get(request.stepIndex);
    return {
      request: structuredClone(request),
      workflowName: run.summary.workflowName,
      contextName: run.summary.contextName,
      runStatus: run.status,
      ...(messageArtifact !== undefined ? { messageArtifact } : {}),
      ...(top ? { topRun: { id: top.id, workflowName: top.summary.workflowName } } : {}),
    };
  }

  function topRunOf(run: RunIndex, byId: Map<string, RunIndex>): RunIndex | undefined {
    let top = run;
    const seen = new Set([run.id]);
    while (top.callerId && !seen.has(top.callerId)) {
      const parent = byId.get(top.callerId);
      if (!parent) break;
      seen.add(parent.id);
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

  return { start, pause, resume, confirmEnded, cancel, answer, decline, requests, tick, syncReviews, stepLog, stepPrompt, artifact };
}
