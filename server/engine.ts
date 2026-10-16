// Engine (RunService): owns run lifecycle. tick() advances every active run one boundary
// at a time; start/pause/resume/cancel are the only other mutations. All mutations of one
// run are serialized through a per-run lock so a tick never overwrites an API change.

import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RESERVED_VARS } from '../shared/types';
import type { ModelSettings, Run, Step, StepRecord, Vars } from '../shared/types';
import type {
  AgentAllocator,
  AgentInvocation,
  AgentRegistry,
  AppConfig,
  Executor,
  Fsm,
  RunService,
  ScriptRunner,
  StartRunOptions,
  Store,
} from './interfaces';
import { settingsForAgent } from './modelSettings';

export interface EngineDeps {
  store: Store;
  allocator: AgentAllocator;
  agents: AgentRegistry;
  scripts: ScriptRunner;
  executor: Executor;
  fsm: Fsm;
  config: AppConfig;
}

/** Error with an HTTP-ish status: 404 unknown run/workflow/context, 409 invalid state. */
export class EngineError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'EngineError';
    this.status = status;
  }
}

export const DEFAULT_LOG_TAIL_BYTES = 20_000;
/** Exit code recorded when a step's tmux session vanished without writing an exit file. */
export const LOST_SESSION_EXIT_CODE = 137;

const TERMINAL: ReadonlySet<Run['status']> = new Set(['done', 'failed', 'cancelled']);

export function sessionName(runId: string): string {
  return `wf-${runId}`;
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

function lastRunning(run: Run): StepRecord | undefined {
  for (let i = run.history.length - 1; i >= 0; i--) {
    if (run.history[i].status === 'running') return run.history[i];
  }
  return undefined;
}

function stepFiles(stepDir: string) {
  return {
    promptFile: path.join(stepDir, 'prompt.md'),
    logFile: path.join(stepDir, 'log.txt'),
    lastMessageFile: path.join(stepDir, 'last.md'),
  };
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

export function createEngine(deps: EngineDeps): RunService {
  const { store, allocator, agents, scripts, executor, fsm, config } = deps;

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

  /** vars.cwd when set (non-empty), else the context's cwd. */
  function cwdFor(run: Run): string {
    return run.vars[RESERVED_VARS.cwd] || run.context.cwd;
  }

  /** A relative or ~ `cwd` var is resolved against the directory of the step that set it. */
  function normalizeVarsOut(vars: Vars, stepCwd: string): Vars {
    const out = { ...vars };
    const raw = out[RESERVED_VARS.cwd]?.trim();
    if (raw) {
      const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
      out[RESERVED_VARS.cwd] = path.resolve(stepCwd, expanded);
    }
    return out;
  }

  async function assertDirectory(dir: string): Promise<void> {
    let ok = false;
    try {
      ok = path.isAbsolute(dir) && (await stat(dir)).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`working directory does not exist: ${dir}`);
  }

  function buildEnv(run: Run, index: number, stepDir: string, cwd: string): Record<string, string> {
    const env: Record<string, string> = {
      WF_RUN_ID: run.id,
      WF_STEP_INDEX: String(index),
      WF_STEP_DIR: stepDir,
      WF_CWD: cwd,
      WF_VARS_JSON: JSON.stringify(run.vars),
    };
    for (const [key, value] of Object.entries(run.vars)) env[varEnvName(key)] = value;
    return env;
  }

  function findStep(run: Run, stepId: string): Step {
    const step = run.workflow.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`step ${stepId} not found in workflow`);
    return step;
  }

  function endRun(run: Run, status: 'done' | 'failed', error?: string): void {
    run.status = status;
    run.pendingStepId = null;
    run.pauseRequested = false;
    if (error !== undefined) run.error = error;
  }

  // ---- step completion -------------------------------------------------------

  async function finishStep(run: Run, rec: StepRecord, exitCode: number, lostSession: boolean): Promise<void> {
    const step = findStep(run, rec.stepId);
    const stepCwd = cwdFor(run); // vars only change when a step finishes, so this is the step's cwd
    const inv: AgentInvocation = { ...stepFiles(store.stepDir(run.id, rec.index)), cwd: stepCwd };

    const errors: string[] = [];
    if (lostSession) errors.push('tmux session ended before the step wrote an exit code');

    let lastMessage: string | undefined;
    try {
      lastMessage =
        step.kind === 'script'
          ? await scripts.readLastMessage(inv)
          : await agents.get(rec.agent).readLastMessage(inv);
    } catch (err) {
      errors.push(`could not read last message: ${errorText(err)}`);
    }
    if (lastMessage !== undefined) {
      // Keep last.md as the canonical copy; never clobber what the adapter wrote itself.
      await writeFile(inv.lastMessageFile, lastMessage, { flag: 'wx' }).catch(() => undefined);
    }

    const parsed = fsm.parseResult(lastMessage);
    const varsOut = normalizeVarsOut(parsed.vars, stepCwd);

    rec.finishedAt = nowIso();
    rec.exitCode = exitCode;
    rec.status = exitCode === 0 ? 'succeeded' : 'failed';
    if (parsed.outcome !== undefined) rec.outcome = parsed.outcome;
    if (lastMessage !== undefined) rec.lastMessage = lastMessage;
    rec.varsOut = varsOut;
    if (errors.length) rec.error = errors.join('; ');

    run.vars = { ...run.vars, ...varsOut };

    const t = fsm.transition(run.workflow, rec.stepId, { exitCode, parsed: { ...parsed, vars: varsOut } });
    if (t.kind === 'next') run.pendingStepId = t.stepId;
    else if (t.kind === 'done') endRun(run, 'done');
    else endRun(run, 'failed', t.reason);
  }

  // ---- step dispatch ---------------------------------------------------------

  async function dispatch(run: Run, stepId: string): Promise<void> {
    if (run.history.length >= config.maxStepsPerRun) {
      endRun(run, 'failed', 'step limit reached');
      return;
    }
    const step = findStep(run, stepId);
    const index = run.history.length;
    const stepDir = store.stepDir(run.id, index);
    await mkdir(stepDir, { recursive: true });
    // A leftover exit file would make the new step look finished immediately.
    await rm(path.join(stepDir, 'exit'), { force: true });

    const cwd = cwdFor(run);
    await assertDirectory(cwd);
    const inv: AgentInvocation = { ...stepFiles(stepDir), cwd };
    const env = buildEnv(run, index, stepDir, cwd);

    let agent = step.agent;
    let allocationReason = 'script';
    let settings: ModelSettings = {};
    let command: string;
    if (step.kind === 'script') {
      command = await scripts.command(inv, step.script);
    } else {
      const allocation = await allocator.allocate({ preferred: step.agent, runId: run.id, stepId: step.id });
      agent = allocation.agent;
      allocationReason = allocation.reason;
      const adapter = agents.get(agent);
      const previousRec = [...run.history].reverse().find((r) => r.status !== 'running');
      const initialDispatch = run.initialDispatch?.trim();
      const prompt = fsm.composePrompt({
        context: run.context,
        step,
        cwd,
        runDispatch: step.id === run.workflow.initialStepId && initialDispatch ? initialDispatch : undefined,
        vars: run.vars,
        previous: previousRec
          ? { stepName: previousRec.stepName, outcome: previousRec.outcome, lastMessage: previousRec.lastMessage }
          : undefined,
        allowedOutcomes: fsm.allowedOutcomes(run.workflow, step.id),
      });
      await writeFile(inv.promptFile, prompt);
      settings = settingsForAgent(step, agent);
      command = adapter.command(inv, settings);
      await allocator.recordUsage(agent, run.id);
    }

    await executor.ensureSession(run.tmuxSession, cwd);

    const rec: StepRecord = {
      index,
      stepId: step.id,
      stepName: step.name,
      preferredAgent: step.agent,
      agent,
      allocationReason,
      ...settings,
      startedAt: nowIso(),
      status: 'running',
    };
    run.history.push(rec);
    run.pendingStepId = null;
    // Persist before launching: after a crash a recorded-but-unstarted step is recoverable
    // (cancel), whereas an unrecorded-but-started one would be dispatched twice.
    await save(run);

    try {
      await executor.runStep({ session: run.tmuxSession, windowName: `step-${index}`, cwd, command, env, stepDir });
    } catch (err) {
      rec.status = 'failed';
      rec.finishedAt = nowIso();
      rec.error = `could not start step: ${errorText(err)}`;
      endRun(run, 'failed', rec.error);
    }
  }

  // ---- tick ------------------------------------------------------------------

  /** Advances one run by at most one completion and one dispatch. Returns true if it changed. */
  async function advance(run: Run): Promise<boolean> {
    let changed = false;

    const running = lastRunning(run);
    if (running) {
      const stepDir = store.stepDir(run.id, running.index);
      let exitCode = await executor.stepExit(stepDir);
      let lostSession = false;
      if (exitCode === undefined) {
        if (await executor.isSessionAlive(run.tmuxSession)) return false;
        // The step may have finished between the two checks.
        exitCode = await executor.stepExit(stepDir);
        if (exitCode === undefined) {
          exitCode = LOST_SESSION_EXIT_CODE;
          lostSession = true;
        }
      }
      await finishStep(run, running, exitCode, lostSession);
      changed = true;
    }

    if (run.status !== 'running') return changed;

    if (run.pendingStepId) {
      if (run.pauseRequested) run.status = 'paused';
      else await dispatch(run, run.pendingStepId);
      return true;
    }

    if (!lastRunning(run)) {
      endRun(run, 'failed', 'run has no pending or running step');
      return true;
    }
    return changed;
  }

  async function failFromError(run: Run, err: unknown): Promise<void> {
    const message = errorText(err);
    try {
      for (const rec of run.history) {
        if (rec.status !== 'running') continue;
        rec.status = 'failed';
        rec.finishedAt = nowIso();
        rec.error = message;
      }
      endRun(run, 'failed', message);
      await save(run);
    } catch (saveErr) {
      console.error(`[engine] run ${run.id}: could not record failure (${message}):`, saveErr);
    }
  }

  async function tickRun(runId: string): Promise<void> {
    const run = await store.runs.get(runId);
    if (!run || (run.status !== 'running' && run.status !== 'paused')) return;
    try {
      if (await advance(run)) await save(run);
    } catch (err) {
      await failFromError(run, err);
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
      if (r.status !== 'running' && r.status !== 'paused') continue;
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

  async function start(opts: StartRunOptions): Promise<Run> {
    const workflow = await store.workflows.get(opts.workflowId);
    if (!workflow) throw new EngineError(404, `workflow ${opts.workflowId} not found`);
    const context = await store.contexts.get(opts.contextId);
    if (!context) throw new EngineError(404, `context ${opts.contextId} not found`);
    const initial = workflow.initialStepId;
    if (!initial || !workflow.steps.some((s) => s.id === initial)) {
      throw new EngineError(409, `workflow ${workflow.name} has no valid initial step`);
    }
    const id = randomUUID();
    const now = nowIso();
    const run: Run = {
      id,
      workflowId: workflow.id,
      workflow: structuredClone(workflow),
      contextId: context.id,
      context: structuredClone(context),
      initialDispatch: opts.initialDispatch ?? '',
      status: 'running',
      vars: {},
      pendingStepId: initial,
      pauseRequested: false,
      history: [],
      tmuxSession: sessionName(id),
      createdAt: now,
      updatedAt: now,
    };
    await store.runs.put(run);
    return run;
  }

  function pause(runId: string): Promise<Run> {
    return withLock(runId, async () => {
      const run = await loadRun(runId);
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
      let killError: string | undefined;
      try {
        await executor.killSession(run.tmuxSession);
      } catch (err) {
        killError = `could not kill tmux session: ${errorText(err)}`;
      }
      for (const rec of run.history) {
        if (rec.status !== 'running') continue;
        rec.status = 'failed';
        rec.finishedAt = nowIso();
        rec.error = 'cancelled';
      }
      run.status = 'cancelled';
      run.pendingStepId = null;
      run.pauseRequested = false;
      if (killError) run.error = killError;
      await save(run);
      return run;
    });
  }

  async function stepLog(runId: string, index: number, tailBytes?: number): Promise<string> {
    const run = await loadRun(runId);
    if (!Number.isInteger(index) || !run.history.some((r) => r.index === index)) {
      throw new EngineError(404, `run ${runId} has no step ${index}`);
    }
    const bytes = tailBytes !== undefined && Number.isFinite(tailBytes) && tailBytes > 0
      ? Math.floor(tailBytes)
      : DEFAULT_LOG_TAIL_BYTES;
    return readTail(stepFiles(store.stepDir(runId, index)).logFile, bytes);
  }

  function attachCommand(runId: string): string {
    return executor.attachCommand(sessionName(runId));
  }

  return { start, pause, resume, cancel, tick, stepLog, attachCommand };
}
