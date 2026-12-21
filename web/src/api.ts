// Typed client for the HTTP contract in shared/api.ts. Base path: /api (proxied by Vite).
import type {
  AnswerInput,
  ConfirmEndedInput,
  ContextInput,
  PromptText,
  RequestStatusFilter,
  RequestSummary,
  ResumeInput,
  RunSummary,
  RunView,
  StartRunInput,
  StepLog,
  RenameInput,
  TerminalView,
  WorkflowInput,
} from '../../shared/api';
import type { Context, Workflow } from '../../shared/types';

const BASE = '/api';

/** Thrown for every non-2xx response; `message` is the server's `{ error }` text when present. */
export class ApiError extends Error {
  readonly status: number;
  /** Validation problems from a 400 response, also listed in `message`. */
  readonly problems: string[];

  constructor(message: string, status: number, problems: string[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.problems = problems;
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

async function send(method: string, path: string, accept: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method, headers: { Accept: accept } };
  if (body !== undefined) {
    init.headers = { ...init.headers, 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, init);
  if (!res.ok) throw responseError(method, BASE + path, res, await res.text());
  return res;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, 'application/json', body);
  const text = await res.text();
  if (res.status === 204 || text === '') return undefined as T;
  return JSON.parse(text) as T;
}

/** For text/plain routes: the body as is. */
async function requestText(path: string): Promise<string> {
  const res = await send('GET', path, 'text/plain, application/json');
  return res.text();
}

/**
 * The ApiError for a non-2xx response to `method url` with body `text`: the `{ error, problems }` the
 * server sent, or a generic message. Also used for the broker, which answers errors the same way.
 */
export function responseError(method: string, url: string, res: Response, text: string): ApiError {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const { error, problems } = parsed as { error: unknown; problems?: unknown };
      const list = Array.isArray(problems) ? problems.filter((p): p is string => typeof p === 'string') : [];
      if (typeof error === 'string' && error) {
        // The message may already summarize some problems; list only the ones it leaves out.
        const unlisted = list.filter((p) => !error.includes(p));
        const message = [error, ...unlisted.map((p) => `- ${p}`)].join('\n');
        return new ApiError(message, res.status, list);
      }
    }
  } catch {
    // Not JSON: fall through to a generic message.
  }
  const detail = text.trim().slice(0, 200);
  return new ApiError(
    `${method} ${url} failed: ${res.status} ${res.statusText}${detail ? ` (${detail})` : ''}`,
    res.status,
  );
}

const enc = encodeURIComponent;
const tail = (bytes?: number) => (bytes !== undefined ? `?tail=${bytes}` : '');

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
  duplicateWorkflow: (id: string) => request<Workflow>('POST', `/workflows/${enc(id)}/duplicate`),

  // Runs
  listRuns: () => request<RunSummary[]>('GET', '/runs'),
  getRun: (id: string) => request<RunView>('GET', `/runs/${enc(id)}`),
  startRun: (input: StartRunInput) => request<RunView>('POST', '/runs', input),
  pauseRun: (id: string) => request<RunView>('POST', `/runs/${enc(id)}/pause`),
  confirmEnded: (id: string, index: number, input: ConfirmEndedInput) => request<RunView>('POST', `/runs/${enc(id)}/steps/${index}/confirm-ended`, input),
  resumeRun: (id: string, input: ResumeInput) => request<RunView>('POST', `/runs/${enc(id)}/resume`, input),
  cancelRun: (id: string) => request<RunView>('POST', `/runs/${enc(id)}/cancel`),
  stepLog: (id: string, index: number, tailBytes?: number) =>
    request<StepLog>('GET', `/runs/${enc(id)}/steps/${index}/log${tail(tailBytes)}`),
  /** The run's terminal: what the server saw last, how to attach, its name and closes that wait. */
  terminal: (id: string) => request<TerminalView>('GET', `/runs/${enc(id)}/terminal`),
  renameRun: (id: string, input: RenameInput) => request<TerminalView>('POST', `/runs/${enc(id)}/rename`, input),
  reconnectTerminal: (id: string) => request<TerminalView>('POST', `/runs/${enc(id)}/terminal/reconnect`),
  stepPrompt: (id: string, index: number) =>
    request<PromptText>('GET', `/runs/${enc(id)}/steps/${index}/prompt`),
  /** Text of an artifact file, or its last `tailBytes` bytes. */
  artifact: (id: string, name: string, tailBytes?: number) =>
    requestText(`/runs/${enc(id)}/artifacts/${enc(name)}${tail(tailBytes)}`),

  // Requests
  listRequests: (status: RequestStatusFilter) => request<RequestSummary[]>('GET', `/requests?status=${status}`),
  /** Answers the request; its run continues the asking step. */
  answerRequest: (id: string, input: AnswerInput) => request<RunView>('POST', `/requests/${enc(id)}/answer`, input),
  /** Declines the request, which fails its run. A quota question cannot be declined (409). */
  declineRequest: (id: string) => request<RunView>('POST', `/requests/${enc(id)}/decline`),
};
