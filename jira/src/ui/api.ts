// The tab's only door to the dashboard server: relative URLs under /jira/api, one function per route.
// Every answer is decoded here. A body that does not fit is a `bad_answer` problem (or, for a launch,
// an unconfirmed start), never a half-trusted object. The shapes are in jira/README.md.

import { MAX_NOTE_CHARS, parseIssueId, parseIssueKey, parseProjectKey, type Board, type IssueKey, type IssueQuery, type Outcome, type Project, type Site, type Ticket } from '../domain';
import { parseViewsFile, type ViewInput, type ViewsFile } from '../views';

/** `network` and `bad_answer` come from this file; every other code is the `error` token the server sent. */
export interface Problem {
  code: string;
  status: number;
  retryAfterSeconds?: number;
}

export type Result<T> = { ok: true; value: T } | { ok: false; problem: Problem };

export interface Session {
  site: Site;
  account: string;
  railsWebUrl: string;
  file: ViewsFile;
}

export interface Page {
  items: Ticket[];
  /** Absent on the last page. */
  next?: string;
}

export interface ContextRow {
  id: string;
  name: string;
  cwd: string;
  personal: boolean;
}

export interface WorkflowRow {
  id: string;
  name: string;
}

export interface LaunchRequest {
  launchId: string;
  issueKey: IssueKey;
  contextId: string;
  workflowId: string;
  /** Always sent: `""` for none. At most NOTE_LIMIT characters. */
  note: string;
}

/**
 * What the dashboard's answer to a launch means for the draft.
 *  - `outcome`: the server observed what Rails did.
 *  - `refused`: the server checked the request and sent nothing to Rails (400, 403, 413, 415).
 *  - `unconfirmed`: anything else, including a lost connection. A run may exist, so nothing is retried.
 */
export type LaunchAnswer = { kind: 'outcome'; outcome: Outcome } | { kind: 'refused' } | { kind: 'unconfirmed' };

export const NOTE_LIMIT = MAX_NOTE_CHARS;

export interface Api {
  session(): Promise<Result<Session>>;
  createView(account: string, view: ViewInput): Promise<Result<ViewsFile>>;
  updateView(account: string, id: string, view: ViewInput): Promise<Result<ViewsFile>>;
  removeView(account: string, id: string): Promise<Result<ViewsFile>>;
  select(account: string, id: string): Promise<Result<ViewsFile>>;
  projects(): Promise<Result<Project[]>>;
  boards(): Promise<Result<Board[]>>;
  issues(query: IssueQuery): Promise<Result<Page>>;
  more(next: string): Promise<Result<Page>>;
  contexts(): Promise<Result<ContextRow[]>>;
  workflows(): Promise<Result<WorkflowRow[]>>;
  launch(request: LaunchRequest): Promise<LaunchAnswer>;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const SITE = /^[A-Za-z0-9.-]{1,253}$/;
const CODE = /^[a-z_]{1,40}$/;

function list<T>(v: unknown, item: (row: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.map(item);
  return out.some((row) => row === undefined) ? undefined : (out as T[]);
}

function decodeTicket(v: unknown): Ticket | undefined {
  if (!isRec(v) || !str(v.site) || !SITE.test(v.site) || !str(v.summary) || !str(v.status) || !str(v.created) || !str(v.updated)) return undefined;
  const id = parseIssueId(v.id);
  const key = parseIssueKey(v.key);
  return id && key ? { site: v.site as Site, id, key, summary: v.summary, status: v.status, created: v.created, updated: v.updated } : undefined;
}

function decodePage(v: unknown): Page | undefined {
  if (!isRec(v)) return undefined;
  const items = list(v.items, decodeTicket);
  if (!items || (v.next !== undefined && !str(v.next))) return undefined;
  return v.next === undefined ? { items } : { items, next: v.next as string };
}

function decodeSession(v: unknown): Session | undefined {
  if (!isRec(v) || !str(v.site) || !SITE.test(v.site) || !str(v.account) || !str(v.railsWebUrl)) return undefined;
  const file = parseViewsFile({ version: 1, views: v.views, selectedId: v.selectedId });
  return file ? { site: v.site as Site, account: v.account, railsWebUrl: v.railsWebUrl.replace(/\/+$/, ''), file } : undefined;
}

const decodeContext = (v: unknown): ContextRow | undefined =>
  isRec(v) && str(v.id) && str(v.name) && str(v.cwd) ? { id: v.id, name: v.name, cwd: v.cwd, personal: v.personal === true } : undefined;
const decodeWorkflow = (v: unknown): WorkflowRow | undefined => (isRec(v) && str(v.id) && str(v.name) ? { id: v.id, name: v.name } : undefined);
function decodeProject(v: unknown): Project | undefined {
  const key = isRec(v) ? parseProjectKey(v.key) : undefined;
  return key && isRec(v) && str(v.name) ? { key, name: v.name } : undefined;
}

function decodeBoard(v: unknown): Board | undefined {
  if (!isRec(v) || typeof v.id !== 'number' || !Number.isSafeInteger(v.id) || v.id < 1 || !str(v.name) || v.name === '' || !str(v.type) || typeof v.available !== 'boolean') return undefined;
  const projectKey = v.projectKey === undefined ? undefined : parseProjectKey(v.projectKey);
  if (v.projectKey !== undefined && !projectKey) return undefined;
  const base = { id: v.id, name: v.name, type: v.type, ...(projectKey ? { projectKey } : {}) };
  // A board that cannot be read says why, and one that can says nothing.
  if (v.available) return v.reason === undefined ? { ...base, available: true } : undefined;
  return v.reason === 'no_credentials' || v.reason === 'not_verified' ? { ...base, available: false, reason: v.reason } : undefined;
}

/** The four outcomes, strictly. A run link must be an http(s) address, because it becomes an anchor. */
function decodeOutcome(v: unknown): Outcome | undefined {
  if (!isRec(v)) return undefined;
  switch (v.kind) {
    case 'started': {
      if (!str(v.runId) || v.runId === '' || !str(v.runUrl)) return undefined;
      try {
        const { protocol } = new URL(v.runUrl);
        return protocol === 'http:' || protocol === 'https:' ? { kind: 'started', runId: v.runId, runUrl: v.runUrl } : undefined;
      } catch {
        return undefined;
      }
    }
    case 'rejected': {
      const problems = list(v.problems, (p) => (str(p) ? p : undefined));
      return typeof v.status === 'number' && str(v.message) && problems ? { kind: 'rejected', status: v.status, message: v.message, problems } : undefined;
    }
    case 'offline':
      return { kind: 'offline' };
    case 'unconfirmed':
      return str(v.message) ? { kind: 'unconfirmed', message: v.message } : { kind: 'unconfirmed' };
    default:
      return undefined;
  }
}

export function createApi(fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init)): Api {
  const BASE = '/jira/api/';

  /** One request. `status` is 0 when no answer came at all. */
  async function call(method: string, route: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await fetchImpl(BASE + route, {
        method,
        cache: 'no-store',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch {
      return { status: 0, json: undefined };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
    return { status: res.status, json };
  }

  async function read<T>(method: string, route: string, body: unknown, decode: (json: unknown) => T | undefined): Promise<Result<T>> {
    const { status, json } = await call(method, route, body);
    if (status === 0) return { ok: false, problem: { code: 'network', status } };
    if (status === 200) {
      const value = decode(json);
      return value === undefined ? { ok: false, problem: { code: 'bad_answer', status } } : { ok: true, value };
    }
    const code = isRec(json) && str(json.error) && CODE.test(json.error) ? json.error : 'unknown';
    const retry = isRec(json) && typeof json.retryAfterSeconds === 'number' && Number.isFinite(json.retryAfterSeconds) ? json.retryAfterSeconds : undefined;
    return { ok: false, problem: { code, status, ...(retry === undefined ? {} : { retryAfterSeconds: retry }) } };
  }

  const viewsFile = (json: unknown) => parseViewsFile(json);
  const enc = encodeURIComponent;

  return {
    session: () => read('GET', 'session', undefined, decodeSession),
    createView: (account, view) => read('POST', 'views', { account, view }, viewsFile),
    updateView: (account, id, view) => read('PUT', `views/${enc(id)}`, { account, view }, viewsFile),
    removeView: (account, id) => read('DELETE', `views/${enc(id)}`, { account }, viewsFile),
    select: (account, id) => read('PUT', 'selection', { account, id }, viewsFile),
    projects: () => read('GET', 'projects', undefined, (j) => list(j, decodeProject)),
    boards: () => read('GET', 'boards', undefined, (j) => list(j, decodeBoard)),
    issues: (query) => read('POST', 'issues', { query }, decodePage),
    more: (next) => read('POST', 'issues/more', { next }, decodePage),
    contexts: () => read('GET', 'contexts', undefined, (j) => list(j, decodeContext)),
    workflows: () => read('GET', 'workflows', undefined, (j) => list(j, decodeWorkflow)),
    async launch(request) {
      // No client timeout and no retry: the server's own deadline (30 s) ends every launch with an outcome.
      const { status, json } = await call('POST', 'launches', request);
      if (status === 200) {
        const outcome = decodeOutcome(json);
        if (outcome) return { kind: 'outcome', outcome };
      }
      // The server checks these before it sends anything to Rails.
      if (status === 400 || status === 403 || status === 413 || status === 415) return { kind: 'refused' };
      return { kind: 'unconfirmed' };
    },
  };
}
