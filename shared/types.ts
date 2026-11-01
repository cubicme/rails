// Domain types shared by server and web. No logic here.
//
// Entities:   Agent, Model, Context, Workflow (Step, Edge, VariableDef), Run (RunContext, Artifact, StepRecord, Request)
// Values:     Prompt, Protocol, Report — what we tell a step, how it must answer, what it answered.
//             Ask, Answer — what a step asked for at its boundary, and what came back.

// ---------------------------------------------------------------------------
// Agents and models
// ---------------------------------------------------------------------------

export type AgentId = 'claude' | 'codex';
export const AGENT_IDS: AgentId[] = ['claude', 'codex'];

/** Every effort level the runner knows. Each agent lists the subset it accepts. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * How an agent's CLI runs a step.
 *   batch        the CLI runs to completion on the prompt (`claude -p`, `codex exec`)
 *   interactive  the CLI runs in the step's tmux pane (claude only; for steps that need the Artifact tool)
 */
export type Driver = 'batch' | 'interactive';
export const DRIVERS: Driver[] = ['batch', 'interactive'];

/** A model an agent provides. `id` is the exact string the agent's CLI accepts. */
export interface Model {
  id: string;
  label?: string;
}

/** A harness that runs steps. Comes from config.json; the catalog serves it. */
export interface Agent {
  id: AgentId;
  label: string;
  /** Effort levels this agent accepts, in ascending order. */
  efforts: Effort[];
  /** Models this agent provides. A model belongs to exactly one agent. */
  models: Model[];
  /** Drivers this agent offers, in DRIVERS order. Never empty. */
  drivers: Driver[];
  /** The driver a step gets when it names none, or names one this agent does not offer. */
  defaultDriver: Driver;
}

/** Resolved settings an adapter turns into CLI flags. Absent means the agent's default. */
export interface ModelSettings {
  model?: string;
  effort?: Effort;
  driver?: Driver;
}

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
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export type StepKind = 'agent' | 'script';

/**
 * One FSM state. An agent step hands `dispatch` to an agent; a script step runs
 * `script` with bash. Both answer through the Protocol (see below).
 */
export interface Step {
  id: string;
  name: string;
  kind: StepKind;
  /** Preferred agent. The allocator may substitute a fallback. Ignored for script steps. */
  agent: AgentId;
  /** Must be one of the preferred agent's models. Absent means its default. Ignored for script steps. */
  model?: string;
  /** Must be one of the preferred agent's efforts. Absent means its default. Ignored for script steps. */
  effort?: Effort;
  /**
   * Must be one of the preferred agent's drivers. Absent means its default. A literal only (not bindable).
   * Ignored for script steps.
   */
  driver?: Driver;
  /** Plain-text instructions for the agent. Not a template. Ignored for script steps. */
  dispatch: string;
  /** Bash source. Ignored for agent steps. See Protocol for the environment it gets. */
  script: string;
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
export type VariableType = 'string' | 'agent' | 'model' | 'effort';
export const VARIABLE_TYPES: VariableType[] = ['string', 'agent', 'model', 'effort'];

/**
 * A run input declared by the workflow. Its value seeds run.current.vars[name] at start, so every
 * step sees it (prompt, WF_VAR_<NAME>) and a step may bind a field to it (Step.bindings).
 *   name     /^[A-Za-z_][A-Za-z0-9_]*$/, unique ignoring case, never the reserved `cwd`
 *   default  used when the run does not give a value; for model and effort '' means the agent's default
 */
export interface VariableDef {
  name: string;
  type: VariableType;
  default: string;
  description?: string;
}

/** Step fields that may take their value from a run variable at dispatch. */
export type BindableStepField = 'agent' | 'model' | 'effort' | 'dispatch' | 'script';
export const BINDABLE_STEP_FIELDS: BindableStepField[] = ['agent', 'model', 'effort', 'dispatch', 'script'];

/** Field -> variable name. A bound field's literal value is ignored; the variable's value at dispatch is used. */
export type StepBindings = Partial<Record<BindableStepField, string>>;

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
 *        steps, e.g. into a worktree.
 */
export type Vars = Record<string, string>;
export const RESERVED_VARS = { cwd: 'cwd' } as const;

/** A file in the run's artifacts directory. Steps write files there; the engine registers them. */
export interface Artifact {
  /** File name inside the artifacts directory. Unique within a run. */
  name: string;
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
 *   ASK: <question>         optional; ends the turn with a request instead of an outcome.
 *   ASK: {"title": "<question>", "options": ["a", "b"], "to": "user"}
 *                           the same with choices (options and to optional; to defaults to `user`).
 *                           The step's final message is the request's body.
 * Files written to artifactsDir are registered as artifacts after the step.
 *
 * Script environment: WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_REQUEST,
 * WF_ARTIFACTS_DIR, WF_ARTIFACTS_JSON, WF_VARS_JSON, WF_VAR_<KEY>
 * (key upper-cased, non [A-Z0-9] -> _). A continuation also gets WF_ANSWER (the answer text),
 * WF_ANSWER_OPTION (the chosen option or ''), WF_REQUEST_TITLE and WF_REQUEST_JSON (the answered Request).
 */
export interface Protocol {
  /** Labels of the step's outcome edges, in edge order. */
  outcomes: string[];
  /** True when the step has two or more outcome edges. */
  outcomeRequired: boolean;
  artifactsDir: string;
}

export type PromptSection =
  | { kind: 'project'; text: string; cwd: string }
  | { kind: 'request'; text: string }
  | { kind: 'task'; dispatch: string }
  | { kind: 'previous'; stepName: string; outcome?: string; messageArtifact: string }
  | { kind: 'answer'; request: Request; answer: Answer; askedAt: { stepIndex: number; messageArtifact: string } }
  | { kind: 'variables'; vars: Vars }
  | { kind: 'artifacts'; dir: string; items: Artifact[] }
  | { kind: 'protocol'; protocol: Protocol };

/** What an agent step was told, as structure. Rendered to text by the Fsm. */
export interface Prompt {
  sections: PromptSection[];
}

/** What a step asked for instead of reporting an outcome. */
export interface Ask {
  /** One-line question. Never blank. */
  title: string;
  /** Choices offered, unique and non-empty. Empty means a free-text answer. */
  options: string[];
  /** Who should answer. Defaults to `user`. */
  to: string;
}

/** What a step answered, parsed against its Protocol. */
export interface Report {
  outcome?: string;
  vars: Vars;
  /** When present the engine ignores `outcome` and waits for an answer; vars still apply. */
  ask?: Ask;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/** `waiting`: a step asked; no process is alive until its request is answered. */
export type RunStatus = 'running' | 'waiting' | 'paused' | 'done' | 'failed' | 'cancelled';
export type StepStatus = 'running' | 'succeeded' | 'failed';

/** A provider failure that the engine can retry. */
export interface AgentFailure {
  kind: 'capacity';
  message: string;
}

/** A delayed retry, saved with the run so a server restart keeps the deadline. */
export interface PendingRetry {
  stepIndex: number;
  attempt: number;
  maxAttempts: number;
  notBefore: string;
}

/** One executed (or executing) step of a run. */
export interface StepRecord {
  /** 0-based position in run.history. Also the step dir name. */
  index: number;
  stepId: string;
  stepName: string;
  kind: StepKind;
  preferredAgent: AgentId;
  /** Agent actually used after allocation. For script steps equals preferredAgent. */
  agent: AgentId;
  allocationReason: string;
  /** Settings the agent actually ran with. */
  model?: string;
  effort?: Effort;
  /** Driver the agent ran with. Absent for script steps and for records written before drivers existed. */
  driver?: Driver;
  /** Opaque resume token the adapter read after the step finished, when it found one. */
  session?: string;
  /** Id of the request this step raised. */
  asked?: string;
  /** Set on a continuation: the request it answers, and whether it resumed the asking step's session. */
  continues?: { request: string; resumed: boolean };
  /** `of` is the original attempt's index; attempt counts retries, starting at 1. */
  retry?: { of: number; attempt: number; resumed: boolean };
  failure?: AgentFailure;
  /** The run context this step was dispatched with. */
  context: RunContext;
  protocol: Protocol;
  /** Agent steps only. */
  prompt?: Prompt;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  status: StepStatus;
  /** Parsed from the step's output once finished. */
  report?: Report;
  /** Name of the artifact holding the step's final message, once finished. */
  messageArtifact?: string;
  /** Artifacts this step added, by name. */
  artifactsOut: string[];
  error?: string;
}

export interface Run {
  id: string;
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
  /**
   * Step waiting to be dispatched by the next engine tick.
   * null while a step is running or when the run has ended.
   */
  pendingStepId: string | null;
  /** When true the engine stops at the next step boundary and sets status 'paused'. */
  pauseRequested: boolean;
  history: StepRecord[];
  /** Every request raised in this run, oldest first. At most one is open, and only while status is waiting. */
  requests: Request[];
  /** Id of the answered request the next dispatch continues; null otherwise. */
  pendingAnswer: string | null;
  /** Present only while a capacity retry is pending. Older runs have no retry state. */
  pendingRetry?: PendingRetry;
  error?: string;
  createdAt: string;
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
export interface Request {
  id: string;
  runId: string;
  /** Index in run.history of the step that asked. */
  stepIndex: number;
  stepName: string;
  to: string;
  title: string;
  options: string[];
  status: RequestStatus;
  createdAt: string;
  answer?: Answer;
}

// ---------------------------------------------------------------------------
// Quota (unchanged; redesign pending)
// ---------------------------------------------------------------------------

export interface AgentUsage {
  used: number;
  quota: number;
  /** ISO date (Monday) of the week being counted. */
  weekStart: string;
}
