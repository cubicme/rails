// Engine (RunService): owns run lifecycle. tick() advances every active run one boundary
// at a time; start/pause/resume/cancel and answer/decline are the only other mutations. All
// mutations of one run are serialized through a per-run lock so a tick never overwrites an API change.
// The rules of a run that asks live in requests.ts, the rules of a step that calls a tool in calls.ts,
// and how an answered, called-back or retried step runs again in continuation.ts; this module
// orchestrates them with the store, the broker, the harness adapters and the executor. Every agent
// step asks the broker for a runner; every attempt that ran (or was
// assigned) is reported back to it, best effort.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnswerInput, RequestStatusFilter, RequestSummary } from '../shared/api';
import { REQUEST_STATUS_FILTERS } from '../shared/api';
import type { Assignment, AttemptReport, Catalog, Runner, RunnerRequest, TokenUsage } from '../shared/broker';
import { callableTools, findTool, lineage, openCallViews, toolKey, toolView, workingCalls } from '../shared/calls';
import { RESERVED_VARS } from '../shared/types';
import type {
  Artifact,
  Call,
  CallerRef,
  CallResult,
  Context,
  PendingStep,
  Prompt,
  Request,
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
import { answerCall, callerAction, childOutcome, deliver, endHold, failedResult, makeCall, releaseCalls, type ChildOutcome } from './calls';
import {
  attemptCwd,
  commandForSession,
  continuationCommand,
  continuationEnv,
  continuationOf,
  continuesOf,
  pinStep,
  promptContinuation,
  runnerRequest,
} from './continuation';
import { EngineError } from './errors';
import { messageBody, resolveCwd } from './fsm';
import { snapshotReview, syncReview, type ReviewInbox } from './plannotator';
import { runDetached } from './hooks';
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
import { answerRequest, CALLER, cancelOpenRequests, declineRequest, openRequestOf, raiseRequest } from './requests';
import { nextCapacityRetry, stepForRetry } from './retries';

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
  /** Clock for retry deadlines. Tests advance it without sleeping. */
  now?: () => number;
}

export { EngineError };

export const DEFAULT_LOG_TAIL_BYTES = 20_000;
export const DEFAULT_ARTIFACT_TAIL_BYTES = 1_000_000;
/** Exit code recorded when a step's session vanished without writing an exit file. */
export const LOST_SESSION_EXIT_CODE = 137;

const TERMINAL: ReadonlySet<Run['status']> = new Set(['done', 'failed', 'cancelled']);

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

function nowIso(): string {
  return new Date().toISOString();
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

/**
 * Whether the broker knows the runner's assignment. A record migrated from before the broker
 * (server/migrations.ts, legacyRunner) carries assignmentId 'legacy'; '' is treated the same.
 * Reporting either would only get a 404.
 */
function isReportable(runner: RunnerRecord): boolean {
  return runner.assignmentId !== '' && runner.assignmentId !== 'legacy';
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

function continuedBy(rec: StepRecord): Pick<PendingStep, 'answer' | 'call'> {
  const c = rec.continues;
  if (c === undefined) return {};
  return 'request' in c ? { answer: c.request } : { call: { id: c.call, result: c.result } };
}

/** The records still running, in history order. */
function running(run: Run): StepRecord[] {
  return run.history.filter((rec) => rec.status === 'running');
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
  const { store, broker, harnesses, scripts, executor, fsm, config } = deps;
  const notify = deps.notify ?? runDetached;
  const now = deps.now ?? Date.now;

  // ---- per-run serialization ------------------------------------------------

  const locks = new Map<string, Promise<void>>();

  function withLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(runId) ?? Promise.resolve();
    const result = prev.then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    locks.set(runId, tail);
    void tail.then(() => {
      if (locks.get(runId) === tail) locks.delete(runId);
    });
    return result;
  }

  async function loadRun(runId: string): Promise<Run> {
    const run = await store.runs.get(runId);
    if (!run) throw new EngineError(404, `run ${runId} not found`);
    return run;
  }

  async function save(run: Run): Promise<void> {
    run.updatedAt = nowIso();
    await store.runs.put(run);
  }

  // ---- helpers ---------------------------------------------------------------

  /** The run's directory: the reserved `cwd` var. A step without a directory of its own runs there. */
  function runCwdOf(context: RunContext): string {
    return context.vars[RESERVED_VARS.cwd] ?? '';
  }

  /**
   * The directory `step` has of its own, absolute; undefined when it runs in the run's cwd. A
   * continuation or a retry runs where the earlier attempt (`pinned`) ran: its own directory, or the
   * run's cwd when it had none. Otherwise the resolved step's cwd: blank is none, and a relative path
   * resolves against `runCwd`.
   */
  function ownCwdOf(step: Step, runCwd: string, pinned: StepRecord | undefined): string | undefined {
    if (pinned) return pinned.cwd;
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

  function buildEnv(run: Run, index: number, stepDir: string, cwd: string, artifactsDir: string): Record<string, string> {
    const { current } = run;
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
   * Resolve variables, pin a continuation's or retry's model and effort, then validate the step:
   * an agent step against the broker's catalog (a catalog that cannot be read fails the run with the
   * client's error), a script step against no catalog, so it runs whatever the broker's state.
   */
  async function stepToDispatch(run: Run, stepId: string, pinned: StepRecord | undefined): Promise<Step> {
    const resolved = resolveStep(findStep(run, stepId), run.current.vars);
    const step = pinned ? pinStep(resolved, pinned) : resolved;
    const catalog = step.kind === 'agent' ? await broker.catalog() : NO_CATALOG;
    const problems = validateStep(step, catalog, run.context);
    if (problems.length) {
      throw new Error(`step "${step.name}" cannot be dispatched with the current variables: ${problems.join(' ')}`);
    }
    return step;
  }

  /** The broker's answer for an agent step. A refusal (400) names the step; an unreachable broker throws the client's error. */
  async function requestRunner(step: Step, request: RunnerRequest): Promise<Assignment> {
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
    sendReport(run.id, rec.index, runner, {
      status,
      ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
      ...(rec.failure !== undefined ? { failure: { kind: rec.failure.kind, message: rec.failure.message } } : {}),
      ...(rec.tokens !== undefined ? { tokens: { ...rec.tokens } } : {}),
      finishedAt: rec.finishedAt ?? nowIso(),
    });
  }

  /** Sends one report without waiting for it. The client never throws; a rejection is logged all the same. */
  function sendReport(runId: string, index: number, runner: RunnerRecord, report: AttemptReport): void {
    if (!isReportable(runner)) return;
    broker.report(runner.assignmentId, report).catch((err: unknown) => {
      console.error(`[engine] run ${runId}: report for step ${index} failed:`, err);
    });
  }

  function endRun(run: Run, status: 'done' | 'failed' | 'cancelled', error?: string): void {
    run.status = status;
    run.pending = [];
    run.joins = {};
    run.pauseRequested = false;
    if (error !== undefined) run.error = error;
    releaseCalls(run);
  }

  /**
   * Stops what still runs: kills the run's session (a failure is returned, not thrown), marks every
   * running record failed with `error` and reports it to the broker as cancelled, and cancels every
   * open request. Returns how many records it stopped and the kill error, if any.
   */
  async function stopRun(run: Run, error: string): Promise<{ stopped: number; killError?: string }> {
    let killError: string | undefined;
    try {
      await executor.killSession(run.id);
    } catch (err) {
      killError = `could not kill the run's session: ${errorText(err)}`;
    }
    const live = running(run);
    for (const rec of live) {
      rec.status = 'failed';
      rec.finishedAt = nowIso();
      rec.error = error;
    }
    await Promise.all(live.map((rec) => reportAttempt(run, rec, 'cancelled')));
    cancelOpenRequests(run);
    return { stopped: live.length, ...(killError ? { killError } : {}) };
  }

  /**
   * Fails the run at once, as cancel does with another reason: the session is killed, every running
   * record fails with `run failed: <reason>`, every open request is cancelled, pending entries and
   * join arrivals are dropped. One log line says why, how many running records were marked failed
   * and, when the session could not be killed, that their processes may still run.
   */
  async function failRun(run: Run, reason: string, cause?: StepRecord): Promise<void> {
    const { stopped, killError } = await stopRun(run, `run failed: ${reason}`);
    endRun(run, 'failed', killError ? `${reason} (${killError})` : reason);
    if (cause !== undefined) run.failedStep = cause.index;
    const marked = stopped > 0 ? `; marked ${stopped} running step(s) failed` : '';
    const kill = killError ? `; ${killError}, their processes may still run` : '';
    console.error(`[engine] run ${run.id}: run failed: ${reason}${marked}${kill}`);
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
   * finished record before the dispatch, or before a retry's original attempt.
   */
  function previousOf(run: Run, entry: PendingStep, failed: StepRecord | undefined): PromptInput['previous'] {
    if (entry.from !== undefined) {
      // A split writes no message: a step after it names the step before the split.
      let rec: StepRecord | undefined = run.history[entry.from];
      while (rec?.kind === 'split' && rec.from !== undefined) rec = run.history[rec.from];
      return previousSection(rec);
    }
    const before = failed ? failed.retry?.of ?? failed.index : run.history.length;
    let i = before - 1;
    while (i >= 0 && run.history[i].status === 'running') i--;
    return previousSection(run.history[i]);
  }

  /** Queues `entry` for dispatch; an undefined `from` (no record led here) is left out. */
  function pushPending(run: Run, { from, ...entry }: PendingStep): void {
    run.pending.push({ ...entry, ...(from !== undefined ? { from } : {}) });
  }

  /** Removes `entry` from the pending list: its dispatch has started. */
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

  async function finishStep(run: Run, rec: StepRecord, exitCode: number, lostSession: boolean): Promise<void> {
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
        const failure = await adapter.readFailure?.(inv);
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

    rec.finishedAt = nowIso();
    rec.exitCode = exitCode;
    rec.status = exitCode === 0 ? 'succeeded' : 'failed';
    rec.report = report;
    if (message) rec.messageArtifact = messageName;
    rec.artifactsOut = produced.map((a) => a.name);
    if (errors.length) rec.error = errors.join('; ');
    await reportAttempt(run, rec, exitCode === 0 ? 'succeeded' : 'failed');
  }

  /**
   * What a finished record leads to: a capacity retry, a request when it asked, else its transition.
   * Runs after every record of the tick has finished, in history order.
   */
  async function afterStep(run: Run, rec: StepRecord): Promise<void> {
    const retry = nextCapacityRetry(rec, now());
    if (retry && run.history.length < config.maxStepsPerRun) {
      // A retried continuation keeps its answer or its call result.
      pushPending(run, { stepId: rec.stepId, from: rec.from, retry, ...continuedBy(rec) });
      return;
    }
    if (rec.failure) {
      rec.error += retry ? ' Retry stopped: step limit reached.' : ` Retry limit reached (${rec.retry?.attempt ?? 0} retries).`;
    }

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
      const request = raiseRequest(run, rec, report.ask, { id: randomUUID(), at: nowIso() });
      if (deps.reviews && request.to === 'user') {
        const previous = run.requests.find((r) => r.review?.threadId)?.review?.threadId;
        request.review = previous ? { replyTo: previous } : {};
        try {
          await snapshotReview(run, request, store);
        } catch (err) {
          request.review.error = errorText(err);
        }
      }
      return;
    }
    const t = fsm.transition(run.workflow, rec.stepId, { exitCode, report });
    await follow(run, rec, t, t.kind === 'fail' && rec.failure ? `${t.reason}: ${rec.error}` : undefined);
  }

  /**
   * Applies `rec`'s transition: next queues its targets (arrive), done ends only the branch, fail
   * fails the run with `failReason`, or the transition's own reason.
   */
  async function follow(run: Run, rec: StepRecord, t: Transition, failReason?: string): Promise<void> {
    if (t.kind === 'next') arrive(run, rec, t.targets);
    else if (t.kind === 'fail') await failRun(run, failReason ?? t.reason, rec);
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

  async function withMessage(run: Run, call: Call, childId: string, outcome: ChildOutcome): Promise<CallResult> {
    const waiter = call.waiter === undefined ? undefined : run.history[call.waiter];
    if (!outcome.childMessage || !waiter) return outcome.result;
    const text = await readOrEmpty(path.join(store.artifactsDir(childId), outcome.childMessage));
    const artifactsDir = store.artifactsDir(run.id);
    await mkdir(artifactsDir, { recursive: true });
    const name = await writeNewFile(artifactsDir, (attempt) => callResultName(waiter.index, call.tool, attempt), messageBody(text));
    const message = await describeArtifact(artifactsDir, name, { stepIndex: waiter.index, stepName: waiter.stepName });
    if (!message) return outcome.result;
    run.current = { ...run.current, artifacts: [...run.current.artifacts.filter((a) => a.name !== name), message] };
    return { ...outcome.result, messageArtifact: name };
  }

  async function writeNewFile(dir: string, nameOf: (attempt: number) => string, text: string): Promise<string> {
    for (let attempt = 1; attempt <= 100; attempt++) {
      const name = nameOf(attempt);
      let file;
      try {
        file = await open(path.join(dir, name), 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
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

  async function syncCalls(run: Run): Promise<boolean> {
    let changed = false;
    for (const call of run.calls ?? []) {
      if (TERMINAL.has(run.status)) break;
      if (call.status === 'ready' && call.childRunId !== undefined) {
        const outcome = childOutcome(await store.runs.get(call.childRunId), call, nowIso());
        if (outcome && outcome.result.state !== 'ready') {
          endHold(call, outcome.result);
          changed = true;
        }
        continue;
      }
      if (call.status !== 'working') continue;
      if (call.childRunId === undefined) {
        changed = true;
        const tool = findTool(run.context.tools, call.tool);
        if (!tool || call.workflowId === undefined) {
          deliver(run, call, failedResult(`no tool is called "${call.tool}" in this run's context`, nowIso()));
          continue;
        }
        try {
          const child = await startChild(run, call, tool);
          call.childRunId = child.id;
        } catch (err) {
          if (!(err instanceof EngineError)) throw err;
          deliver(run, call, failedResult(`tool "${tool.name}" could not start: ${err.message}`, nowIso()));
        }
        continue;
      }
      const child = await store.runs.get(call.childRunId);
      const outcome = childOutcome(child, call, nowIso());
      if (!outcome) continue;
      deliver(run, call, await withMessage(run, call, call.childRunId, outcome));
      changed = true;
    }
    return changed;
  }

  async function syncCaller(run: Run): Promise<boolean> {
    if (!run.parent || TERMINAL.has(run.status)) return false;
    const action = callerAction(run, await store.runs.get(run.parent.runId));
    if (!action) return false;
    if (action.kind === 'cancel') {
      const { killError } = await stopRun(run, 'cancelled');
      endRun(run, 'cancelled', killError ? `${action.reason} (${killError})` : action.reason);
      return true;
    }
    for (const { requestId, input } of action.answers) answerRequest(run, requestId, input, nowIso(), CALLER);
    return true;
  }

  // ---- step dispatch ---------------------------------------------------------

  async function dispatch(run: Run, entry: PendingStep): Promise<void> {
    if (run.history.length >= config.maxStepsPerRun) {
      await failRun(run, 'step limit reached');
      return;
    }
    const { stepId, retry } = entry;
    const gateway = findStep(run, stepId);
    if (isGateway(gateway.kind)) return fireGateway(run, entry, gateway);
    // An answered request makes this dispatch a continuation of the step that asked.
    const continuation = continuationOf(run, entry);
    const failed = retry ? run.history[retry.stepIndex] : undefined;
    if (retry && (!failed || failed.stepId !== stepId || failed.status !== 'failed' || failed.failure?.kind !== 'capacity')) {
      throw new Error('pending retry does not name a failed capacity attempt');
    }
    // A retry and a continuation run on the earlier attempt's runner (continuation.ts).
    const pinned = failed ?? continuation?.asking;
    const step = await stepToDispatch(run, stepId, pinned);
    const index = run.history.length;
    const stepDir = store.stepDir(run.id, index);
    await mkdir(stepDir, { recursive: true });
    // A leftover exit file would make the new step look finished immediately.
    await rm(path.join(stepDir, 'exit'), { force: true });

    // A step with a directory of its own runs there; it never changes the run's cwd.
    const runCwd = runCwdOf(run.current);
    const ownCwd = ownCwdOf(step, runCwd, pinned);
    const cwd = ownCwd ?? runCwd;
    await assertDirectory(cwd, ownCwd === undefined ? undefined : step.name);
    const artifactsDir = store.artifactsDir(run.id);
    await mkdir(artifactsDir, { recursive: true });

    const context: RunContext = structuredClone(run.current);
    const protocol = fsm.protocolFor(run.workflow, step.id, artifactsDir);
    const inv: AgentInvocation = { ...stepFiles(stepDir), cwd };
    const { views: tools, shown } = await toolViews(run);
    const calls = openCallViews(run);
    const env = {
      ...buildEnv(run, index, stepDir, cwd, artifactsDir),
      // The interactive claude driver reads it to stop pointing the model at ASK.
      ...(protocol.ask === false ? { WF_ASK: '0' } : {}),
      WF_TOOLS_JSON: JSON.stringify(tools),
      WF_CALLS_JSON: JSON.stringify(calls),
      ...(continuation ? continuationEnv(continuation) : {}),
    };
    const attempt = (resumed: boolean): Pick<StepRecord, 'continues' | 'retry' | 'from' | 'cwd'> => ({
      ...(continuation ? { continues: continuesOf(continuation, resumed) } : {}),
      ...(retry && failed ? { retry: { of: failed.retry?.of ?? failed.index, attempt: retry.attempt, resumed } } : {}),
      ...(entry.from !== undefined ? { from: entry.from } : {}),
      ...(ownCwd !== undefined ? { cwd: ownCwd } : {}),
    });

    let runner: Runner | undefined;
    if (step.kind === 'agent') {
      const assignment = await requestRunner(step, runnerRequest(`${run.id}/${index}`, step, run.context, pinned));
      if (assignment.kind === 'none') {
        takePending(run, entry);
        await noRunner(run, { index, stepId: step.id, stepName: step.name, kind: step.kind, ...attempt(false), context, protocol }, assignment.reason);
        return;
      }
      runner = assignment.runner;
    }

    let prompt: Prompt | undefined;
    let resumed = false;
    let command: string;
    try {
      if (runner === undefined) {
        command = await scripts.command(inv, step.script);
      } else {
        const adapter = harnesses.get(runner.kind);
        if (failed) ({ command, resumed } = commandForSession(adapter, inv, runner, failed));
        else if (continuation) ({ command, resumed } = continuationCommand(adapter, inv, runner, continuation));
        else command = adapter.command(inv, runner);
        const resumes = continuation !== undefined && !failed && resumed;
        const toolsShown = resumes && sameTools(continuation.asking.tools, shown) ? undefined : tools;
        prompt = fsm.composePrompt({
          step: failed ? stepForRetry(step, failed) : step,
          project: { text: run.context.text, cwd },
          request: run.request,
          context,
          protocol,
          previous: previousOf(run, entry, failed),
          // Retry prompts retain full context and any user answer, even when resuming a session.
          ...(continuation ? { ...promptContinuation(continuation), resumed: failed ? false : resumed } : {}),
          ...(toolsShown !== undefined ? { tools: toolsShown } : {}),
          toolsCwd: run.context.cwd,
          calls,
          caller: run.parent !== undefined && protocol.ask !== false,
        });
        await writeFile(inv.promptFile, fsm.renderPrompt(prompt));
      }
      await executor.ensureSession(run.id, cwd);
    } catch (err) {
      // The broker assigned a runner that never runs: close its assignment, then fail the run.
      if (runner !== undefined) sendReport(run.id, index, runnerRecordOf(runner), { status: 'failed', finishedAt: nowIso() });
      throw err;
    }

    const rec: StepRecord = {
      index,
      stepId: step.id,
      stepName: step.name,
      kind: step.kind,
      ...(runner ? { runner: runnerRecordOf(runner) } : {}),
      ...attempt(resumed),
      tools: shown,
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
      await failRun(run, rec.error, rec);
    }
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

  /**
   * One tick of a run: finish every running record whose exit file exists (or whose session is
   * gone), then act on each in history order, dispatch pending entries, and settle the status.
   * Returns true if the run changed.
   */
  async function advance(run: Run): Promise<boolean> {
    const finished = await finishRunning(run);
    for (const rec of finished) {
      if (TERMINAL.has(run.status)) break;
      await afterStep(run, rec);
    }
    const called = await syncCalls(run);
    const dispatched = await dispatchPending(run);
    const settled = await settle(run);
    return finished.length > 0 || called || dispatched || settled;
  }

  /** Finishes every running record that ended. The session is asked at most once, and only when a record has no exit file. */
  async function finishRunning(run: Run): Promise<StepRecord[]> {
    const finished: StepRecord[] = [];
    let alive: boolean | undefined;
    for (const rec of running(run)) {
      const stepDir = store.stepDir(run.id, rec.index);
      let exitCode = await executor.stepExit(stepDir);
      let lostSession = false;
      if (exitCode === undefined) {
        alive ??= await executor.isSessionAlive(run.id);
        if (alive) continue;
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

  /**
   * Dispatches pending entries in order while the run goes on, no pause is requested and fewer than
   * config.maxParallel records run. An entry whose retry deadline is ahead is skipped, not waited on.
   * Entries queued meanwhile (a split's branches) are dispatched in the same pass.
   */
  async function dispatchPending(run: Run): Promise<boolean> {
    let changed = false;
    let i = 0;
    while (i < run.pending.length && !TERMINAL.has(run.status) && !run.pauseRequested && running(run).length < config.maxParallel) {
      const entry = run.pending[i];
      if (entry.retry && now() < Date.parse(entry.retry.notBefore)) {
        i++;
        continue;
      }
      await dispatch(run, entry);
      changed = true;
      if (run.pending[i] === entry) i++;
    }
    return changed;
  }

  /**
   * The run's status from what is left: running while anything runs, a call works or anything waits
   * for dispatch (paused when a pause is requested and nothing runs or works), waiting while only
   * requests are open, done when nothing is left (an open call is released then), failed when a join
   * still waits for a branch that will never come.
   */
  async function settle(run: Run): Promise<boolean> {
    if (TERMINAL.has(run.status)) return false;
    const before = run.status;
    if (running(run).length > 0 || workingCalls(run).length > 0) run.status = 'running';
    else if (run.pending.length > 0) run.status = run.pauseRequested ? 'paused' : 'running';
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
    try {
      await failRun(run, message);
      await save(run);
    } catch (saveErr) {
      console.error(`[engine] run ${run.id}: could not record failure (${message}):`, saveErr);
    }
  }

  function ticks(run: Run): boolean {
    return run.status === 'running' || run.status === 'paused' || (run.status === 'waiting' && run.parent !== undefined);
  }

  async function tickRun(runId: string): Promise<void> {
    const run = await store.runs.get(runId);
    if (!run || !ticks(run)) return;
    // Requests are only appended, so the ones past this count were raised in this tick.
    const known = run.requests.length;
    try {
      const synced = await syncCaller(run);
      const advanced = TERMINAL.has(run.status) ? false : await advance(run);
      if (!synced && !advanced) return;
      await save(run);
    } catch (err) {
      await failFromError(run, err);
      return;
    }
    // Announce after the save, so a hook that reads GET /requests sees the request.
    for (const request of run.requests.slice(known)) announce(run, request);
  }

  /** Runs config.onRequest for a request a step raised in this tick, unless it is the caller's. Never fails the run. */
  function announce(run: Run, request: Request): void {
    if (!config.onRequest || request.to === CALLER) return;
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

  async function tickAll(): Promise<void> {
    let runs: Run[];
    try {
      runs = await store.runs.list();
    } catch (err) {
      console.error('[engine] tick: could not list runs:', err);
      return;
    }
    for (const r of runs) {
      if (!ticks(r)) continue;
      try {
        await withLock(r.id, () => tickRun(r.id));
      } catch (err) {
        console.error(`[engine] tick: run ${r.id}:`, err);
      }
    }
  }

  let inFlight: Promise<void> | undefined;

  // Overlapping calls (e.g. a slow tick under setInterval) join the pass already running.
  function tick(): Promise<void> {
    if (!inFlight) {
      inFlight = tickAll().finally(() => {
        inFlight = undefined;
      });
    }
    return inFlight;
  }

  // ---- public API --------------------------------------------------------------

  /** The broker's catalog for start; 503 when it cannot be read. */
  async function startCatalog(): Promise<Catalog> {
    try {
      return await broker.catalog();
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
  ): Promise<Run> {
    const catalog = needsCatalog(workflow) ? await startCatalog() : NO_CATALOG;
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
    const now = nowIso();
    const run: Run = {
      id: init.id,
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
      createdAt: now,
      updatedAt: now,
    };
    await store.runs.put(run);
    return run;
  }

  async function start(opts: StartRunOptions): Promise<Run> {
    const workflow = await store.workflows.get(opts.workflowId);
    if (!workflow) throw new EngineError(404, `workflow ${opts.workflowId} not found`);
    const context = await store.contexts.get(opts.contextId);
    if (!context) throw new EngineError(404, `context ${opts.contextId} not found`);
    return createRun(workflow, context, { id: randomUUID(), request: opts.request ?? '', variables: opts.variables ?? {} });
  }

  async function startChild(caller: Run, call: Call, tool: Tool): Promise<Run> {
    await save(caller);
    const existing = await store.runs.get(call.id);
    if (existing) return existing;
    let workflow: Workflow | undefined;
    try {
      workflow = await store.workflows.get(tool.workflowId);
    } catch (err) {
      throw new EngineError(409, `could not read workflow ${tool.workflowId}: ${errorText(err)}`);
    }
    if (!workflow) throw new EngineError(404, `workflow ${tool.workflowId} not found`);
    const seen = caller.history[call.stepIndex]?.tools?.find((t) => t.workflowId === tool.workflowId && toolKey(t.name) === toolKey(tool.name));
    if (seen && seen.version !== workflow.version) {
      throw new EngineError(
        409,
        `its workflow changed after the step was shown it (version ${seen.version}, now ${workflow.version}); the step sees the current listing when it continues`,
      );
    }
    return createRun(workflow, caller.context, {
      id: call.id,
      request: '',
      variables: { ...tool.fixed, ...call.input },
      parent: { runId: caller.id, callId: call.id, tool: tool.name, chain: lineage(caller) },
    });
  }

  function pause(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      if (run.status === 'waiting') throw new EngineError(409, 'cannot pause a waiting run: answer the open request');
      if (run.status !== 'running') throw new EngineError(409, `cannot pause a ${run.status} run`);
      if (!run.pauseRequested) {
        run.pauseRequested = true;
        await save(run);
      }
      return run;
    });
  }

  function resume(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot resume a ${run.status} run`);
      if (run.status === 'waiting') throw new EngineError(409, 'cannot resume a waiting run: answer the open request');
      if (run.status === 'running' && !run.pauseRequested) return run;
      run.pauseRequested = false;
      run.status = 'running';
      await save(run);
      return run;
    });
  }

  function cancel(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
      if (TERMINAL.has(run.status)) throw new EngineError(409, `cannot cancel a ${run.status} run`);
      const { killError } = await stopRun(run, 'cancelled');
      endRun(run, 'cancelled', killError);
      await save(run);
      return run;
    });
  }

  // ---- requests ----------------------------------------------------------------

  /** Runs `fn` on the run that holds request `requestId`, under that run's lock, and saves it. 404 when no run has it. */
  async function withRequestRun(requestId: string, fn: (run: Run) => void | Promise<void>): Promise<Run> {
    const holder = (await store.runs.list()).find((r) => r.requests.some((q) => q.id === requestId));
    if (!holder) throw new EngineError(404, `request ${requestId} not found`);
    return withLock(holder.id, async () => {
      const run = await loadRun(holder.id);
      await fn(run);
      await save(run);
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
        const target = live.requests.find((r) => r.id === request.id)!;
        target.review = request.review;
        if (input && target.status === 'open') {
          answerRequest(live, target.id, input, nowIso());
          target.review!.settled = true;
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
    reviewPass ??= store.runs.list().then(async (runs) => {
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
    return withRequestRun(requestId, (run) => {
      answerRequest(run, requestId, input, nowIso());
    });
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
    let top: Run | undefined;
    const seen = new Set([run.id]);
    for (let r = run; r.parent && byId.has(r.parent.runId) && !seen.has(r.parent.runId); ) {
      seen.add(r.parent.runId);
      r = byId.get(r.parent.runId)!;
      top = r;
    }
    return top;
  }

  async function requests(status: RequestStatusFilter): Promise<RequestSummary[]> {
    if (!REQUEST_STATUS_FILTERS.includes(status)) {
      throw new EngineError(400, `unknown request status "${status}" (expected one of: ${REQUEST_STATUS_FILTERS.join(', ')})`);
    }
    const runs = await store.runs.list();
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

  function attachCommand(runId: string): string {
    return executor.attachCommand(runId);
  }

  return { start, pause, resume, cancel, answer, decline, requests, tick, syncReviews, stepLog, stepPrompt, artifact, attachCommand };
}
