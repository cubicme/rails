// Domain types shared by server and web. No logic here.
//
// Entities:   Context, Workflow (Step, Edge, VariableDef), Run (RunContext, Artifact, StepRecord, Request).
//             Models, harnesses and accounts live in the broker (shared/broker.ts).
// Values:     Prompt, Protocol, Report — what we tell a step, how it must answer, what it answered.
//             Ask, Answer — what a step asked for at its boundary, and what came back.

// ---------------------------------------------------------------------------
// Vocabulary owned by the broker contract (shared/broker.ts)
// ---------------------------------------------------------------------------

export type { Capability, Driver, Effort, HarnessKind, TokenUsage } from './broker';
export { DRIVERS, EFFORT_LEVELS } from './broker';
import type { Attempt, RunEnding } from './attempt';
import type { Capability, Effort, Runner, RunnerRequest, TokenUsage } from './broker';

// ---------------------------------------------------------------------------
// Context: the stored seed of a run
// ---------------------------------------------------------------------------

export interface Context {
  id: string;
  name: string;
  /** Absolute working directory the run starts in. */
  cwd: string;
  /** Free text about the project, shown to every step. Immutable during a run. */
  text: string;
  /**
   * A personal context: every agent step of its runs runs only on accounts that serve personal, never
   * on a work-only account. Absent means work. Only `true` is stored.
   */
  personal?: boolean;
  tools?: Tool[];
  createdAt: string;
  updatedAt: string;
}

export interface Tool {
  name: string;
  workflowId: string;
  fixed: Vars;
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export const STEP_KINDS = ['agent', 'script', 'split', 'join'] as const;
export type StepKind = (typeof STEP_KINDS)[number];
/** The step kinds that run nothing: a split takes every outgoing edge at once; a join waits for every incoming one. */
export type GatewayKind = Extract<StepKind, 'split' | 'join'>;

/**
 * One FSM state. An agent step hands `dispatch` to an agent; a script step runs
 * `script` with bash. Both answer through the Protocol (see below). A gateway (split or join)
 * runs nothing: it has no model, dispatch, script, cwd or bindings, and leaves a record when it fires.
 */
export interface Step {
  id: string;
  name: string;
  kind: StepKind;
  /**
   * Canonical model id from the broker's catalog (fable, opus, gpt-6-astra). The broker picks the
   * harness and the account. Required for agent steps; ignored for script steps.
   */
  model: string;
  /** One of the model's efforts. Absent means the harness default. Ignored for script steps. */
  effort?: Effort;
  /**
   * Whether the step may ask the user: end its turn with an ASK line, so the run waits for an answer.
   * Absent means it may; only `false` is stored. false: the prompt does not mention ASK and an ASK
   * line in the step's message is ignored. Ignored for script steps, which may always ask.
   */
  ask?: boolean;
  /** What the step needs from its harness: 'interactive' for the Artifact tool, 'skill:<name>'. */
  needs?: Capability[];
  /** Plain-text instructions for the agent. Not a template. Ignored for script steps. */
  dispatch: string;
  /** Bash source. Ignored for agent steps. See Protocol for the environment it gets. */
  script: string;
  /**
   * The directory this one step runs in, for example a git worktree. Absent or blank means the run's
   * `cwd` variable. A relative path resolves against the run's cwd at dispatch. It is private to the
   * step: it never changes the run's `cwd`, so siblings and later steps are unaffected. Agent and
   * script steps only; a gateway has none.
   */
  cwd?: string;
  /** Fields bound to run variables; see resolveStep. Absent or empty means every field is literal. */
  bindings?: StepBindings;
  /** Canvas position for the editor. */
  position: { x: number; y: number };
}

/**
 * When an edge is taken. A step's outgoing edges are evaluated by the Fsm:
 *   error    the step process exited non-zero (checked first)
 *   always   the step has exactly one outgoing edge; taken regardless of outcome
 *   outcome  the reported outcome equals `label` (trimmed, case-insensitive)
 *   fallback no outcome edge matched
 */
export type EdgeRule =
  | { kind: 'always' }
  | { kind: 'outcome'; label: string }
  | { kind: 'fallback' }
  | { kind: 'error' };

export interface Edge {
  id: string;
  from: string;
  to: string;
  rule: EdgeRule;
}

/** What a run variable holds. The start form picks a control from it; validation checks values against it. */
export type VariableType = 'string' | 'model' | 'effort' | 'enum' | 'boolean';
export const VARIABLE_TYPES: VariableType[] = ['string', 'model', 'effort', 'enum', 'boolean'];

/**
 * A run input declared by the workflow. Its value seeds run.current.vars[name] at start, so every
 * step sees it (prompt, WF_VAR_<NAME>) and a step may bind a field to it (Step.bindings).
 *   name     /^[A-Za-z_][A-Za-z0-9_]*$/, unique ignoring case, never the reserved `cwd`
 *   default  used when the run does not give a value; for effort '' means the harness default,
 *            for model '' means the step has no model (it then fails validation at dispatch);
 *            a boolean holds the text 'true' or 'false', never ''
 *   options  enum only: the values the variable may take, in the order a form offers them.
 *            At least one; none blank, none repeated. The default is one of them.
 */
export interface VariableDef {
  name: string;
  type: VariableType;
  default: string;
  options?: string[];
  description?: string;
}

/** Step fields that may take their value from a run variable at dispatch. */
export type BindableStepField = 'model' | 'effort' | 'dispatch' | 'script' | 'cwd';
export const BINDABLE_STEP_FIELDS: BindableStepField[] = ['model', 'effort', 'dispatch', 'script', 'cwd'];

/** Field -> variable name. A bound field's literal value is ignored; the variable's value at dispatch is used. */
export type StepBindings = Partial<Record<BindableStepField, string>>;

export interface OutputDef {
  name: string;
  description?: string;
}

export interface Workflow {
  id: string;
  name: string;
  /** Incremented on every save. A run snapshots the workflow it started with. */
  version: number;
  initialStepId: string | null;
  /** Inputs a run of this workflow exposes. Steps bind fields to them by name. */
  variables: VariableDef[];
  steps: Step[];
  edges: Edge[];
  description?: string;
  outputs?: OutputDef[];
  release?: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Run context and artifacts: what flows through a run
// ---------------------------------------------------------------------------

/**
 * Flat string key/values a step passes to later steps. The workflow's declared
 * variables are seeded here at start with the run's values.
 * Reserved key:
 *   cwd  the directory the next step runs in. Seeded from Context.cwd at start.
 *        A step may set it (absolute, or relative to its own cwd) to move later
 *        steps, e.g. into a worktree. A step with a directory of its own (Step.cwd)
 *        runs there instead and leaves this key alone.
 */
export type Vars = Record<string, string>;
export const RESERVED_VARS = { cwd: 'cwd' } as const;

/** A file in the run's artifacts directory. Steps write files there; the engine registers them. */
export interface Artifact {
  /** File name inside the artifacts directory. Unique within a run. */
  name: string;
  /**
   * The step that first registered the file: a step claims every file it does not know when it
   * finishes. With parallel steps a file one step wrote may be claimed by a sibling that finished
   * first. A file a later step changes keeps its first producer, size and time.
   */
  producedBy: { stepIndex: number; stepName: string };
  createdAt: string;
  bytes: number;
}

/**
 * The mutable state every step receives and may extend: variables and artifacts.
 * Seeded with vars.cwd = Context.cwd and no artifacts; never written back to the
 * Context entity. The immutable inputs of a run (Context, request) live on the Run.
 */
export interface RunContext {
  vars: Vars;
  artifacts: Artifact[];
}

// ---------------------------------------------------------------------------
// Prompt, Protocol, Report
// ---------------------------------------------------------------------------

/**
 * How a step must answer. Rendered into the prompt for agent steps; exported as
 * environment for script steps. The parser reads a step's output against it.
 *
 * Reporting lines, each on its own line at the end of the output:
 *   OUTCOME: <label>        required when outcomeRequired, else optional
 *   VARS: {"k": "v"}        one-line JSON object of string values; the reserved key
 *                           `cwd` moves later steps (absolute, or relative to the step's cwd)
 *   ASK: <question>         optional, only when the step may ask (Protocol.ask is not false);
 *                           ends the turn with a request instead of an outcome.
 *   ASK: {"title": "<question>", "options": ["a", "b"], "to": "user"}
 *                           the same with choices (options and to optional; to defaults to `user`).
 *                           The step's final message is the request's body. In a child run,
 *                           "to": "caller" addresses the step that called the run instead of the person.
 *   CALL: {"tool": "<name>", "input": {"k": "v"}}
 *                           calls a tool of the run's context: a child run starts and the step
 *                           continues with the result. Read for every step.
 *   ANSWER: {"call": "<id>", "request": "<request id>", "option": "<option>", "text": "<text>"}
 *                           answers the question an open call asks now (its child holds), named by
 *                           its request id; the step continues when the child ends or asks again.
 *                           Read for every step.
 * ASK, CALL and ANSWER count only in the closing block of the message; the last of them wins.
 * Files written to artifactsDir are registered as artifacts after the step.
 *
 * Script environment: WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD (the directory the step
 * runs in), WF_REQUEST, WF_ARTIFACTS_DIR, WF_ARTIFACTS_JSON, WF_VARS_JSON, WF_VAR_<KEY>
 * (key upper-cased, non [A-Z0-9] -> _). A continuation also gets WF_ANSWER (the answer text),
 * WF_ANSWER_OPTION (the chosen option or ''), WF_REQUEST_TITLE and WF_REQUEST_JSON (the answered Request).
 * Every step also gets WF_TOOLS_JSON (ToolView[]) and WF_CALLS_JSON (OpenCallView[]). A continuation
 * after a call or an answer gets WF_CALL_ID, WF_CALL_TOOL, WF_CALL_STATE, WF_CALL_JSON ({ id, tool,
 * result }) and WF_CALL_OUT_<NAME> per output (same name rule as WF_VAR_<KEY>).
 */
export interface Protocol {
  /** Labels of the step's outcome edges, in edge order. */
  outcomes: string[];
  /** True when the step has two or more outcome edges. */
  outcomeRequired: boolean;
  artifactsDir: string;
  /**
   * false when the step may not ask: the prompt has no ASK text and the parser ignores an ASK line.
   * Absent means it may (every record written before the flag, every script step).
   */
  ask?: false;
}

export type PromptSection =
  | { kind: 'project'; text: string; cwd: string }
  | { kind: 'request'; text: string }
  | { kind: 'task'; dispatch: string }
  | { kind: 'previous'; stepName: string; outcome?: string; messageArtifact: string }
  | { kind: 'answer'; request: Request; answer: Answer; askedAt: { stepIndex: number; messageArtifact: string } }
  | {
      kind: 'result';
      call: { id: string; tool: string };
      result: CallResult;
      how: 'called' | 'answered';
      askedAt: { stepIndex: number; stepName: string; messageArtifact: string };
    }
  /** `cwd`: the directory a tool's run starts in, the context's. Absent on prompts stored before it. */
  | { kind: 'tools'; tools: ToolView[]; cwd?: string }
  | { kind: 'calls'; calls: OpenCallView[] }
  | { kind: 'askCaller' }
  | { kind: 'variables'; vars: Vars }
  | { kind: 'artifacts'; dir: string; items: Artifact[] }
  | { kind: 'protocol'; protocol: Protocol };

export interface ToolView {
  name: string;
  description: string;
  inputs: VariableDef[];
  outputs: OutputDef[];
}

/** A tool as a step was shown it, with the version of the workflow its listing came from. */
export interface ShownTool {
  name: string;
  workflowId: string;
  version: number;
}

export interface OpenCallView {
  id: string;
  tool: string;
  input: Vars;
  /** The id of the request the call's tool asks now. An ANSWER names it. */
  requestId: string;
  question: HoldQuestion;
  outputs: Vars;
  messageArtifact?: string;
}

/** What an agent step was told, as structure. Rendered to text by the Fsm. */
export interface Prompt {
  sections: PromptSection[];
}

/** What a step asked for instead of reporting an outcome. */
export interface DecisionQuestion {
  title: string;
  options: string[];
}

export interface Ask extends DecisionQuestion {
  /** Independent decisions collected together as a single text answer. */
  questions?: DecisionQuestion[];
  /** Registered Markdown artifact to review. Defaults to the step's plan variable. */
  document?: string;
  /** Who should answer. Defaults to `user`. */
  to: string;
}

export type HoldQuestion = Pick<Ask, 'title' | 'options' | 'questions'>;

export type CallLine = { ok: true; tool: string; input: Vars } | { ok: false; tool: string; problem: string };

export type AnswerLine =
  | { ok: true; call: string; request: string; option?: string; text: string }
  | { ok: false; call: string; problem: string };

/** What a step answered, parsed against its Protocol. At most one of ask, call and answer is set. */
export interface Report {
  outcome?: string;
  vars: Vars;
  /** When present the engine ignores `outcome` and waits for an answer; vars still apply. */
  ask?: Ask;
  call?: CallLine;
  answer?: AnswerLine;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/**
 * `waiting`: nothing runs or waits for dispatch and at least one request is open. `paused`: a pause
 * was requested and nothing runs; pending entries wait for resume.
 */
export type RunStatus = 'running' | 'waiting' | 'paused' | 'done' | 'failed' | 'cancelled';
export type StepStatus = 'running' | 'succeeded' | 'failed';

/**
 * A provider failure that the engine can retry. `capacity`: the model is busy for a moment.
 * `usage_limit`: the login is out of usage; `resetAt` (UTC ISO) is when the provider said it has room again.
 */
export type AgentFailure =
  | { kind: 'capacity'; message: string }
  | { kind: 'usage_limit'; message: string; resetAt?: string };

/** A delayed capacity retry, saved with the run so a server restart keeps the deadline. It has no `kind`. */
export interface PendingRetry {
  stepIndex: number;
  attempt: number;
  maxAttempts: number;
  notBefore: string;
}

/**
 * Another attempt of the record at `stepIndex`. `fresh`: a new session on whatever the broker picks; after
 * a usage limit, the source's session when the broker picks its own login and model again. `wait`: the
 * same login, model and effort, resuming the session when it can.
 */
export interface PendingRestart {
  kind: 'fresh' | 'wait';
  stepIndex: number;
}

/**
 * Where an agent entry is with the broker. `asking`: the request was saved and is being sent, so after a
 * crash it is sent again unchanged, before any other dispatch takes its index, with `context`, the run
 * context the dispatch was decided with (absent in a lookup saved before it was kept: the run's context
 * then). `assignmentId` is the runner that the broker gave for it, kept while no step has started with it (the
 * run was paused meanwhile): whoever drops the entry hands that runner back. After a runner whose only misfit
 * was a login the request blocked, it holds that request under a new key. `waiting`: the broker had no runner
 * until `notBefore`, or the entry waits for a login to reset; `reason` says why.
 */
export type RunnerSelection =
  | { kind: 'asking'; request: RunnerRequest; context?: RunContext; assignmentId?: string }
  | { kind: 'waiting'; notBefore: string; reason: string };

/**
 * A step waiting for a tick to dispatch it. The entry carries what used to live on the run:
 * the answered request a continuation follows, the capacity retry a failed attempt waits on.
 */
export interface PendingStep {
  stepId: string;
  /** Index of the record whose transition led here: the prompt's previous step. Absent for the initial step and for entries migrated from before round 10. */
  from?: number;
  /** Id of the answered workflow request this dispatch continues; the asking record is run.history[request.stepIndex]. */
  answer?: string;
  call?: { id: string; result: CallResult };
  /** A capacity retry waiting for its deadline, or another attempt of a failed record. */
  retry?: PendingRetry | PendingRestart;
  /** Agent steps only. Absent until the entry asks the broker. */
  selection?: RunnerSelection;
  /** Join steps only: the records that arrived, one per incoming edge, in the join's incoming-edge order. */
  joined?: number[];
}

/**
 * How an attempt runs an earlier one again. A capacity retry has no `kind`: `of` is the first attempt of
 * its series and `attempt` counts from 1. A fresh or wait attempt names its immediate source in `of`.
 */
export type RetryLink =
  | { of: number; attempt: number; resumed: boolean }
  | { kind: 'fresh' | 'wait'; of: number; resumed: boolean };

/**
 * What ran an agent step's attempt, as the broker assigned it. The identity only: the runner's env
 * and command templates are never stored; a continuation or a retry asks the broker again with a pin.
 */
export type RunnerRecord = Pick<
  Runner,
  'assignmentId' | 'harness' | 'kind' | 'account' | 'model' | 'harnessModel' | 'effort' | 'driver' | 'reason'
>;

/** One executed (or executing) step of a run. */
export interface StepRecord {
  /** 0-based position in run.history. Also the step dir name. */
  index: number;
  stepId: string;
  stepName: string;
  kind: StepKind;
  /** Agent steps only. Absent when the broker answered none (then `error` says why) and for script steps. */
  runner?: RunnerRecord;
  /** What this attempt added to its session: `sessionTokens` minus the latest earlier attempt's (see RunService). */
  tokens?: TokenUsage;
  /** The session's cumulative total at the end of this attempt (HarnessAdapter.readSessionTokens). Never shown. */
  sessionTokens?: TokenUsage;
  /** Opaque resume token the adapter read after the step finished, when it found one. */
  session?: string;
  /** Id of the request this step raised. */
  asked?: string;
  called?: string;
  answered?: { call: string; error?: string };
  /**
   * Set on a continuation: the request it answers, or the call whose result it continues with, and
   * whether it resumed the earlier step's session.
   */
  continues?: { request: string; resumed: boolean } | { call: string; result: CallResult; resumed: boolean };
  /** Set on another attempt of an earlier record; see RetryLink. */
  retry?: RetryLink;
  /** The record whose transition dispatched this one. Absent for the initial step and for records from before round 10. */
  from?: number;
  /** Join records only: the branch records whose messages the join combined, in incoming-edge order. */
  joined?: number[];
  failure?: AgentFailure;
  /**
   * The directory the step ran in when it had one of its own (Step.cwd, resolved and absolute).
   * Absent means it ran in the run's cwd, context.vars.cwd. A continuation or a capacity retry of
   * this attempt runs here again.
   */
  cwd?: string;
  /**
   * The tools the step was shown, in its prompt's Tools section or in WF_TOOLS_JSON, each with the
   * version of the workflow its listing came from. A resumed session whose prompt has no Tools section
   * keeps the listing it was shown before. Set on every record that dispatch launches. Absent on older
   * records.
   */
  tools?: ShownTool[];
  /** The run context this step was dispatched with. */
  context: RunContext;
  protocol: Protocol;
  /** Agent steps only. */
  prompt?: Prompt;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  status: StepStatus;
  /** Agent and script steps: the one authority on whether this record's work runs, and how it ended. Absent on records from before attempts. */
  attempt?: Attempt;
  /** Parsed from the step's output once finished. */
  report?: Report;
  /** Name of the artifact holding the step's final message, once finished. */
  messageArtifact?: string;
  /** Artifacts this step added, by name. */
  artifactsOut: string[];
  error?: string;
}

/**
 * What a failed run had not finished when it failed, saved apart from its live queues, which a failure
 * empties: `pending` is a fresh attempt of each record that failed the run or was stopped with it (in
 * history order), then the entries that were waiting and results for steps awaiting released tools.
 * `joins` holds the arrivals of joins that had not fired.
 * `reopen` holds the IDs of the questions the failure closed. Resume restores the point (shared/recovery.ts).
 */
export interface ResumePoint {
  pending: PendingStep[];
  joins: Run['joins'];
  reopen: string[];
}

export interface Run {
  id: string;
  /** Set only at creation, including for child runs. Older runs may have a recovery point but no supervised attempts. */
  execution?: 'supervised';
  /** Terminal namespace pinned at start. Older runs may predate it. */
  sessionNamespace?: string;
  workflowId: string;
  /** Immutable snapshot taken at start. */
  workflow: Workflow;
  contextId: string;
  /** Immutable snapshot of the seed taken at start. */
  context: Context;
  /** The run-level request given at start. Visible to every step. Immutable. */
  request: string;
  /** Values of the workflow's variables this run started with, defaults applied. Immutable. */
  variables: Vars;
  /** The live run context: vars (cwd seeded from context.cwd) and artifacts. */
  current: RunContext;
  status: RunStatus;
  /** Steps waiting to be dispatched, in arrival order. Empty when nothing waits or the run has ended. */
  pending: PendingStep[];
  /** Arrivals at joins that have not fired: join step id -> incoming edge id -> index of the record that arrived. */
  joins: Record<string, Record<string, number>>;
  /** When true the engine stops at the next step boundary and sets status 'paused'. */
  pauseRequested: boolean;
  history: StepRecord[];
  /** Every request raised in this run, oldest first. Any number may be open: a step that asks stops only its branch. */
  requests: Request[];
  parent?: CallerRef;
  calls?: Call[];
  error?: string;
  /**
   * Set when the run fails. A point: what Resume restores. null: the failure is not safe to resume (a
   * session that could not be killed, a decline, an error while a step's result was applied, a runner
   * the broker gave that cannot start, a stuck join, the step limit).
   * Set on a run that has not ended: the failure is decided and saved, with `error` and `failedStep`,
   * and its cleanup (kill the session, stop what still runs, end the run) is not finished. The next
   * tick, pause, resume or cancel finishes it.
   * Absent on a run that failed before points were saved. Such a failure cannot be resumed.
   * Resume consumes it.
   */
  resumePoint?: ResumePoint | null;
  /**
   * Index in history of the record whose end failed the run. Null when no record's end failed it: a
   * dispatch error, a broker refusal, the step limit, a decline, a stuck join. Absent when the run did not
   * fail, or failed before this field was kept. Set with `resumePoint`, also on a run whose failure is
   * saved and not yet finished.
   */
  failedStep?: number | null;
  /** Set while a decided end waits for attempts to stop. `status` stays as it was until they have. */
  ending?: RunEnding;
  createdAt: string;
  /** Advances on every save, also within one millisecond, so a client can name the version it showed. */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Requests: what a waiting run asks for
// ---------------------------------------------------------------------------

export type RequestStatus = 'open' | 'answered' | 'cancelled';

export interface Answer {
  /** The chosen option, canonical spelling. Absent for a free-text request. */
  option?: string;
  text: string;
  /** Who answered. `user` for the inbox. */
  by: string;
  at: string;
}

/**
 * Raised when a step ends with an ASK line. Lives on its run. The answer re-dispatches the
 * asking step as a continuation; declining fails the run; cancelling the run cancels it.
 */
export interface RequestReview {
  /** Destination chosen when the request was raised, so an interrupted send retries identically. */
  replyTo?: string;
  threadId?: string;
  messageId?: string;
  error?: string;
  settled?: boolean;
}

export interface Request extends Ask {
  review?: RequestReview;
  /** `quota`: the engine asks how to go on after a usage limit. Its answer never reaches a step. Absent: a step asked. */
  purpose?: 'quota';
  id: string;
  runId: string;
  /** Index in run.history of the step that asked. */
  stepIndex: number;
  stepName: string;
  status: RequestStatus;
  createdAt: string;
  answer?: Answer;
}

export interface CallerRef {
  runId: string;
  callId: string;
  tool: string;
  chain: string[];
  /** On manual Resume, preserve the original result even if the caller has yet to read it. */
  returned?: { result: Extract<CallResult, { state: 'failed' }>; childMessage?: string; messageSha256?: string };
}

export type CallResult =
  | { state: 'ready'; requestId: string; question: HoldQuestion; outputs: Vars; messageArtifact?: string; at: string }
  | { state: 'done'; outputs: Vars; messageArtifact?: string; at: string }
  | { state: 'failed'; error: string; outputs: Vars; messageArtifact?: string; at: string };

export type CallStatus = 'working' | 'ready' | 'done' | 'failed' | 'released';

export interface CallAnswer {
  stepIndex: number;
  requestId: string;
  option?: string;
  text: string;
  at: string;
}

export interface Call {
  id: string;
  tool: string;
  workflowId?: string;
  input: Vars;
  stepIndex: number;
  stepName: string;
  childRunId?: string;
  status: CallStatus;
  waiter?: number;
  result?: CallResult;
  answers: CallAnswer[];
  createdAt: string;
}
