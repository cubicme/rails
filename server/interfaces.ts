// Module contracts for the server. Each module implements exactly one of these
// and depends on the others only through these interfaces.
//
// Dependency direction (arrows = "uses"):
//
//   api ──> RunService (engine) ──> Store, AgentAllocator, AgentRegistry, ScriptRunner, Executor, Fsm
//   api ──> Store, AgentAllocator
//
// Store, AgentAllocator, AgentRegistry, ScriptRunner, Executor and Fsm do not depend on each other.

import type {
  AgentId,
  AgentUsage,
  Context,
  ModelSettings,
  Run,
  Step,
  Vars,
  Workflow,
} from '../shared/types';

// ---------------------------------------------------------------------------
// Store: persistence only. No validation beyond shape, no business rules.
// ---------------------------------------------------------------------------

export interface Collection<T extends { id: string }> {
  list(): Promise<T[]>;
  get(id: string): Promise<T | undefined>;
  /** Insert or replace. */
  put(item: T): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface Store {
  contexts: Collection<Context>;
  workflows: Collection<Workflow>;
  runs: Collection<Run>;
  /** Absolute directory holding per-run files. Created on demand. */
  runDir(runId: string): string;
  /** Absolute directory for one step of a run: <runDir>/steps/<index>. Created on demand. */
  stepDir(runId: string, index: number): string;
}

// ---------------------------------------------------------------------------
// AgentAllocator: the "agent service". Decides which agent serves a step.
// ---------------------------------------------------------------------------

export interface AllocationRequest {
  preferred: AgentId;
  runId: string;
  stepId: string;
}

export interface Allocation {
  agent: AgentId;
  preferred: AgentId;
  isFallback: boolean;
  /** Human-readable, stored on the StepRecord. */
  reason: string;
}

export interface AgentAllocator {
  /**
   * Returns the preferred agent while it has weekly quota left, otherwise the
   * configured fallback if it has quota, otherwise the preferred agent anyway
   * with a reason saying quota is exceeded. Never throws for a known agent.
   */
  allocate(req: AllocationRequest): Promise<Allocation>;
  /** Count one dispatch against the agent's weekly quota. */
  recordUsage(agent: AgentId, runId: string): Promise<void>;
  usage(): Promise<Record<AgentId, AgentUsage>>;
}

// ---------------------------------------------------------------------------
// AgentRegistry / AgentAdapter: how to invoke each CLI agent and read its result.
// Adapters know nothing about tmux, the FSM or the store.
// ---------------------------------------------------------------------------

export interface AgentInvocation {
  /** Absolute path of the prompt to feed the agent. */
  promptFile: string;
  /** Absolute path where the adapter's command must tee its raw output. */
  logFile: string;
  /** Absolute path where the agent's final message must end up (adapter-specific). */
  lastMessageFile: string;
  /** Working directory the command runs in. */
  cwd: string;
}

export interface AgentAdapter {
  id: AgentId;
  /**
   * A bash command line that runs the agent non-interactively on the prompt,
   * writes raw output to logFile, and exits with the agent's exit code.
   * Must not contain `cd`; the executor sets cwd. `settings` become agent-specific
   * flags in the template's {model_args}; throws when settings are given but the
   * template has no {model_args}, rather than silently running the default model.
   */
  command(inv: AgentInvocation, settings: ModelSettings): string;
  /**
   * Extracts the agent's final assistant message after the command finished.
   * Returns undefined when no message can be found.
   */
  readLastMessage(inv: AgentInvocation): Promise<string | undefined>;
}

export interface AgentRegistry {
  get(id: AgentId): AgentAdapter;
  ids(): AgentId[];
}

/**
 * Runs a script step. Same shape as an agent adapter so the engine treats both
 * alike: build a command, run it through the executor, read the last message.
 */
export interface ScriptRunner {
  /**
   * Writes `scriptSource` to `<dirname(promptFile)>/script.sh` and returns a bash
   * command that runs it and tees stdout+stderr to logFile, exiting with the
   * script's exit code.
   */
  command(inv: AgentInvocation, scriptSource: string): Promise<string>;
  /** The script's full log (stdout+stderr), trimmed; undefined when no log exists. */
  readLastMessage(inv: AgentInvocation): Promise<string | undefined>;
}

// ---------------------------------------------------------------------------
// Executor: runs step commands inside tmux and reports completion.
// One tmux session per run, one window per step. Windows stay open after exit
// (remain-on-exit) so the user can inspect scrollback.
// ---------------------------------------------------------------------------

export interface RunStepOptions {
  session: string;
  /** e.g. step-3 */
  windowName: string;
  cwd: string;
  /** Bash command line from AgentAdapter.command or ScriptRunner.command. */
  command: string;
  /** Exported in run.sh before the command. Values are single-quote escaped by the executor. */
  env?: Record<string, string>;
  /** Directory where the executor writes run.sh and, on completion, `exit` (the numeric exit code). */
  stepDir: string;
}

export interface Executor {
  /** Create the detached session if missing. Idempotent. */
  ensureSession(session: string, cwd: string): Promise<void>;
  /** Start the command in a new window and return immediately. */
  runStep(opts: RunStepOptions): Promise<void>;
  /** Exit code once the step finished, undefined while running or not started. */
  stepExit(stepDir: string): Promise<number | undefined>;
  isSessionAlive(session: string): Promise<boolean>;
  /** Kills the session and everything in it. Idempotent. */
  killSession(session: string): Promise<void>;
  /** e.g. `tmux attach -t wf-abc123` */
  attachCommand(session: string): string;
}

// ---------------------------------------------------------------------------
// Fsm: pure functions over workflow + agent output. No I/O.
// ---------------------------------------------------------------------------

export interface PromptInput {
  context: Context;
  step: Step;
  /** Directory the agent runs in: vars.cwd if set, else context.cwd. Stated in the prompt. */
  cwd: string;
  /** Run-level dispatch; only set for the initial step. Appended after step.dispatch. */
  runDispatch?: string;
  vars: Vars;
  /**
   * The step that led here, if any. Lets a step that is re-entered (e.g. an
   * implementer sent back by a reviewer) see why.
   */
  previous?: { stepName: string; outcome?: string; lastMessage?: string };
  /** From Fsm.allowedOutcomes. When length >= 2 the prompt must demand an OUTCOME line. */
  allowedOutcomes: string[];
}

export interface ParsedResult {
  /** Value of the last `OUTCOME: <label>` line, trimmed, original case. */
  outcome?: string;
  /** Parsed from the last `VARS: {json}` line. Values coerced to strings. Empty when absent or invalid. */
  vars: Vars;
}

export type Transition =
  | { kind: 'next'; stepId: string; edgeId: string }
  | { kind: 'done' }
  | { kind: 'fail'; reason: string };

export interface Fsm {
  /**
   * Builds the full prompt:
   *   # Project context      (context.text, then `Working directory: <cwd>`)
   *   # Task                 (step.dispatch, then runDispatch if present)
   *   # Previous step        (name, outcome, last message; omitted for the first step)
   *   # Variables            (one `key: value` per line, omitted when empty)
   *   # How to finish        (always ask for optional VARS line and mention the reserved `cwd` key;
   *                           demand `OUTCOME: <one of ...>` when allowedOutcomes.length >= 2)
   */
  composePrompt(input: PromptInput): string;
  parseResult(lastMessage: string | undefined): ParsedResult;
  /** Outgoing edge labels excluding '', '*' and 'error'. */
  allowedOutcomes(workflow: Workflow, stepId: string): string[];
  /**
   * Rules, in order:
   *  1. exitCode !== 0        -> edge 'error' if present, else fail("agent exited <code>")
   *  2. no outgoing edges     -> done
   *  3. one outgoing edge     -> next (label ignored unless it is 'error')
   *  4. outcome matches label (case-insensitive) -> next
   *  5. edge '*' present      -> next
   *  6. otherwise             -> fail("no edge for outcome <x>")
   */
  transition(
    workflow: Workflow,
    stepId: string,
    result: { exitCode: number; parsed: ParsedResult },
  ): Transition;
}

// ---------------------------------------------------------------------------
// RunService: the engine. Owns run lifecycle and the periodic tick.
// ---------------------------------------------------------------------------

export interface StartRunOptions {
  workflowId: string;
  contextId: string;
  initialDispatch: string;
}

export interface RunService {
  /** Snapshots workflow + context, sets pendingStepId = initialStepId, status running. Does not dispatch. */
  start(opts: StartRunOptions): Promise<Run>;
  /** Sets pauseRequested. Takes effect at the next step boundary. 409 semantics if not running. */
  pause(runId: string): Promise<Run>;
  /** Clears pauseRequested, status running. If a step is pending it is dispatched on the next tick. */
  resume(runId: string): Promise<Run>;
  /** Kills the tmux session, marks the running step failed, status cancelled. */
  cancel(runId: string): Promise<Run>;
  /**
   * One pass over all runs with status running or paused:
   *  - running step finished  -> read last message, parse, record, merge vars,
   *                              transition -> set pendingStepId / done / failed
   *  - pendingStepId set and status running and !pauseRequested
   *                           -> fail if history.length >= config.maxStepsPerRun;
   *                              cwd = vars.cwd ?? context.cwd;
   *                              env = WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD,
   *                                    WF_VARS_JSON, WF_VAR_<KEY> for each var;
   *                              agent step: allocate, compose prompt (previous = last
   *                                finished record), write prompt file, adapter.command,
   *                                recordUsage;
   *                              script step: scriptRunner.command, no allocation,
   *                                StepRecord.agent = preferredAgent, reason "script";
   *                              executor.runStep, push StepRecord(running)
   *  - pendingStepId set and pauseRequested -> status paused
   * Must be safe to call repeatedly and after a server restart.
   */
  tick(): Promise<void>;
  /** Tail of the raw log file for a step. */
  stepLog(runId: string, index: number, tailBytes?: number): Promise<string>;
  attachCommand(runId: string): string;
}

// ---------------------------------------------------------------------------
// Config shape (config.json at repo root).
// ---------------------------------------------------------------------------

export interface AgentConfig {
  /**
   * Bash command template. Placeholders: {prompt_file} {log_file} {last_message_file} {cwd},
   * and {model_args} for the step's model and effort flags (empty when the step has none).
   * Used by the CLI adapters so the user can change flags without code changes.
   */
  command: string;
  weeklyQuota: number;
}

export interface AppConfig {
  port: number;
  tickMs: number;
  /** A run that would dispatch more steps than this fails with "step limit reached". Guards loops. */
  maxStepsPerRun: number;
  agents: Record<AgentId, AgentConfig>;
  fallback: Partial<Record<AgentId, AgentId>>;
}
