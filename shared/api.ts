// HTTP contract between web and server. All bodies are JSON.
// Base path: /api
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
//   POST   /workflows       WorkflowInput -> Workflow
//   PUT    /workflows/:id   WorkflowInput -> Workflow   (bumps version)
//   DELETE /workflows/:id                 -> 204
//
// Runs
//   GET    /runs                          -> RunSummary[]
//   GET    /runs/:id                      -> Run
//   POST   /runs            StartRunInput -> Run
//   POST   /runs/:id/pause                -> Run
//   POST   /runs/:id/resume               -> Run
//   POST   /runs/:id/cancel               -> Run
//   GET    /runs/:id/steps/:index/log?tail=<bytes> -> StepLog
//
// Agents
//   GET    /agents/usage                  -> Record<AgentId, AgentUsage>
//
// Errors: { error: string } with 400 (validation), 404 (missing), 409 (invalid state).

import type { AgentId, AgentUsage, Context, Run, RunStatus, Workflow } from './types';

export type ContextInput = Pick<Context, 'name' | 'cwd' | 'text'>;

export type WorkflowInput = Pick<Workflow, 'name' | 'initialStepId' | 'steps' | 'edges'>;

export interface StartRunInput {
  workflowId: string;
  contextId: string;
  initialDispatch: string;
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

export type AgentUsageResponse = Record<AgentId, AgentUsage>;

export type { AgentId, AgentUsage, Context, Run, Workflow };
