// HTTP contract between web and server. All bodies are JSON unless noted.
// Base path: /api
//
// Models, harnesses, accounts and availability: the broker's own HTTP contract (shared/broker.ts), proxied at /broker.
//
// Contexts
//   GET    /contexts                      -> Context[]
//   POST   /contexts        ContextInput  -> Context            (400 with problems; tools name stored workflows)
//   PUT    /contexts/:id    ContextInput  -> Context
//   DELETE /contexts/:id                  -> 204
//
// Workflows
//   GET    /workflows                     -> Workflow[]
//   GET    /workflows/:id                 -> Workflow
//   POST   /workflows       WorkflowInput -> Workflow           (400 with problems when invalid)
//   PUT    /workflows/:id   WorkflowInput -> Workflow           (bumps version)
//   POST   /workflows/:id/duplicate       -> Workflow           (201; a copy named "<name> (copy)" at version 1)
//   DELETE /workflows/:id                 -> 204
//
// Runs
//   GET    /runs                          -> RunSummary[]
//   GET    /runs/:id                      -> RunView                (so do all routes below that answer a run)
//   POST   /runs            StartRunInput -> Run                (409 when the workflow is invalid, or when the
//                                                                context is personal and no personal account can run
//                                                                an agent step; 400 with problems when a variable value
//                                                                is unknown, invalid for its type or makes a bound step
//                                                                invalid)
//   POST   /runs/:id/pause                -> Run
//   POST   /runs/:id/resume  ResumeInput? -> Run                (a failed run resumes in place when
//                                                                shared/recovery.ts resumePlan allows it; 409 with
//                                                                the reason when not, when expectedUpdatedAt is
//                                                                not the run's updatedAt, or when a failed run is
//                                                                sent no expectedUpdatedAt; 400 on a malformed body)
//   POST   /runs/:id/steps/:index/confirm-ended  ConfirmEndedInput -> Run (409 stale or still running; offered by
//                                                                StepStanding.actions)
//   POST   /runs/:id/cancel               -> Run
//   GET    /runs/:id/steps/:index/log?tail=<bytes>      -> StepLog
//   GET    /runs/:id/steps/:index/prompt                -> PromptText   (rendered prompt as sent)
//   GET    /runs/:id/artifacts/:name?tail=<bytes>       -> ArtifactText (text/plain body)
//   GET    /runs/:id/terminal                           -> TerminalView (asks no terminal: what Rails saw last)
//   POST   /runs/:id/rename      RenameInput            -> TerminalView (400 on a bad name; saved at once, and shown
//                                                                       in the terminal once it can be reached)
//   POST   /runs/:id/terminal/reconnect                 -> TerminalView (looks now, and makes the server listen again
//                                                                       where that is safe; 409 when replaced or ended)
//   None of these three changes the run, its updatedAt or its steps.
//
// Requests (what waiting runs ask for; the inbox)
//   GET    /runs/:id/requests/:requestId/review          -> redirect to the current local Inbox thread URL
//   GET    /requests?status=open|answered|all            -> RequestSummary[]  (newest first; default open;
//                                                                              all includes cancelled; never a
//                                                                              request addressed to a caller)
//   POST   /requests/:id/answer    AnswerInput           -> Run   (400 bad option or text; 404 unknown;
//                                                                 409 not open or run not waiting)
//   POST   /requests/:id/decline                         -> Run   (fails the run; 404, 409 as above)
//
// Errors: { error: string, problems?: string[] } with 400 (validation), 404 (missing), 409 (invalid state).

import type { ModelTokens } from './broker';
import type { CloseAction, CloseState } from './close';
import type { Context, Request, Run, RunStatus, Workflow } from './types';

export type ContextInput = Pick<Context, 'name' | 'cwd' | 'text' | 'personal' | 'tools'>;

export type WorkflowInput = Pick<
  Workflow,
  'name' | 'initialStepId' | 'steps' | 'edges' | 'variables' | 'description' | 'outputs' | 'release'
>;

export interface StartRunInput {
  workflowId: string;
  contextId: string;
  /** Becomes RunContext.request. */
  request: string;
  /** Values for the workflow's variables by name; missing ones take their default. */
  variables?: Record<string, string>;
}

export interface RunSummary {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersion: number;
  contextName: string;
  status: RunStatus;
  /**
   * The running steps in history order, then the pending ones in arrival order, then `in tool: <name>`
   * for each call whose child works. Empty when the run has ended. A step that is not claimed yet is
   * `<name> (launching)`, and one that Rails wants to end `<name> (stopping)`; stopping comes first.
   */
  currentStepNames: string[];
  stepsCompleted: number;
  /** The oldest open request of the run, when it has one. */
  openRequest?: { id: string; title: string };
  /** The run whose step called this run as a tool. Absent on a run a person started. */
  parentRunId?: string;
  /** The run's counted tokens per model: succeeded attempts with counts (shared/cost.ts countedByModel). Absent when none. */
  counted?: ModelTokens[];
  /** The name that the owner gave the run last (TerminalView.name). Absent when none. */
  name?: string;
  createdAt: string;
  updatedAt: string;
}

export type RequestStatusFilter = 'open' | 'answered' | 'all';
export const REQUEST_STATUS_FILTERS: RequestStatusFilter[] = ['open', 'answered', 'all'];

export interface RequestSummary {
  request: Request;
  workflowName: string;
  contextName: string;
  runStatus: RunStatus;
  /** The asking step's final message, when written. */
  messageArtifact?: string;
  /** Set when the request comes from a child run: the run a person started, at the top of the call chain. */
  topRun?: { id: string; workflowName: string };
}

/**
 * - `launching`: sent to a terminal, and not claimed yet.
 * - `stopping`: Rails wants it to end (Cancel, or the run failed), and it has not yet. This goes before launching.
 * - `lost`: it ended without a result. `evidence` says how Rails knows that its main command ended.
 * - `never-started`: its command did not run, and never will.
 */
export type StepPhase = 'launching' | 'running' | 'stopping' | 'lost' | 'never-started';

/**
 * Why a step cannot go on or end as it should. Rails looks again at `nextCheckAt`, by itself.
 * - `unknown`: Rails cannot tell whether its work runs.
 * - `blocked`: it runs, and cannot end yet.
 * - `launch`: no terminal has started it yet.
 */
export interface StepWait {
  kind: 'unknown' | 'blocked' | 'launch';
  reason: string;
  since?: string;
  nextCheckAt?: string;
  /**
   * `launch` only: how many more times Rails sends the launch by itself (the domain's own count). 0: none. Then, unless a launch already
   * sent starts the step by `nextCheckAt`, Rails withdraws it at that time, the step never starts, and the run fails.
   * A `stopping` step has neither this nor `nextCheckAt` for its launch: Rails sends no more and withdraws it now.
   */
  sendsLeft?: number;
}

/** `confirm-ended`: POST /runs/:id/steps/:index/confirm-ended with `attemptId` and the run's updatedAt as shown. */
export type StepAction = 'confirm-ended';

/**
 * What the owner must know of a step's attempt beyond its status, as the domain reports it (server/domain/standing.ts). Only for steps
 * that run, and for those that ended without a result.
 */
export interface StepStanding {
  index: number;
  attemptId: string;
  phase: StepPhase;
  /** Its supervisor is gone, so no further result is recorded. Something of it still runs. */
  orphaned?: true;
  /**
   * A `lost` step: `released` and `no-process` show that its main command ended, but not that everything it started did: a detached
   * tool that hides its environment is invisible. `reboot`: the Mac restarted since. `operator`: the owner confirmed it.
   */
  evidence?: 'reboot' | 'released' | 'no-process' | 'operator';
  /** Started before attempts had a supervisor. */
  legacy?: true;
  /** Nothing has claimed it yet, so a launch may still arrive: its end cannot be confirmed, only its withdrawal waited for. */
  unclaimed?: true;
  wait?: StepWait;
  actions: StepAction[];
}

/** A run with what the owner must know of its steps. `standing` is absent when no step needs it. */
export type RunView = Run & { standing?: StepStanding[] };

/** The operator has checked for detached work and confirms this exact attempt has ended. */
export interface ConfirmEndedInput { attemptId: string; expectedUpdatedAt: string }

/** Body of POST /runs/:id/resume, optional for a paused run. `expectedUpdatedAt`: the run's updatedAt as the client showed it; a newer run is not touched. A failed run is resumed only when it is given. */
export interface ResumeInput {
  expectedUpdatedAt?: string;
}

/**
 * With options, a given `option` must be one of them (case-insensitive); leaving it out makes `text` the
 * user's own answer, which must be non-blank. Without options, `option` is absent and `text` non-blank.
 */
export interface AnswerInput {
  option?: string;
  text: string;
}

export interface StepLog {
  runId: string;
  index: number;
  /** Raw agent log tail (claude stream-json lines or codex output). */
  log: string;
}

/**
 * How the run's terminal can be reached: GET /runs/:id/terminal. Nothing in it says whether work runs: that is the run's own.
 * - `none`: no terminal of the run is known yet.
 * - `connected`: its server was proven to be the one that the run's steps were started on.
 * - `disconnected`: that server may run, but cannot be reached now. Rails looks again at `nextCheckAt`.
 * - `replaced`: another server listens in its place. Final for that server: Rails repairs nothing and types nothing there.
 * - `ended`: that server is gone, and its windows with it.
 */
export type TerminalState = 'none' | 'connected' | 'disconnected' | 'replaced' | 'ended';

/** What the owner can do about the terminal. `reconnect`: POST /runs/:id/terminal/reconnect. `attach`: run attachCommand. */
export type TerminalAction = 'reconnect' | 'attach';

/** An interactive agent whose turn is over and that still runs, because Rails could not close it yet. */
export interface WaitingClose {
  index: number;
  stepName: string;
  attemptId: string;
  state: CloseState['state'];
  /** When the turn ended, or the request first could not be read. */
  since: string;
  reason?: string;
  /** When Rails tries again by itself. */
  nextTryAt?: string;
  /** What is safe for the owner to do. Cancel may discard what the agent did in that turn. */
  actions: CloseAction[];
  /** The hook of the turn that waits saved the agent's message. Absent when that is not known: no request read, an older hook, none saved. */
  messageSaved?: true;
  /**
   * Another server took the place of the terminal that this step was started in (R7). Only a terminal of the owner that is still
   * attached since before that reaches the agent. Nothing is offered that types or repairs there.
   */
  replaced?: true;
  /**
   * Rails cannot tell which terminal this step was started in, and another server took the place of a terminal of this run. That may
   * be this step's (R7), so nothing is offered that types or repairs there. Unlike `replaced`, nothing proves it.
   */
  mayBeReplaced?: true;
}

export interface TerminalView {
  runId: string;
  /**
   * The revision of the run's saved terminal record that this view shows. Each saved change of it has a higher one, whether it is a
   * name, an answer to it, a new session or a check. Of two views of the run, the one with the higher revision is the newer, whichever
   * arrived last. The waiting closes are read beside it and have no order of their own.
   */
  revision: number;
  /** The name asked for last. `applied`: the terminal shows it. */
  name?: { text: string; revision: number; applied: boolean; problem?: string };
  state: TerminalState;
  reason?: string;
  /** Since when the state is what it is. */
  since?: string;
  /** When Rails last asked. */
  checkedAt?: string;
  nextCheckAt?: string;
  /** A shell command that attaches to the run's session on that very server, or to nothing. Only while `connected`. */
  attachCommand?: string;
  actions: TerminalAction[];
  closes: WaitingClose[];
}

/** The longest name of a run, in characters. */
export const MAX_RUN_NAME = 80;

/** Body of POST /runs/:id/rename. Trimmed; 1 to MAX_RUN_NAME characters without control characters. */
export interface RenameInput {
  name: string;
}

export interface PromptText {
  runId: string;
  index: number;
  text: string;
}

export type { Context, Request, Run, Workflow };
