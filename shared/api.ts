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
//   GET    /runs/:id                      -> RunDetails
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
//   POST   /runs/:id/steps/:index/confirm-ended  ConfirmEndedInput -> Run (409 stale or still running)
//   POST   /runs/:id/cancel               -> Run
//   GET    /runs/:id/steps/:index/log?tail=<bytes>      -> StepLog
//   GET    /runs/:id/steps/:index/prompt                -> PromptText   (rendered prompt as sent)
//   GET    /runs/:id/artifacts/:name?tail=<bytes>       -> ArtifactText (text/plain body)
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
   * for each call whose child works. Empty when the run has ended.
   */
  currentStepNames: string[];
  stepsCompleted: number;
  /** The oldest open request of the run, when it has one. */
  openRequest?: { id: string; title: string };
  /** The run whose step called this run as a tool. Absent on a run a person started. */
  parentRunId?: string;
  /** The run's counted tokens per model: succeeded attempts with counts (shared/cost.ts countedByModel). Absent when none. */
  counted?: ModelTokens[];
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

export interface RunDetails extends Run {
  /** Failed legacy steps eligible for a fresh check with confirm-ended, using this run's updatedAt. */
  confirmations?: { index: number; attemptId: string }[];
}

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
  /** Shell command to inspect the live session. */
  attachCommand: string;
}

export interface PromptText {
  runId: string;
  index: number;
  text: string;
}

export type { Context, Request, Run, Workflow };
