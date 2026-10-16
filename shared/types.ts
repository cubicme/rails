// Domain types shared by server and web. No logic here.

export type AgentId = 'claude' | 'codex';
export const AGENT_IDS: AgentId[] = ['claude', 'codex'];

/** Project context: where an agent works and what it should know about the project. */
export interface Context {
  id: string;
  name: string;
  /** Absolute working directory the agents run in. */
  cwd: string;
  /** Free text prepended to every step prompt of a run using this context. */
  text: string;
  createdAt: string;
  updatedAt: string;
}

/** How hard the agent thinks. Each agent maps a level it does not support to its nearest one. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Model and effort an agent runs with. An absent field means the agent's own default. */
export interface ModelSettings {
  model?: string;
  effort?: Effort;
}

export type StepKind = 'agent' | 'script';

/**
 * One FSM state. Either an agent step (dispatch text given to an agent) or a
 * script step (bash run directly, no agent, no quota). Both report the same
 * way: optional `OUTCOME:` and `VARS:` lines in their final output.
 */
export interface Step {
  id: string;
  name: string;
  kind: StepKind;
  /** Preferred agent. The allocator may substitute a fallback. Ignored for script steps. */
  agent: AgentId;
  /** Plain-text instructions for the agent. Not a template. Ignored for script steps. */
  dispatch: string;
  /**
   * Model name or alias for the preferred agent, e.g. `opus` or `gpt-5.5`. Absent means
   * the agent's default. Not passed to a fallback agent. Ignored for script steps.
   */
  model?: string;
  /** Effort level, passed to whichever agent serves the step. Ignored for script steps. */
  effort?: Effort;
  /**
   * Bash source for script steps. Ignored for agent steps. Runs in the step's cwd with
   * env WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_VARS_JSON and WF_VAR_<KEY>
   * (key upper-cased, non-alphanumerics replaced by _). Its stdout is the "last message".
   */
  script: string;
  /** Canvas position for the editor. */
  position: { x: number; y: number };
}

/**
 * One FSM transition.
 * `outcome` is the label the agent must report to take this edge.
 * Reserved labels:
 *   ''      only valid when the step has exactly one outgoing edge; always taken
 *   '*'     taken when the reported outcome matches no other edge
 *   'error' taken when the agent process exits non-zero
 */
export interface Edge {
  id: string;
  from: string;
  to: string;
  outcome: string;
}

export interface Workflow {
  id: string;
  name: string;
  /** Incremented on every save. A run snapshots the workflow it started with. */
  version: number;
  initialStepId: string | null;
  steps: Step[];
  edges: Edge[];
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
export type StepStatus = 'running' | 'succeeded' | 'failed';

/**
 * Variables flow between steps as flat string key/values.
 * Reserved key:
 *   cwd  when set, later steps run in this directory instead of context.cwd
 *        (e.g. a worktree created by an earlier step).
 */
export type Vars = Record<string, string>;
export const RESERVED_VARS = { cwd: 'cwd' } as const;

/** One executed (or executing) step of a run. */
export interface StepRecord {
  /** 0-based position in run.history. Also the tmux window name suffix and step dir name. */
  index: number;
  stepId: string;
  stepName: string;
  preferredAgent: AgentId;
  /** Agent actually used after allocation. */
  agent: AgentId;
  allocationReason: string;
  /** Model the agent was told to use; absent when it ran its default. */
  model?: string;
  /** Effort the agent was told to use; absent when it ran its default. */
  effort?: Effort;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  status: StepStatus;
  /** Outcome label parsed from the agent's final message, if any. */
  outcome?: string;
  /** Final agent message, used for outcome and vars parsing and shown in the UI. */
  lastMessage?: string;
  /** Variables the agent emitted in this step. Merged into run.vars. */
  varsOut?: Vars;
  error?: string;
}

export interface Run {
  id: string;
  workflowId: string;
  /** Immutable snapshot taken at start. */
  workflow: Workflow;
  contextId: string;
  /** Immutable snapshot taken at start. */
  context: Context;
  /** Appended to the initial step's dispatch for this run only. */
  initialDispatch: string;
  status: RunStatus;
  vars: Vars;
  /**
   * Step waiting to be dispatched by the next engine tick.
   * null while a step is running or when the run has ended.
   */
  pendingStepId: string | null;
  /** When true the engine stops at the next step boundary and sets status 'paused'. */
  pauseRequested: boolean;
  history: StepRecord[];
  /** tmux session name, e.g. wf-<runId>. */
  tmuxSession: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentUsage {
  used: number;
  quota: number;
  /** ISO date (Monday) of the week being counted. */
  weekStart: string;
}
