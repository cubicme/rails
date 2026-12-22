// Module contracts for the server. Each module implements exactly one of these
// and depends on the others only through these interfaces.
//
// Dependency direction (arrows = "uses"):
//
//   api ──> RunService (engine) ──> Store, BrokerClient, HarnessAdapters,
//                                   ScriptRunner, WorkloadPort, Fsm, validateWorkflow
//   api ──> Store, BrokerClient, validateWorkflow
//   api ──> TerminalAccessService (terminal/access.ts) ──> Store (reads runs only), TerminalHost, WorkloadPort, TerminalRecords
//   api ──> domain/standing.ts (pure): the RunView that every run route answers with, read from the attempts as the domain keeps them
//   WorkloadPort (launch and interactive close) ──> TerminalReplacements (the same TerminalRecords instance)
//   web ──> shared/* only (validateWorkflow for editor warnings)
//
// Store, BrokerClient, HarnessAdapters, ScriptRunner, WorkloadPort and Fsm
// do not depend on each other. validateWorkflow (shared/validate.ts) is pure.
// WorkloadPort (workload/) has its windows opened by a TerminalHost (terminal/), which knows nothing of attempts.
// TerminalAccessService is what the owner sees of a run's terminal: its own record (<runDir>/terminal.json) with the run's
// name, the session its launches were bound to and what was seen there. Each saved change of that record has a higher revision,
// which its view carries so that the page can order views of the run. It never writes a run, and the engine never waits for it.
// TerminalReplacements is the part of that record that launch and interactive close share (terminal/records.ts): the session that
// the run's latest launch goes to, which the launch itself saves, and that another server took the place of a binding. Whoever
// sees that first saves it, and neither types into nor repairs that binding again.

import type { AnswerInput, ConfirmEndedInput, RequestStatusFilter, RequestSummary } from '../shared/api';
import type { LaunchAnswer, Observation } from '../shared/attempt';
import type { CloseState } from '../shared/close';
import type { Assignment, AttemptReport, Catalog, HarnessKind, Runner, RunnerRequest, TokenUsage } from '../shared/broker';
import type {
  AgentFailure,
  Answer,
  CallResult,
  Context,
  OpenCallView,
  Prompt,
  Protocol,
  Report,
  Request,
  Run,
  RunContext,
  Step,
  ToolView,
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
  /** get and list require the exact stored ID before migration. A filesystem alias
   * is a missing run, so engine and terminal decisions share the same run key. */
  runs: Collection<Run> & {
    /** Opaque revision of each readable run file. Stores without revisions use list(). */
    versions?(): Promise<Map<string, string>>;
  };
  /** Absolute directory holding per-run files. Created on demand. */
  runDir(runId: string): string;
  /** Absolute directory for one step of a run: <runDir>/steps/<index>. Created on demand. */
  stepDir(runId: string, index: number): string;
  /** Absolute directory for a run's artifacts: <runDir>/artifacts. Created on demand. */
  artifactsDir(runId: string): string;
}

// ---------------------------------------------------------------------------
// AgentInvocation: the files and directory of one agent or script step. Harness adapters and the
// script runner know nothing about tmux, the Fsm or the store.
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

/**
 * Runs a script step. Same shape as a harness adapter so the engine treats both
 * alike: build a command, run it through the workload port, read the last message.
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
// A legacy step has no supervisor or durable terminal identity. It can only be observed or stopped.
export interface LegacyStep { stepDir: string; runId: string; index: number; startedAt: string }
export interface LegacyWorkload {
  observe(step: LegacyStep): Promise<Observation>;
  /** Signal only verified work in the original run.sh tree. A path or environment match alone only blocks replay. */
  stop(step: LegacyStep, force: boolean): Promise<Observation>;
}

// ---------------------------------------------------------------------------
// WorkloadPort: runs the work of an attempt, looks at it and stops it. It returns facts, and
// server/domain/attempt.ts decides what they mean. It knows that work is started in a terminal, but never
// asks the terminal whether the work runs.
// ---------------------------------------------------------------------------

export interface AttemptRef {
  /** The WF_STEP_DIR of the step's processes, spelled the same way. */
  stepDir: string;
  attemptId: string;
}

export interface WorkloadSpec {
  cwd: string;
  /** Bash command line from HarnessAdapter.command or ScriptRunner.command. Its exit code is the attempt's. */
  command: string;
  /** Exported before the command. */
  env?: Record<string, string>;
}

/** Where to show the attempt. */
export interface TerminalPlan {
  /** The name of the terminal server's socket, as saved on the run. */
  socket: string;
  runId: string;
  label: string;
  cwd: string;
}

/** Where an attempt was launched. `none`: it was not launched yet, or its file is gone. */
export type TerminalLookup = { kind: 'known'; terminal: TerminalSession } | { kind: 'none' } | { kind: 'unknown'; why: string };

export interface WorkloadPort {
  /** Writes what the attempt needs. Once, before the first launch: an attempt whose files are gone must not be made anew. */
  prepare(ref: AttemptRef, spec: WorkloadSpec): Promise<void>;
  /**
   * Has the attempt's supervisor started in a terminal. May be repeated: the work runs at most once, and not at all
   * after a withdrawal. An attempt that was already claimed or withdrawn is `sent` without another window.
   * The session is saved for the run (TerminalReplacements.bindLaunch) and with the attempt (terminalOf) before anything is sent
   * to it. From then on the attempt is launched on that server only, until that server has ended.
   */
  launch(ref: AttemptRef, plan: TerminalPlan): Promise<LaunchAnswer>;
  /** The session that the attempt was last launched in, also when that launch was never answered. */
  terminalOf(ref: AttemptRef): Promise<TerminalLookup>;
  /** Changes nothing. Works without any terminal. */
  observe(ref: AttemptRef): Promise<Observation>;
  /**
   * Makes sure that an unclaimed attempt never starts. A claim that came first stands. Repeat it on `unknown`: without a
   * claim, its launch may still arrive, and the reason says what the owner can do that is safe even then.
   */
  revoke(ref: AttemptRef, why: string): Promise<Observation>;
  /** Asks the supervisor to stop the work, and looks. Repeating it changes nothing. */
  stop(ref: AttemptRef): Promise<Observation>;
  /** Kills what provably belongs to the attempt, for when its supervisor is gone or does not act. Takes some seconds at most. */
  forceStop(ref: AttemptRef): Promise<Observation>;
  /**
   * For an interactive agent: types /exit for it once its turn is over, if its own terminal can be reached, and saves how that goes
   * (closeOf). To be called often. It does nothing until there is something to do. `mayClose` is asked just before typing: whether
   * Rails still wants this very attempt to run. That the attempt ended is for observe() to say. `runId`: the run whose terminal record
   * says whether the attempt's binding was replaced (TerminalReplacements). Then nothing is typed, and the close is refused for good.
   */
  closeTurn(ref: AttemptRef, turn: { runId: string; mayClose: () => Promise<boolean> }): Promise<void>;
  /** How far that got, or that the request of the hook cannot be read now. Undefined while no turn has ended. */
  closeOf(ref: AttemptRef): Promise<CloseState | undefined>;
  /**
   * The attempt's own terminal server was found again. A close that waits for it is tried at the next closeTurn instead of at its
   * retry time, with all the checks of closeTurn. Changes nothing else, and nothing that is saved.
   */
  wakeClose(ref: AttemptRef): void;
}

// ---------------------------------------------------------------------------
// TerminalHost: the terminals in which attempts are shown. It says what can be reached and never whether
// work runs. Every server it talks to is named by an identity that no other server can have, and a
// command for one server is never carried out by another: the server itself checks, in the same step.
// That a server listens on a socket does not make it the one that Rails uses there, and one that says that its socket was made
// elsewhere never is. While the one that Rails used before
// still runs, another one on its path is not touched: nothing is opened, marked, renamed or typed there.
// Every method settles within the host's timeout, or soon after. What timed out can still take effect later, on that server only.
// ---------------------------------------------------------------------------

export interface TerminalServer {
  /** Absolute path of its socket. Another server can come to listen there. */
  path: string;
  /** The boot session it belongs to. */
  boot: string;
  pid: number;
  /** Seconds since 1970, as the server says itself. */
  startedAt: number;
}
/** One run's session. `session` is an id of that server, so it stays the same when the session is renamed. */
export interface TerminalSession { server: TerminalServer; session: string }
/** `panePid`: the process that the pane was opened for. */
export interface TerminalWindow extends TerminalSession { window: string; pane: string; panePid: number }

/**
 * Terminal access, launch and interactive close honor a replacement for the lifetime of the binding.
 * The same socket or session ID on a different server does not inherit that decision.
 */
export interface TerminalReplacements {
  /**
   * Where a launch of this run goes, and what it may bring back for that (domain/terminal.ts, launchPlace). `own`: where this very
   * attempt was launched before. Throws if the record cannot be read: then nothing may be started.
   */
  launchPlace(runId: string, own: TerminalSession | undefined): Promise<LaunchPlace>;
  /**
   * Makes `terminal` the run's current session. To be called before anything is opened there, with the place that the launch was
   * given. False if another launch has moved the run since: then nothing changed, and nothing may be opened. Throws if it cannot be saved.
   */
  bindLaunch(runId: string, terminal: TerminalSession, place: LaunchPlace): Promise<boolean>;
  /** Returns the recorded reason. Throws if the record cannot be read. */
  replacementReason(runId: string, binding: TerminalSession): Promise<string | undefined>;
  /** Records the first observation. Duplicate observations preserve the original reason. */
  recordReplacement(runId: string, binding: TerminalSession, why: string): Promise<void>;
}

export interface LaunchPlace {
  /** The session that the launch belongs to. Undefined: no launch of the run is known to have had one. */
  binding?: TerminalSession;
  /** The run's session at that time. */
  current?: TerminalSession;
  /** Why a server must not be made to listen again for this launch. Undefined: it may. */
  repairRefusal(server: TerminalServer): string | undefined;
}

/** A different server answered at the original server's socket. */
export interface TerminalReplacement { kind: 'replaced'; why: string }

export type TerminalAccess =
  | { kind: 'connected' }
  /** The server runs, or may run, but cannot be reached. `repairable`: repair() may help. */
  | { kind: 'disconnected'; why: string; repairable: boolean }
  /** It runs, but another server listens at its path. That one must not be touched, and the old one cannot come back. Only `ended` can follow. */
  | TerminalReplacement
  /** Its process is gone. Final. */
  | { kind: 'ended'; why: string };

export type RenameAnswer =
  | { kind: 'applied' }
  /** A later name is already shown. */
  | { kind: 'superseded' }
  /** The session does not exist any more. */
  | { kind: 'gone' }
  /** Not applied now. The name can still appear, unless a later one does first. */
  | { kind: 'failed'; why: string };

type NotDone = Exclude<LaunchAnswer, { kind: 'sent' }>;

export interface SessionRequest {
  socket: string;
  runId: string;
  cwd: string;
  bound?: TerminalServer;
  /** Asked before any server is made to listen again for this run, `bound` or the one that Rails used last on the socket. */
  repairRefusal: LaunchPlace['repairRefusal'];
}

export interface TerminalHost {
  /**
   * The run's session. Starts the server and makes the session if they are missing. Save what it returns before opening
   * anything there: it is the only proof of where that went if the answer is lost.
   * `bound`: the server that the run was shown on before. Another one is used only once that one has ended.
   * Reuse a session only by its run ID. A matching name cannot authorize a launch.
   * Never starts over a live server. Repairs none that `repairRefusal` excludes. Report a different
   * listener on that binding separately from uncertain failures, including when opening a window.
   */
  ensureSession(run: SessionRequest): Promise<{ kind: 'ready'; terminal: TerminalSession } | TerminalReplacement | NotDone>;
  /** Opens a window in exactly this session and runs `argv` in it, without a shell. The window stays after its process ended. */
  open(window: { terminal: TerminalSession; label: string; cwd: string; argv: string[] }): Promise<{ kind: 'opened'; window: TerminalWindow } | TerminalReplacement | NotDone>;
  /** For inspection only. Without `bound`, also recognizes old unmarked sessions by name. Starts nothing. */
  find(run: { socket: string; runId: string; bound?: TerminalServer }): Promise<{ kind: 'found'; terminal: TerminalSession } | { kind: 'missing' } | { kind: 'unknown'; why: string }>;
  /**
   * The window on this server whose pane an attempt's supervisor reported, also when the launch was never answered. `pid`
   * is the supervisor's. `missing` only if the server says so, or has ended.
   */
  locate(server: TerminalServer, pane: { id: string; pid: number }): Promise<{ kind: 'found'; window: TerminalWindow } | TerminalReplacement | { kind: 'missing' } | { kind: 'unknown'; why: string }>;
  probe(server: TerminalServer): Promise<TerminalAccess>;
  /** Makes a server whose socket file is gone listen again. Does nothing unless probe() says `repairable`. Returns the access after that. */
  repair(server: TerminalServer): Promise<TerminalAccess>;
  /** `revision` grows with every new name of this run. An older one that arrives late changes nothing. */
  rename(terminal: TerminalSession, name: { text: string; revision: number }): Promise<RenameAnswer | TerminalReplacement>;
  /** For the user's shell. However late it is used, it attaches to this session of this server or to nothing. */
  attachCommand(terminal: TerminalSession): string;
  /**
   * Types `/exit` and Enter into this pane and no other, if it still is the same pane with the same live process. It decides
   * nothing: that a turn is over and may be closed is for the caller to know. `unknown`: the keys may still arrive there.
   */
  sendExit(window: TerminalWindow): Promise<{ kind: 'sent' } | { kind: 'not-sent'; why: string } | { kind: 'unknown'; why: string }>;
}

// ---------------------------------------------------------------------------
// Fsm: pure domain rules. No I/O.
// ---------------------------------------------------------------------------

export interface PromptInput {
  /** The resolved step: bindings applied. */
  step: Step;
  /** Context.text and the directory this step runs in: its own (Step.cwd) or the run's (context.vars.cwd). */
  project: { text: string; cwd: string };
  /** Run.request. */
  request: string;
  context: RunContext;
  protocol: Protocol;
  /** The step that led here, if any. Its message is an artifact in context.artifacts. */
  previous?: { stepName: string; outcome?: string; messageArtifact: string };
  /** Set on a continuation: the answered request and where the asking step's message is. */
  answer?: { request: Request; answer: Answer; askedAt: { stepIndex: number; messageArtifact: string } };
  result?: {
    call: { id: string; tool: string };
    result: CallResult;
    how: 'called' | 'answered';
    askedAt: { stepIndex: number; stepName: string; messageArtifact: string };
  };
  /**
   * With `answer` or `result`: the agent resumes the earlier session, so the prompt carries only that
   * section, the tools when given (the engine gives them only when the listing changed since the
   * session saw it), open calls and protocol.
   */
  resumed?: boolean;
  tools?: ToolView[];
  /** The directory a tool's run starts in: the run's context directory (run.context.cwd). */
  toolsCwd?: string;
  calls?: OpenCallView[];
  caller?: boolean;
}

export type Transition =
  /** One target for an agent, script or join step; every `always` edge for a split, in edge order. */
  | { kind: 'next'; targets: { stepId: string; edgeId: string }[] }
  /** The branch ends: the step has no outgoing edge apart from `error`. */
  | { kind: 'done' }
  | { kind: 'fail'; reason: string };

export interface Fsm {
  /**
   * outcomes = labels of the step's outcome edges in edge order; outcomeRequired = outcomes.length >= 2;
   * ask = false only for an agent step whose `ask` is false (absent otherwise, scripts included).
   */
  protocolFor(workflow: Workflow, stepId: string, artifactsDir: string): Protocol;
  /**
   * Sections, in order: project (project.text, project.cwd), request (omitted when blank),
   * task, previous (omitted for the first step), answer or result (continuations only), tools,
   * calls (each omitted when empty), caller (child runs only), variables (omitted when empty),
   * artifacts (omitted when empty), protocol.
   * A resumed continuation (answer or result, and resumed) gets only that section, tools (when given),
   * calls and protocol.
   */
  composePrompt(input: PromptInput): Prompt;
  /**
   * Markdown: one `# Heading` per section. The protocol section explains the
   * OUTCOME, VARS (including the reserved `cwd` key) and ASK lines and the artifacts
   * directory; it lists the allowed outcomes and says whether OUTCOME is required.
   * With protocol.ask false it says nothing about ASK.
   * Script steps never see this text; they get the same facts as environment variables.
   */
  renderPrompt(prompt: Prompt): string;
  /**
   * Reads the LAST `OUTCOME:`, `VARS:`, `ASK:`, `CALL:` and `ANSWER:` lines (keyword upper-case at line
   * start after optional markdown decoration; backticks stripped). ASK, CALL and ANSWER count only in the
   * closing block, and the last of them wins. CALL is {"tool", "input"}; ANSWER is {"call", "request",
   * "option", "text"}, and an ANSWER without a non-blank "request" is not ok. VARS values are
   * coerced with String(), objects JSON-stringified; invalid JSON yields {}.
   * Outcome is trimmed, original case, trailing '.' stripped; blank means absent.
   * ASK is a JSON object with a non-blank title, or else the whole value as a plain title;
   * options are trimmed, non-empty, de-duplicated ignoring case; `to` defaults to `user`.
   * A blank ASK means absent. `outcome` is parsed next to `ask`; the engine ignores it then.
   * With protocol.ask false the ASK line is ignored: the report never has `ask`.
   */
  parseReport(output: string | undefined, protocol: Protocol): Report;
  /**
   * Returns a new context: vars merged (report wins). When the report sets `cwd`,
   * a relative path is resolved against `stepCwd` and `~` is expanded, so
   * context.vars.cwd is always absolute; a blank `cwd` is ignored (keeps the old
   * value). Artifacts untouched; the engine registers them.
   */
  applyReport(context: RunContext, report: Report, stepCwd: string): RunContext;
  /**
   * Not called for a step that asked, called or answered (exit 0 and report.ask, report.call or
   * report.answer). Rules, in order. Rule 1 looks at the 'error' edge; rules 2 to 6 look only at the
   * step's other outgoing edges, so an error-only step that exits 0 is done:
   *  1. exitCode !== 0            -> 'error' edge if present, else fail("step exited <code>")
   *  2. no other edges            -> done
   *  3. exactly one other edge    -> next, whatever its rule
   *  4. outcome edge whose label matches report.outcome (trimmed, case-insensitive) -> next
   *  5. 'fallback' edge present   -> next
   *  6. otherwise                 -> fail("no edge for outcome <x>")
   * A split (exit 0, it runs nothing) answers next with every outgoing edge, in edge order; the
   * other rules answer next with one target.
   */
  transition(workflow: Workflow, stepId: string, result: { exitCode: number; report: Report }): Transition;
}

// ---------------------------------------------------------------------------
// RunService: the engine. Owns run lifecycle and the periodic tick.
// ---------------------------------------------------------------------------

export interface StartRunOptions {
  workflowId: string;
  contextId: string;
  request: string;
  /** Values for the workflow's variables by name; missing ones take their default. */
  variables?: Record<string, string>;
}

export interface RunService {
  /**
   * 404 when workflow or context is missing; 409 when validateWorkflow reports problems.
   * vars = runVariables(workflow.variables, variables, catalog); 400 with its problems, or with the
   * problems of validateWorkflow(workflow, catalog, vars) (a value makes a bound step invalid).
   * 409 `workflow <name> cannot run in context <name>: ...` with the problems of
   * validateWorkflow(workflow, catalog, vars, context): a personal context has an agent step that no
   * personal account can run.
   * catalog = broker.catalog(); 503 `broker unavailable: ...` when it cannot be read.
   * Snapshots workflow + context, run.request = request, run.variables = vars,
   * current = { vars: { cwd: context.cwd, ...vars }, artifacts: [] },
   * pending = [{ stepId: initialStepId }], joins = {}, status running. Does not dispatch.
   */
  start(opts: StartRunOptions): Promise<Run>;
  /**
   * Sets pauseRequested: nothing more is dispatched; the run is paused once nothing runs (pending
   * entries stay). It does not wait for the broker: an answer that comes back to a paused run is not
   * used, the entry keeps its request, and Resume sends that again for the same answer. 409 if not running ("answer the open request" when waiting).
   */
  pause(runId: string): Promise<Run>;
  /**
   * Clears pauseRequested, status running. If a step is pending it is dispatched on the next tick. 409 when waiting.
   * A failed run is resumed in place when shared/recovery.ts resumePlan finds what to restore, its step limit is
   * not spent and every prior attempt is known to have ended (else 409 with the reason): its saved work, joins and the questions its
   * failure closed (asked again under new IDs) come back in one save, status running, or waiting when only
   * questions remain. Nothing dispatches before the next tick. Runs created before supervised
   * execution cannot resume a failure, even with a saved point. Done and cancelled runs return 409.
   * A retry saved by older Rails waits for proof that every linked predecessor ended, including
   * before reusing a broker reservation. Cancel also waits for them. Only the immediate source's
   * late result can replace the retry. Older results correct history without repeating transitions.
   * A waiting step receives a failed result for a tool the run released. A resumed child keeps the
   * original failure for its caller and directs further questions to the user.
   * `expectedUpdatedAt`, when given, must equal the run's updatedAt under the lock, else 409 and nothing changes.
   * A failed run needs it: without it the answer is 409 and nothing changes, so a request that meant to lift a
   * pause never restarts a run that failed meanwhile. A paused run needs none.
   */
  resume(runId: string, opts?: { expectedUpdatedAt?: string }): Promise<Run>;
  /**
   * The owner's word that an attempt ended. The run's view offers it (StepStanding.actions 'confirm-ended',
   * domain/attempt.ts mayAttest) when the last look at a claimed, running attempt of a run that goes on was in
   * doubt and found no survivor of its work. That offer is advice, not a condition: this command decides on a
   * fresh look (domain/attempt.ts attestEnded), taken outside the lock. `input` names the attempt and the run
   * version that the page showed; 409 when either changed, while the attempt is launching, when Rails is not in
   * doubt about it, when the fresh look sees it alive, and when the fresh look cannot tell either (with its
   * reason). So a fresh clear look can accept a confirmation that the page did not offer, and a fresh blind one
   * refuses one that it did. An end that the fresh look proves decides: a real exit such as 137 keeps its code,
   * a gone supervisor is lost by 'released'. When it finds no survivor but proves nothing more, a result read
   * before stays, with a stop that could not be settled (EndingSoFar.stopped 'unresolved') kept open and the exit
   * confirmed by the operator. Only an attempt without any result is lost by 'operator'. A failed run has no
   * current attempt to confirm.
   */
  confirmEnded(runId: string, index: number, input: ConfirmEndedInput): Promise<Run>;
  /**
   * Decides and saves the end (domain/ending.ts decideEnding): every attempt gets stop intent, every open request is
   * cancelled and every call released in that save. Only then are the attempts stopped, outside the lock. The run
   * stays running, with `ending`, until each attempt has ended by a fact; then its running records are marked
   * failed ('cancelled'), pending and joins are cleared and the status is cancelled, in one save. Waits at most
   * STOP_WAIT_MS for that and returns the run as it is. A repeated Cancel returns the run. 409 if finished, or
   * when the run is failing. It does not wait for the broker: a runner that arrives afterwards is reported as
   * cancelled and never launched. Pause, Resume, answer and decline answer 409 while a run is ending.
   */
  cancel(runId: string): Promise<Run>;
  /**
   * Answers an open request of a run that has not ended (running, waiting or paused). 404 unknown id;
   * 409 request not open or run ended;
   * 400 when the request has options and `option` is not one of them (trimmed, case-insensitive; the
   * canonical spelling is stored), or has none and `option` is given or `text` is blank.
   * Sets answer { by: 'user', at }, status answered; pushes the pending entry { stepId: the asking
   * step, from: the asking record, answer: requestId }. A waiting run becomes running; a running or
   * paused run keeps its status. A tick dispatches the continuation.
   * A quota question (purpose 'quota') takes exactly one of Wait, Switch now, Stop (else 400); its text
   * is a note that no step sees. Wait queues a wait attempt of the usage-limit record, Switch now a fresh
   * one, in the same save. Stop is saved first with the run active and a pause requested, then the run is
   * cancelled as by cancel; the call returns after that save. The Inbox import answers through the same path.
   * A run holding an answered Stop it has not finished (a crash between the two saves) is cancelled before
   * any tick, pause, resume, answer or decline acts on it.
   */
  answer(requestId: string, input: AnswerInput): Promise<Run>;
  /** Same 404/409 as answer, and 409 for a quota question. Request cancelled; the run fails (failRun) with "request declined: <title>". */
  decline(requestId: string): Promise<Run>;
  /**
   * Requests across runs, newest first. `open`, `answered`, or `all` (includes cancelled). Never a
   * request to the caller. A request of a child run carries topRun: the run a person started.
   */
  requests(status: RequestStatusFilter): Promise<RequestSummary[]>;
  /**
   * One pass over all runs with status running or paused, waiting child runs, waiting runs with a
   * ready call (its child may have ended), and runs with a saved failure (see failRun), which it only
   * finishes. Runs advance side by side, and calls may overlap: a call resolves when all that it started
   * is done, and does not wait for what an earlier one started. It leaves out a run on which an
   * earlier call is not past its first decision.
   *
   * Each decision on a run is made under its lock: load, decide, save. The broker is asked after that,
   * without the lock (effects.ts), and its answer goes into another decision, which loads the run again:
   *      the catalog, read only when an agent step or a tool's run is due; the calls (below) and stage 3 then go on;
   *      a runner, once the entry is saved with its request. The answer goes to the entry that still holds that
   *        request's key; stage 3 then goes on. When the run is paused by then, the entry stays as it is. When no
   *        entry holds the key (Cancel, a failure), nothing changes and the runner is reported as cancelled, unless
   *        an attempt of the run has it. While an answer is out, the same key is not sent again and the
   *        rest of the run goes on, except stage 3: no other entry may take the index that the key names.
   *
   * Per run, in four stages:
   *
   *  1. Look at every running attempt (WorkloadPort, side by side, outside the lock) and apply what
   *     was seen through domain/attempt.ts observeAttempt. A record finishes only when its attempt
   *     ended by a fact: an exit, a confirmed loss (no exit code; the error edge if there is one, else
   *     the run fails) or never started (the run fails, no error edge). Unknown leaves it running
   *     and backs off. startedAt is the claim's time. Legacy steps use the exit file and process evidence,
   *     independent of the terminal. Interactive supervised agents whose turn is over are closed by closeTurn. Finishing:
   *      agent steps read through harnesses.get(record.runner.kind);
   *      output = adapter/scriptRunner.readLastMessage;
   *      write output to <artifactsDir>/<index>-<slug(stepName)>.md and register it
   *        as an artifact (producedBy = this step) -> record.messageArtifact;
   *      register every other new file in artifactsDir (name not yet in
   *        current.artifacts) with producedBy = this step -> record.artifactsOut;
   *      report = fsm.parseReport(output, record.protocol);
   *      current = fsm.applyReport(current, report, attemptCwd(record)) + the new artifacts, where
   *        attemptCwd is record.cwd (the step's own directory) or else record.context.vars.cwd;
   *      agent steps: record.session = adapter.readSession;
   *      nonzero agent exit: readFailure classifies terminal provider errors (capacity, usage_limit).
   *        One reading per decision serves the retry, the record, the API and the broker report. A read
   *        that throws is tried again (three reads, 50 ms apart); one that keeps throwing is no refusal: the
   *        exit counts as unclassified and record.error says that the provider's failure could not be read.
   *        A late refusal taken while the run ends is reported as cancelled when Rails had sent a stop.
   *        A classified failure keeps artifacts but does not apply partial reports. What follows is
   *        retries.ts planRetry: a capacity failure schedules up to three retries with delays of 30, 60
   *        and 120 seconds before evaluating error edges; a usage limit queues a fresh attempt when its
   *        session worked less than config.quotaAskAfterMs, else opens a quota question. Save the
   *        deadline and retry count in the run; each attempt keeps its own history record and files.
   *        On exhaustion or at the step limit, take the normal error edge or fail with the provider's message.
   *      every finished agent attempt (success, failure, and cancel through RunService.cancel):
   *        record.sessionTokens = adapter.readSessionTokens when the log has them; record.tokens =
   *        sessionTokens minus the sessionTokens of the latest earlier record with the same session
   *        (per count, never below 0; the whole total when there is none); then, best effort and
   *        not awaited, broker.report(runner.assignmentId, { status succeeded | failed | cancelled,
   *        exitCode, failure (the classified provider failure), tokens, finishedAt }). A report leaves only
   *        once the decision that made it is saved (run.json, or the fallback record of a failure); a decision
   *        that is not saved reports nothing and is made again. The call to the broker starts only after the
   *        decision has let go of the run's lock (Lock.afterRelease). Reports for one assignment go out in the
   *        order they were decided in (reports.ts).
   *
   *  2. Act on each finished record, in history order, while the run has not ended:
   *      a capacity failure with retries left queues the step with its retry, record.from and any
   *        answer or call result it was continuing. A short session at its usage limit does the same
   *        with retry { kind: 'fresh', stepIndex: record.index }. A long one, or one whose time is
   *        unknown, opens a user request with purpose 'quota' and options Wait, Switch now, Stop, linked
   *        by record.asked, even when the step may not ask: no entry, no transition, the siblings go on;
   *      exit 0 and report.call: calls.ts makeCall stores a working call that the record waits on,
   *        or delivers `failed` at once when the call is refused; no transition;
   *      exit 0 and report.answer: calls.ts answerCall logs the answer on its ready call (the
   *        call works again and the record waits on it), or continues the record at once with
   *        `failed` when the answer is refused; no transition;
   *      exit 0 and report.ask (an ASK the step may make): requests.ts raiseRequest pushes an open
   *        Request, record.asked; no entry, no transition; the
   *        siblings go on and any number of requests may be open. After the first save that stores
   *        the request, run config.onRequest detached once for it if it is still open (WF_RUN_ID,
   *        WF_REQUEST_ID, WF_REQUEST_TITLE, WF_STEP_NAME, WF_WORKFLOW_NAME); a failing hook is
   *        logged, never fails the run;
   *      otherwise transition: next -> each target is queued { stepId, from: record.index }; a join
   *        target records the arrival in joins[join][edgeId] and is queued with `joined` (the
   *        arrived records in incoming-edge order) once every incoming edge has arrived;
   *        done -> only this branch ends; fail -> failRun with the record as the cause
   *        (run.failedStep).
   *
   *     Then the calls, in this order:
   *      a child run reads its caller from the store (calls.ts callerAction): it takes a step's
   *        ANSWER to its request to the caller, takes the workflow's release answer, or ends
   *        cancelled (its caller or call is gone, it was released before it asked its caller, or it
   *        has no release answer). It reads after its own finished records were acted on, so a hold
   *        that just ended is already a request;
   *      every call of the run (syncCalls): a working call with no child starts one, unless a pause
   *        is requested: the run is saved with the call first, and the child's id is the call's id,
   *        so a restart finds it; a start the engine refuses (EngineError) delivers `failed`. A
   *        working call delivers its child's end or hold to the record that waits on it; a ready
   *        call takes its child's end, and is no longer open.
   *
   *  3. Dispatch pending entries in order while the run goes on, !pauseRequested and fewer than
   *     config.maxParallel records run; entries queued meanwhile (a split's branches) go in the
   *     same pass, and an agent step ends it until the broker has answered. Per entry:
   *      a split or join (gateway) fires at once: a succeeded record (exit 0, started = finished, no
   *        runner, prompt, process or window, from = entry.from); a join first writes its message
   *        <artifactsDir>/<index>-<slug(name)>.md: per joined record a heading `## <name> (#<index>,
   *        outcome <label or none>)` and its message text (empty when it has none), registered as
   *        the join's artifact; any other read or write error fails the run; then its transition is
   *        applied as in stage 2. Gateways count toward maxStepsPerRun and never count as running;
   *      an entry with a saved lookup (selection asking) goes first, before any other entry can take its
   *        index; then the others in order. Skip an entry until its deadline (a capacity retry's
   *        notBefore, or a waiting selection's notBefore), and one already tried in this pass; the
   *        others go on. A capacity or wait retry is pinned to its source (see "continuation and retry"
   *        below) and resumes its session when possible; a fresh one is not pinned, and resumes only
   *        after a usage limit, when the broker puts it back on its source's own login and model.
   *        Every retry retains any workflow answer or tool result and the full prompt. The entry leaves `pending`
   *        when its dispatch starts. Retries count toward maxStepsPerRun.
   *      fail if history.length >= config.maxStepsPerRun;
   *      step = resolveStep(snapshot step, current.vars), with a continuation's or retry's pinned
   *        model and effort; fail the run when validateStep(step, catalog, run.context) reports problems
   *        ('step "X" cannot be dispatched with the current variables: ...'), where catalog is
   *        broker.catalog() for an agent step (a script step never asks the broker);
   *        everything below uses this step. This and the directory are checked again when the runner is there;
   *      cwd = the step's own directory when it has one, else current.vars.cwd. Own: a continuation's
   *        or retry's earlier record.cwd (it runs where that attempt ran); otherwise step.cwd when not
   *        blank, `~` expanded and a relative path resolved against current.vars.cwd. Fail if cwd is
   *        not an existing absolute directory ('working directory of step "X" does not exist: <dir>'
   *        for an own one). An own cwd goes on the record as record.cwd; current.vars.cwd is never
   *        changed by it;
   *      protocol = fsm.protocolFor(workflow, stepId, artifactsDir);
   *      env = WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_REQUEST (run.request),
   *            WF_ARTIFACTS_DIR, WF_ARTIFACTS_JSON (current.artifacts), WF_VARS_JSON,
   *            WF_VAR_<KEY> per var; WF_ASK=0 when protocol.ask is false (the interactive
   *            claude driver reads it), absent otherwise;
   *      agent step: broker.requestRunner({ key, model, effort, needs, personal, pin? | blocked? }) with
   *        the step's fields, and personal: true when run.context is personal. key is
   *        `<runId>/<index>`, with `/<uuid>` after it while any entry waits on a selection. The request
   *        is saved on the entry as selection { kind: 'asking', request, context } BEFORE it is sent; a
   *        saved one is sent again unchanged, with its model and effort, and dispatched with the run
   *        context it was decided with (its step, directory, env, prompt and record context). An answer that
   *        comes while the run is paused starts nothing: the entry keeps the runner's assignmentId, and Resume
   *        sends the same request. When the run ends with that entry, or had already dropped it when the answer
   *        came, the runner is reported as cancelled, once, after the write that saves the end, also when an
   *        earlier write was rejected. A fresh attempt after a usage limit
   *        asks for the model and effort its chain first resolved to and blocks the logins that ran
   *        out (retries.ts, originOf and blocksFor);
   *        a refusal (BrokerRequestError) fails the run with 'broker refused step "X": <message>';
   *          an unreachable broker fails the run with the client's error; other runs go on; both
   *          save a recovery point that keeps the entry with its saved request, as any error before
   *          a step starts does (a missing directory, a file that cannot be written);
   *        a runner that does not fit the request (continuation.ts, runnerProblems) closes its
   *          assignment and fails the run with 'broker gave step "X" a runner that does not fit its
   *          request: <why>', with no recovery point: the broker answers that key the same way again.
   *          When a login the request blocked is the only misfit (a broker older than `blocked` drops
   *          it), the entry keeps selection { kind: 'asking' } with the same request and context under
   *          a new key (`<runId>/<index>/<uuid>`), and the run saves a recovery point that keeps it, so
   *          Resume sends that request again, blocks included, and the broker answers it afresh;
   *        `none` with retryAt, for an attempt the owner chose on a quota question (a Wait, or a Switch
   *          now: a fresh entry of a usage limit whose question is answered, see unansweredLimit), and
   *          for any other entry but a capacity retry whose failure would fail the run: the entry
   *          stays where it is with selection { kind: 'waiting', notBefore: retryAt, reason }; no
   *          record, report, slot or step;
   *        any other `none`: push StepRecord(failed, exitCode 1, error 'no runner: <reason>', no runner,
   *          startedAt = finishedAt, context, protocol) without starting a process, then
   *          fsm.transition(workflow, stepId, { exitCode: 1, report: { vars: {} } }): the error
   *          edge when there is one, else the run fails with that error. It counts toward
   *          maxStepsPerRun and is never retried as a capacity failure;
   *        a runner: adapter = harnesses.get(runner.kind); record.runner = the runner's identity
   *          (assignmentId, harness, kind, account, model, harnessModel, effort, driver, reason;
   *          never env, command templates or model args);
   *        prompt = fsm.composePrompt({ step, project: { text: context.text, cwd },
   *                                     request: run.request, context: current, protocol, previous });
   *        write fsm.renderPrompt(prompt) to <stepDir>/prompt.md; adapter.command(inv, runner);
   *      script step: scriptRunner.command; no runner;
   *      push StepRecord(running, context = current snapshot, protocol, prompt, tools = the tools
   *        shown with their workflow versions, and a new attempt after WorkloadPort.prepare). The
   *        launch is an effect of that save: the saved attempt is its outbox, sent again until claimed
   *        or withdrawn.
   *
   *  - continuation (entry.answer or entry.call set) and a capacity or wait retry (entry.retry set) are pinned to the
   *      earlier attempt (the asking record, or the source): the request takes model and effort from its
   *      record.runner and pin = { harness, account } of it, while needs stay the resolved step's
   *      and personal follows run.context; the broker hands out a fresh runner with current
   *      templates and answers none when that account is exhausted. A legacy record without a runner is
   *      dispatched fresh, without a pin. adapter.resumeCommand when the earlier record has a
   *      session, the new runner runs the same model on the same harness and account, and cwd equals
   *      the directory the earlier attempt ran in (attemptCwd); else a fresh command. A fresh retry
   *      runs where its source ran and is not pinned. It gets the fresh command, except after a usage
   *      limit: when the broker puts it back on its source's own login and model, it resumes as above.
   *    A continuation carries the answer or result, open calls and protocol. A resumed continuation
   *      shows tools only when the listing changed, keeping the earlier listing on the new record
   *      if no tools section is shown. The environment includes the answer or call variables from
   *      continuationEnv. record.continues is { request, resumed } or { call, result, resumed }.
   *      Script continuations re-run the script with the extra env.
   *      Continuations count toward maxStepsPerRun.
   *    Retry: the prompt is the full prompt with the retry note (resumed or not); record.retry =
   *      { of: the series' first attempt, attempt, resumed } for capacity, { kind, of: the source,
   *      resumed } for fresh and wait. A retry's source is a record of the same step that failed, or
   *      whose exit 0 led to a fatal transition; anything else fails the run.
   *
   *  - previous step of the prompt: the record at entry.from, the record whose transition led
   *      here (a continuation: the asking record; a retry: the failed attempt's from). An entry
   *      without `from` (the initial step, an entry saved before round 10): the last finished record
   *      before the dispatch, or before the first attempt a retry runs again (through its retry links).
   *      Every record keeps the entry's `from`.
   *
   *  4. Settle: running while a record runs or a call's child works, and while an entry is pending
   *     or a call waits for its child to start (paused instead when pauseRequested); waiting when only open requests are left;
   *     done when nothing is left; failed 'stuck: join "<name>" waits for "<step>", ...' when a join
   *     still waits for an incoming edge that never arrived.
   *
   *  failRun(reason), for every run failure (a transition's fail, a dispatch error, the step limit,
   *     a decline, a stuck join, an error thrown in the tick), and cancel share one ending
   *     (domain/ending.ts), in this order:
   *     1. Decide and save. run.ending; error <reason>; failedStep = the index of the record whose end
   *        failed the run (a transition's fail, a step that could not start), null otherwise;
   *        resumePoint = what Resume may restore, or null; stop intent on every attempt; cancel every
   *        open request; release every open call (calls.ts releaseCalls; callerAction reads
   *        endingOf(parent)), so a child that holds reads the release and never an answer of this
   *        pass; status unchanged. The first decision stands. If two writes fail while a sibling is
   *        running, .pending-failure.json keeps the decision for that exact run revision. If neither
   *        location is writable, warn and retry: nothing is stopped that is not saved.
   *     2. Stop the attempts as effects of that save (stop, then forceStop of verified work), and
   *        look again with backoff. A sibling that cannot be confirmed stopped keeps the run running
   *        with the reason. Only a failure with a recovery point takes in work that ended late
   *        (finishLate): an exit 0 with stopped false (it did its work), and an exit whose provider
   *        failure is confirmed as a usage limit or capacity, whoever ended it. Each goes the way
   *        stage 1 and stage 2 send it: its report is applied, a usage limit follows the quota policy,
   *        a capacity failure gets its delayed retry pinned to its runner, and a spent series or the
   *        step limit takes the ordinary transition. The saved point queues what follows in place of a
   *        fresh attempt of it; a question it opens is closed and asked again on Resume (closeLate).
   *        When that apply throws, resumePoint is null and the error is '<reason> (<apply error>)';
   *        the run still ends. Cancel stays final: it, and a failure without a recovery point, take
   *        in nothing late, with no transition and no retry.
   *     3. Every other end is processed as it is read. The record is marked failed with 'run failed:
   *        <reason>' ('cancelled' for Cancel) and its real end time, and keeps what is known of how it
   *        ended: the real exit code (never one it did not have, so 137 only when it was real), the
   *        provider failure confirmed by one reading, or, when that log cannot be read, the diagnostic
   *        added to its error. The broker status is not that record disposition. For every end taken
   *        in while the run ends, applied late or not, an exit with stopped false reports succeeded
   *        for code 0 and failed otherwise; every other end reports cancelled, also a verified stop
   *        with a provider refusal. Reports leave as stage 1 says, after the save. When no record
   *        runs, finalize in one save: release assignments, clear pending and joins, status failed
   *        (or cancelled). A failure logs one line '[engine] run <id>: run failed: <reason>[; marked
   *        <n> running step(s) failed]'.
   *     Steps 2 and 3 read only the stored run, so a restart after step 1 ends the same way. While a
   *     run is ending, pause, resume, answer and decline answer 409; cancel answers 409 while it fails
   *     and returns the run while it is cancelled.
   *
   * Must be safe to call repeatedly and after a server restart. One bad run must
   * not stop the pass: catch per run, mark it failed with the error text. A run the pass already
   * failed keeps that failure, and is only saved again.
   */
  tick(): Promise<void>;
  /** Tail of the raw log file for a step. */
  stepLog(runId: string, index: number, tailBytes?: number): Promise<string>;
  /** The rendered prompt file as sent to the agent. 404 for script steps or unknown index. */
  stepPrompt(runId: string, index: number): Promise<string>;
  /** Tail of an artifact file. 404 when the name is not registered on the run. */
  artifact(runId: string, name: string, tailBytes?: number): Promise<string>;
}

// ---------------------------------------------------------------------------
// Config shape (config.json at repo root).
// ---------------------------------------------------------------------------

export interface AppConfig {
  port: number;
  tickMs: number;
  /** A run that would dispatch more steps than this fails with "step limit reached". Guards loops. */
  maxStepsPerRun: number;
  /** Steps of one run that may run at the same time. Pending entries wait their turn. Default 4. */
  maxParallel: number;
  /**
   * After a usage limit, a session that worked this long or longer in the run (the summed duration of its
   * attempts, waits between them excluded) asks the owner to Wait, Switch now or Stop; a shorter one switches
   * to a fresh attempt by itself. 0 always asks. Default 600000 (ten minutes).
   */
  quotaAskAfterMs: number;
  /** Where the model broker listens. Loopback only: rails never asks a broker on another machine. Default http://127.0.0.1:3002/broker. */
  broker: { url: string };
  /**
   * Bash run detached when a step raises a request, with WF_RUN_ID, WF_REQUEST_ID, WF_REQUEST_TITLE,
   * WF_STEP_NAME and WF_WORKFLOW_NAME. Fire and forget: a failure is logged, never fails the run.
   */
  onRequest?: string;
  /** Deliver user requests to the local Plannotator Inbox and import submitted answers. */
  plannotatorInbox?: boolean;
  /**
   * Name of the tmux server (`tmux -L <name>`) that holds every run's session. Absent means
   * `rails-<port>`: a server of rails' own, never the user's, and a different one per instance.
   */
  tmuxSocket?: string;
}

// ---------------------------------------------------------------------------
// Round 7: the model broker. BrokerClient asks the broker for a runner; a HarnessAdapter renders the
// runner's command and reads its logs.
// ---------------------------------------------------------------------------

/** Rails's view of the broker (output port). Implemented over HTTP in server/brokerClient.ts. */
export interface BrokerClient {
  /** Cached for a minute. A refresh requests a new snapshot, even during another read. Throws on a failed read. */
  catalog(options?: { refresh?: boolean }): Promise<Catalog>;
  /**
   * The broker's answer, runner or none, as given. A request the broker refuses (400) throws a
   * BrokerRequestError carrying its problems; an unreachable broker throws `broker: request for runner <key> failed: ...`.
   */
  requestRunner(request: RunnerRequest): Promise<Assignment>;
  /** Tells the broker how the attempt ended, in place of an earlier report. Never throws: a failure is logged once. It settles in bounded time, also without an answer. */
  report(assignmentId: string, report: AttemptReport): Promise<void>;
}

/**
 * One per HarnessKind. Renders a runner's command for an invocation and reads what the harness
 * wrote. Knows nothing about tmux, the engine, the store or the broker.
 */
export interface HarnessAdapter {
  kind: HarnessKind;
  /**
   * runner.command.run rendered with the invocation, runner.modelArgs and runner.env (exported,
   * single-quoted, inside the command's own subshell for claude). Throws when the runner has model
   * args and the template has no {model_args}: the model must never fall back to the CLI default.
   */
  command(inv: AgentInvocation, runner: Runner): string;
  /** Like command with runner.command.resume. Undefined when there is none or `session` is not /^[A-Za-z0-9_-]+$/. */
  resumeCommand(inv: AgentInvocation, runner: Runner, session: string): string | undefined;
  readSession(inv: AgentInvocation): Promise<string | undefined>;
  readLastMessage(inv: AgentInvocation): Promise<string | undefined>;
  /** A terminal provider failure, read after a nonzero exit. Missing logs return undefined; a log that cannot be read throws. */
  readFailure?(inv: AgentInvocation): Promise<AgentFailure | undefined>;
  /**
   * The session's cumulative token total at the end of this attempt, from the log: Claude's `modelUsage`
   * (or the transcript of an interactive step), Codex's last `turn.completed`. Undefined when the log has
   * none. The engine subtracts the previous attempt of the session and reports what was added.
   */
  readSessionTokens?(inv: AgentInvocation): Promise<TokenUsage | undefined>;
}

export interface HarnessAdapters {
  /** Throws for a kind without an adapter (pi, in this round). */
  get(kind: HarnessKind): HarnessAdapter;
}
