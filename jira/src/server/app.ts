// The dashboard's HTTP API under /jira/api (design D8) and the guards every request passes (D11).
// `createApp` is a plain `node:http` handler. It owns two small pieces of state: the account the last
// session saw, and the continuation tokens of "load more". Everything else is in the parts it is given.
//
// Rules this file keeps:
//  - A failed read is an error answer, never `{ items: [] }`.
//  - The query is decoded by the one view decoder. There is no field that carries query text.
//  - A log line holds the method, the route pattern, the status, the duration and a failure code. It never
//    holds a body, a query, a note, a cursor, an account or a ticket.

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { composeRequest, Failure, MAX_NOTE_CHARS, parseIssueKey, RAILS_ID, type FailureCode, type IssuePage, type JiraReader, type Outcome, type RailsList, type StartInput } from '../domain';
import { parseIssueQuery } from '../views';
import { boardReason, type Config } from './config';
import { isRecord, parseJson } from './json';
import { createLaunches } from './launches';
import { TAG, ViewError, type ViewStore } from './viewStore';

/** What the dashboard asks of Rails: two lists, and starting one run. */
export interface RailsReads {
  list(name: RailsList, signal?: AbortSignal): Promise<unknown[]>;
  /** Never rejects and takes no signal: a closed browser request must not abort a start Rails may have stored. */
  start(input: StartInput): Promise<Outcome>;
}

export interface LogEntry {
  method: string;
  /** A route pattern such as `PUT views/:id`, never the URL a client sent. */
  route: string;
  status: number;
  ms: number;
  code?: string;
}

export interface AppParts {
  config: Config;
  reader: JiraReader;
  views: ViewStore;
  rails: RailsReads;
  log: (entry: LogEntry) => void;
  /** The clock for the account cache, in milliseconds. */
  now?: () => number;
}

/** Answers a request. A request that is not for the API goes to `next` after it passed the guards. */
export type App = (req: IncomingMessage, res: ServerResponse, next?: () => void) => void;

const API = '/jira/api/';
/** How long the account of the last session is trusted for a view write (design D7). */
const ACCOUNT_TTL_MS = 5 * 60_000;
const MAX_TOKENS = 256;
const MAX_BODY_BYTES = 256 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const LAUNCH_ID = /^[A-Za-z0-9_-]{8,64}$/;

const STATUS: Record<FailureCode, number> = {
  malformed: 502,
  failed: 502,
  offline: 503,
  cli_missing: 503,
  timeout: 504,
  signed_out: 401,
  forbidden: 403,
  throttled: 429,
  account_changed: 409,
  scope_unavailable: 404,
  board_unavailable: 404,
  account_mismatch: 409,
};

/** A refusal with a fixed answer. Nothing else becomes an answer, so no other text can leak. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

interface Context {
  signal: AbortSignal;
  /** The decoded JSON body of a write; undefined for a read. */
  body: unknown;
  /** The values of the `:name` parts of the route, in order. */
  params: string[];
}

type Handler = (ctx: Context) => Promise<unknown>;
interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  handler: Handler;
}

export function createApp(parts: AppParts): App {
  const { config, reader, views, rails, log } = parts;
  const now = parts.now ?? Date.now;

  const launches = createLaunches((input) => rails.start(input));
  const hosts = allowedHosts(config);
  const origins = allowedOrigins(config);

  // The account of the last session. A new account drops every continuation token (design D7): a token
  // made under one login must never read rows under another. `generation` lets a read that was already
  // running when the account changed notice it.
  let known: { tag: string; at: number } | undefined;
  let generation = 0;
  const tokens = new Map<string, NonNullable<IssuePage['next']>>();
  const noteAccount = (tag: string) => {
    if (known?.tag !== tag) {
      tokens.clear();
      generation++;
    }
    known = { tag, at: now() };
  };
  const currentAccount = async (signal: AbortSignal): Promise<string> => {
    if (known && now() - known.at < ACCOUNT_TTL_MS) return known.tag;
    const identity = await reader.identity(signal);
    noteAccount(identity.tag);
    return identity.tag;
  };
  /** The account named by a write, which must be the current one. */
  const accountOf = async (body: Record<string, unknown>, signal: AbortSignal): Promise<string> => {
    if (typeof body.account !== 'string' || !TAG.test(body.account)) throw new Refusal(400, 'invalid');
    if (body.account !== (await currentAccount(signal))) throw new Failure('identity', 'account_changed');
    return body.account;
  };

  /** A page for the tab: the continuation becomes a token, unless the account changed while it was read. */
  const answerPage = (page: IssuePage, startedAt: number) => {
    if (generation !== startedAt) throw new Failure('search', 'account_changed');
    if (!page.next) return { items: page.items };
    const token = randomBytes(18).toString('base64url');
    tokens.set(token, page.next);
    if (tokens.size > MAX_TOKENS) tokens.delete(tokens.keys().next().value as string);
    return { items: page.items, next: token };
  };

  const routes: Route[] = [
    {
      method: 'GET',
      path: 'session',
      handler: async ({ signal }) => {
        const identity = await reader.identity(signal);
        noteAccount(identity.tag);
        const file = await stored(() => views.read(identity.tag));
        return { site: config.site, account: identity.tag, railsWebUrl: config.railsWebUrl, views: file.views, selectedId: file.selectedId };
      },
    },
    {
      method: 'POST',
      path: 'views',
      handler: async ({ body, signal }) => {
        const fields = exactly(body, ['account', 'view']);
        const tag = await accountOf(fields, signal);
        return stored(() => views.create(tag, fields.view));
      },
    },
    {
      method: 'PUT',
      path: 'views/:id',
      handler: async ({ body, signal, params }) => {
        const fields = exactly(body, ['account', 'view']);
        const tag = await accountOf(fields, signal);
        return stored(() => views.update(tag, params[0], fields.view));
      },
    },
    {
      method: 'DELETE',
      path: 'views/:id',
      handler: async ({ body, signal, params }) => {
        const tag = await accountOf(exactly(body, ['account']), signal);
        return stored(() => views.remove(tag, params[0]));
      },
    },
    {
      method: 'PUT',
      path: 'selection',
      handler: async ({ body, signal }) => {
        const fields = exactly(body, ['account', 'id']);
        const tag = await accountOf(fields, signal);
        const { id } = fields;
        if (typeof id !== 'string') throw new Refusal(400, 'invalid');
        return stored(() => views.select(tag, id));
      },
    },
    { method: 'GET', path: 'projects', handler: async ({ signal }) => (await reader.projects(signal)).map((p) => ({ key: p.key, name: p.name })) },
    {
      method: 'GET',
      path: 'boards',
      handler: async ({ signal }) =>
        (await reader.boards(signal)).map((b) => ({
          id: b.id,
          name: b.name,
          type: b.type,
          ...(b.projectKey ? { projectKey: b.projectKey } : {}),
          available: b.available,
          ...(b.reason ? { reason: b.reason } : {}),
        })),
    },
    {
      method: 'POST',
      path: 'issues',
      handler: async ({ body, signal }) => {
        const query = parseIssueQuery(exactly(body, ['query']).query);
        if (!query) throw new Refusal(400, 'invalid');
        // A board is read only when the owner enabled it (design D5). Otherwise nothing is asked of Jira, and the stored view stays.
        if (query.scope.kind === 'board' && boardReason(config, query.scope.boardId)) throw new Failure('search', 'board_unavailable');
        const startedAt = generation;
        return answerPage(await reader.search(query, signal), startedAt);
      },
    },
    {
      method: 'POST',
      path: 'issues/more',
      handler: async ({ body, signal }) => {
        const token = exactly(body, ['next']).next;
        if (typeof token !== 'string' || !TOKEN.test(token)) throw new Refusal(400, 'invalid');
        const next = tokens.get(token);
        if (!next) throw new Refusal(410, 'list_expired');
        // The token stays valid: a failed or lost answer can be asked for again.
        const startedAt = generation;
        return answerPage(await next(signal), startedAt);
      },
    },
    {
      method: 'GET',
      path: 'contexts',
      handler: async ({ signal }) =>
        trimmed('contexts', await rails.list('contexts', signal), (row) => {
          const { id, name, cwd, personal } = row;
          if (typeof id !== 'string' || typeof name !== 'string' || typeof cwd !== 'string') return undefined;
          return personal === true ? { id, name, cwd, personal } : { id, name, cwd };
        }),
    },
    {
      method: 'GET',
      path: 'workflows',
      handler: async ({ signal }) =>
        trimmed('workflows', await rails.list('workflows', signal), (row) =>
          typeof row.id === 'string' && typeof row.name === 'string' ? { id: row.id, name: row.name } : undefined,
        ),
    },
    {
      method: 'POST',
      path: 'launches',
      // The one write that leaves the dashboard. It takes no abort signal: the launch runs to its own
      // outcome (its deadline) even when the tab that asked has gone, and the table keeps that outcome.
      handler: async ({ body }) => {
        const f = exactly(body, ['launchId', 'issueKey', 'contextId', 'workflowId', 'note']);
        const key = parseIssueKey(f.issueKey);
        const { launchId, contextId, workflowId, note } = f;
        const is = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
        if (!key || !is(launchId, LAUNCH_ID) || !is(contextId, RAILS_ID) || !is(workflowId, RAILS_ID)) throw new Refusal(400, 'invalid');
        if (typeof note !== 'string' || note.length > MAX_NOTE_CHARS) throw new Refusal(400, 'invalid');
        const outcome = await launches.run(launchId, { contextId, workflowId, request: composeRequest(config.site, key, note) });
        if (outcome === 'conflict') throw new Refusal(409, 'launch_conflict');
        return outcome;
      },
    },
  ];

  return (req, res, next) => {
    const started = performance.now();
    const method = req.method ?? '';
    let route = 'guard';
    let code: string | undefined;
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, error: string, retryAfterSeconds?: number) => {
      code = error;
      if (retryAfterSeconds === undefined) return answer(status, { error });
      answer(status, { error, retryAfterSeconds }, { 'retry-after': String(retryAfterSeconds) });
    };

    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
      log({ method, route, status: res.writableFinished ? res.statusCode : 499, ms: Math.round(performance.now() - started), ...(code ? { code } : {}) });
    });

    if (!hosts.has((req.headers.host ?? '').toLowerCase())) return refuse(403, 'forbidden_host');
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) return refuse(403, 'forbidden_origin');

    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(API)) {
      route = 'ui';
      if (next) return next();
      return refuse(404, 'not_found');
    }

    const segments = url.pathname.slice(API.length).split('/');
    const matches = routes.flatMap((r) => {
      const params = matchPath(r.path, segments);
      return params ? [{ route: r, params }] : [];
    });
    route = 'unknown';
    if (matches.length === 0) return refuse(404, 'not_found');
    const match = matches.find((m) => m.route.method === method);
    if (!match) return refuse(405, 'method_not_allowed');
    route = `${match.route.method} ${match.route.path}`;

    void (async () => {
      try {
        let body: unknown;
        if (method !== 'GET') {
          if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new Refusal(415, 'unsupported_media_type');
          body = parseJson(await readBody(req, abort.signal));
        }
        const result = await match.route.handler({ signal: abort.signal, body, params: match.params });
        answer(200, result);
      } catch (err) {
        if (abort.signal.aborted) return;
        const mapped = describe(err);
        refuse(mapped.status, mapped.code, mapped.retryAfterSeconds);
      }
    })();
  };
}

/** The values of the `:name` parts when `segments` fit the pattern, else undefined. */
function matchPath(pattern: string, segments: string[]): string[] | undefined {
  const parts = pattern.split('/');
  if (parts.length !== segments.length) return undefined;
  const params: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].startsWith(':')) {
      if (parts[i] !== segments[i]) return undefined;
      continue;
    }
    if (segments[i].length === 0) return undefined;
    try {
      params.push(decodeURIComponent(segments[i]));
    } catch {
      return undefined;
    }
  }
  return params;
}

/** Turn every error into a fixed status and token. An error that is not one of ours is a 500 with no text. */
function describe(err: unknown): { status: number; code: string; retryAfterSeconds?: number } {
  if (err instanceof Refusal) return { status: err.status, code: err.code, retryAfterSeconds: err.retryAfterSeconds };
  if (err instanceof Failure) return { status: STATUS[err.code], code: err.code, retryAfterSeconds: err.retryAfterSeconds };
  return { status: 500, code: 'internal' };
}

/** A views-store call: its refusals have fixed answers and any other failure is a storage failure with no detail. */
async function stored<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ViewError) {
      if (err.code === 'invalid') throw new Refusal(400, 'invalid');
      if (err.code === 'not_found') throw new Refusal(404, 'view_not_found');
      if (err.code === 'last_view' || err.code === 'too_many') throw new Refusal(409, err.code);
    }
    throw new Refusal(500, 'storage_failed');
  }
}

/** The body as a record with no field outside `allowed`; anything else is a 400. */
function exactly(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(body) || !Object.keys(body).every((k) => allowed.includes(k))) throw new Refusal(400, 'invalid');
  return body;
}

/** Keep only the fields the tab needs. One row that does not fit makes the whole list malformed. */
function trimmed(list: RailsList, rows: unknown[], pick: (row: Record<string, unknown>) => object | undefined): object[] {
  const out = rows.map((row) => (isRecord(row) ? pick(row) : undefined));
  if (out.some((row) => row === undefined)) throw new Failure(list, 'malformed');
  return out as object[];
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    if (signal.aborted) break;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Refusal(413, 'too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The Host values a request may carry: the dashboard's own port on loopback, and the Rails web host (its proxy). */
function allowedHosts(config: Config): Set<string> {
  const port = config.port;
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, new URL(config.railsWebUrl).host.toLowerCase()]);
}

function allowedOrigins(config: Config): Set<string> {
  const port = config.port;
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`, new URL(config.railsWebUrl).origin]);
}
