// Typed client for the HTTP contract in shared/api.ts. Base path: /api (proxied by Vite).
import type {
  AgentUsageResponse,
  ContextInput,
  RunSummary,
  StartRunInput,
  StepLog,
  WorkflowInput,
} from '../../shared/api';
import type { Context, Run, Workflow } from '../../shared/types';

const BASE = '/api';

/** Thrown for every non-2xx response; `message` is the server's `{ error }` text when present. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    init.headers = { ...init.headers, 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  if (!res.ok) throw new ApiError(failureMessage(method, path, res, text), res.status);
  if (res.status === 204 || text === '') return undefined as T;
  return JSON.parse(text) as T;
}

function failureMessage(method: string, path: string, res: Response, text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (typeof error === 'string' && error) return error;
    }
  } catch {
    // Not JSON: fall through to a generic message.
  }
  const detail = text.trim().slice(0, 200);
  return `${method} ${BASE}${path} failed: ${res.status} ${res.statusText}${detail ? ` (${detail})` : ''}`;
}

const enc = encodeURIComponent;

export const api = {
  // Contexts
  listContexts: () => request<Context[]>('GET', '/contexts'),
  createContext: (input: ContextInput) => request<Context>('POST', '/contexts', input),
  updateContext: (id: string, input: ContextInput) =>
    request<Context>('PUT', `/contexts/${enc(id)}`, input),
  deleteContext: (id: string) => request<void>('DELETE', `/contexts/${enc(id)}`),

  // Workflows
  listWorkflows: () => request<Workflow[]>('GET', '/workflows'),
  getWorkflow: (id: string) => request<Workflow>('GET', `/workflows/${enc(id)}`),
  createWorkflow: (input: WorkflowInput) => request<Workflow>('POST', '/workflows', input),
  updateWorkflow: (id: string, input: WorkflowInput) =>
    request<Workflow>('PUT', `/workflows/${enc(id)}`, input),
  deleteWorkflow: (id: string) => request<void>('DELETE', `/workflows/${enc(id)}`),

  // Runs
  listRuns: () => request<RunSummary[]>('GET', '/runs'),
  getRun: (id: string) => request<Run>('GET', `/runs/${enc(id)}`),
  startRun: (input: StartRunInput) => request<Run>('POST', '/runs', input),
  pauseRun: (id: string) => request<Run>('POST', `/runs/${enc(id)}/pause`),
  resumeRun: (id: string) => request<Run>('POST', `/runs/${enc(id)}/resume`),
  cancelRun: (id: string) => request<Run>('POST', `/runs/${enc(id)}/cancel`),
  stepLog: (id: string, index: number, tailBytes?: number) =>
    request<StepLog>(
      'GET',
      `/runs/${enc(id)}/steps/${index}/log${tailBytes !== undefined ? `?tail=${tailBytes}` : ''}`,
    ),

  // Agents
  agentUsage: () => request<AgentUsageResponse>('GET', '/agents/usage'),
};
