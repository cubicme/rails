// HTTP contract between web and server. All bodies are JSON unless noted.
// Base path: /api
//
// Agents
//   GET    /agents                        -> Agent[]            (the catalog)
//   GET    /agents/usage                  -> Record<AgentId, AgentUsage>
//
// Contexts
//   GET    /contexts                      -> Context[]
//   POST   /contexts        ContextInput  -> Context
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
//   GET    /runs/:id                      -> Run
//   POST   /runs            StartRunInput -> Run                (409 when the workflow is invalid; 400 with problems
//                                                                when a variable value is unknown, invalid for its type
//                                                                or makes a bound step invalid)
//   POST   /runs/:id/pause                -> Run
//   POST   /runs/:id/resume               -> Run
//   POST   /runs/:id/cancel               -> Run
//   GET    /runs/:id/steps/:index/log?tail=<bytes>      -> StepLog
//   GET    /runs/:id/steps/:index/prompt                -> PromptText   (rendered prompt as sent)
//   GET    /runs/:id/artifacts/:name?tail=<bytes>       -> ArtifactText (text/plain body)
//
// Errors: { error: string, problems?: string[] } with 400 (validation), 404 (missing), 409 (invalid state).

import type { Agent, AgentId, AgentUsage, Context, Run, RunStatus, Workflow } from './types';

export type ContextInput = Pick<Context, 'name' | 'cwd' | 'text'>;

export type WorkflowInput = Pick<Workflow, 'name' | 'initialStepId' | 'steps' | 'edges' | 'variables'>;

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
  currentStepName: string | null;
  stepsCompleted: number;
  createdAt: string;
  updatedAt: string;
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

export type AgentUsageResponse = Record<AgentId, AgentUsage>;

export type { Agent, AgentId, AgentUsage, Context, Run, Workflow };
