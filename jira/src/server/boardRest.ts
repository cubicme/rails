// The board search (design D5): Jira's own list of a board's issues, read over REST with the owner's
// Jira login. Jira owns board membership; this file never works it out from a status, a filter or a project.
//
//  - Only GET, only to https://<site>, redirects refused, a deadline and a size cap on every read.
//  - Before a page is reported, three reads with the same login must succeed: the account is the one
//    twg reports, the board's configuration is readable, and so is the saved filter it names. An
//    inaccessible board answers an empty page, so an empty page alone proves nothing.
//  - `next` is a closure holding the query, the board and the token together, so a token is never
//    used with another query. A page is decoded whole or rejected whole.
//  - A failure carries a fixed code and a delay, never text from Jira, and the credentials only ever
//    appear in the Authorization header of the request this file makes.

import {
  Failure,
  parseIssueId,
  parseIssueKey,
  type AccountId,
  type AccountTag,
  type FailureCode,
  type IssuePage,
  type IssueQuery,
  type Site,
  type Ticket,
} from '../domain';
import { ACCOUNT_ID, accountTag } from './account';
import type { RestCredentials } from './config';
import { MAX_RETRY_AFTER_SECONDS, type Gate } from './gate';
import { isRecord, parseJson } from './json';
import { toBoardJql } from './jql';

/** The fields a ticket row needs. */
const FIELDS = 'summary,status,resolution,created,updated';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const CONFIRM_TTL_MS = 60_000;
const FILTER_ID = /^[1-9][0-9]{0,18}$/;
/** Jira's page tokens are opaque. Printable ASCII only, and the value is always percent-encoded. */
const PAGE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const RETRY_AFTER = /^[0-9]{1,6}$/;
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ETIMEDOUT']);
const JIRA_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/;

export interface BoardRestOptions {
  site: Site;
  credentials: RestCredentials;
  /** The account twg is signed in as. The REST login must be the same account. */
  account(signal?: AbortSignal): Promise<AccountTag>;
  gate: Gate;
  /** Tickets per page. */
  pageSize: number;
  now: () => number;
  /** Replaces `https://<site>`. Only tests give it, to reach a peer on this machine. */
  origin?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface BoardRest {
  search(boardId: number, query: IssueQuery, signal?: AbortSignal): Promise<IssuePage>;
  /** The twg login changed: what was confirmed for the old one no longer holds. */
  forgetConfirmations(): void;
}

/** How a status that is not a success maps for one read. 401, 429, redirects and the rest are the same for all reads. */
interface Statuses {
  forbidden: FailureCode;
  notFound: FailureCode;
}
const PLAIN: Statuses = { forbidden: 'forbidden', notFound: 'failed' };
/** The board and its filter: not being able to read them is a scope that is not there, never an empty list. */
const SCOPE: Statuses = { forbidden: 'scope_unavailable', notFound: 'scope_unavailable' };
const ISSUES: Statuses = { forbidden: 'forbidden', notFound: 'scope_unavailable' };

export function createBoardRest(options: BoardRestOptions): BoardRest {
  const { site, credentials, gate, now } = options;
  const origin = options.origin ?? `https://${site}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  /** One GET. Resolves with the parsed JSON of a 200; rejects with a Failure, or the caller's abort reason. */
  async function get(path: string, statuses: Statuses, signal?: AbortSignal): Promise<unknown> {
    gate.check('search');
    const deadline = AbortSignal.timeout(timeoutMs);
    const both = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const res = await fetch(`${origin}${path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: { authorization: credentials.authorization(), accept: 'application/json' },
        signal: both,
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        throw failureOf(res.status, res.headers.get('retry-after'), statuses);
      }
      const json = parseJson(await readCapped(res, maxBytes));
      if (json === undefined) throw new Failure('search', 'malformed');
      return json;
    } catch (err) {
      const failure = toFailure(err, signal, deadline);
      gate.note(failure);
      throw failure;
    }
  }

  // The confirmations of one board, shared by concurrent callers and kept for a minute. A failed one is not kept.
  const confirmations = new Map<number, { read: Promise<void>; at: number }>();
  const confirm = (boardId: number, signal?: AbortSignal): Promise<void> => {
    let entry = confirmations.get(boardId);
    if (!entry || now() - entry.at >= CONFIRM_TTL_MS) {
      const created = { read: confirmRead(boardId), at: now() };
      entry = created;
      confirmations.set(boardId, created);
      created.read.catch(() => {
        if (confirmations.get(boardId) === created) confirmations.delete(boardId);
      });
    }
    return untilAborted(entry.read, signal);
  };

  // The shared reads run on their own signal: one caller giving up must not end them for the others.
  async function confirmRead(boardId: number): Promise<void> {
    const [myself, configuration, twgAccount] = await Promise.all([
      get('/rest/api/3/myself', PLAIN),
      get(`/rest/agile/1.0/board/${boardId}/configuration`, SCOPE),
      options.account(),
    ]);
    const id = isRecord(myself) && typeof myself.accountId === 'string' && ACCOUNT_ID.test(myself.accountId) ? (myself.accountId as AccountId) : undefined;
    if (!id) throw new Failure('search', 'malformed');
    if (accountTag(site, id) !== twgAccount) throw new Failure('search', 'account_mismatch');
    const filter = isRecord(configuration) && isRecord(configuration.filter) ? configuration.filter.id : undefined;
    if (typeof filter !== 'string' || !FILTER_ID.test(filter)) throw new Failure('search', 'malformed');
    await get(`/rest/api/3/filter/${filter}`, SCOPE);
  }

  async function readPage(boardId: number, jql: string, token: string | undefined, signal?: AbortSignal) {
    const params = [`jql=${encodeURIComponent(jql)}`, `fields=${FIELDS}`, `maxResults=${options.pageSize}`, ...(token ? [`nextPageToken=${encodeURIComponent(token)}`] : [])];
    return parsePage(await get(`/rest/software/1.0/board/${boardId}/issue?${params.join('&')}`, ISSUES, signal), site);
  }

  /** The page and its continuation, reported only when the confirmations succeeded beside the read. */
  async function page(boardId: number, query: IssueQuery, jql: string, token: string | undefined, signal?: AbortSignal): Promise<IssuePage> {
    const inner = new AbortController();
    const both = signal ? AbortSignal.any([signal, inner.signal]) : inner.signal;
    let decoded;
    try {
      [, decoded] = await Promise.all([confirm(boardId, both), readPage(boardId, jql, token, both)]);
    } catch (err) {
      inner.abort();
      throw err;
    }
    const result: IssuePage = { items: decoded.items };
    if (decoded.next) {
      const next = decoded.next;
      result.next = (nextSignal) => page(boardId, query, jql, next, nextSignal);
    }
    return result;
  }

  return {
    search: async (boardId, query, signal) => page(boardId, query, toBoardJql(query), undefined, signal),
    forgetConfirmations: () => confirmations.clear(),
  };
}

function failureOf(status: number, retryAfter: string | null, statuses: Statuses): Failure {
  if (status === 401) return new Failure('search', 'signed_out');
  if (status === 403) return new Failure('search', statuses.forbidden);
  if (status === 404) return new Failure('search', statuses.notFound);
  if (status === 429) {
    const seconds = retryAfter !== null && RETRY_AFTER.test(retryAfter) ? Number(retryAfter) : NaN;
    return new Failure('search', 'throttled', seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined);
  }
  return new Failure('search', 'failed');
}

/** A thrown value as a Failure, or the caller's own abort reason when the caller stopped waiting. */
function toFailure(err: unknown, signal: AbortSignal | undefined, deadline: AbortSignal): unknown {
  if (err instanceof Failure) return err;
  if (signal?.aborted) return signal.reason;
  if (deadline.aborted) return new Failure('search', 'timeout');
  const code = (err as { cause?: { code?: unknown } }).cause?.code;
  return new Failure('search', typeof code === 'string' && NETWORK_CODES.has(code) ? 'offline' : 'failed');
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Failure('search', 'malformed');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Stop waiting when the signal aborts. The promise itself keeps running for other callers. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

interface DecodedRestPage {
  items: Ticket[];
  next?: string;
}

/** A whole page or nothing: one bad issue or a broken continuation rejects it. */
function parsePage(raw: unknown, site: Site): DecodedRestPage {
  const malformed = () => new Failure('search', 'malformed');
  if (!isRecord(raw) || !Array.isArray(raw.issues)) throw malformed();
  const items = raw.issues.map((issue) => parseIssue(issue, site));
  if (items.some((item) => item === undefined)) throw malformed();
  const token = raw.nextPageToken;
  if (raw.isLast !== undefined && typeof raw.isLast !== 'boolean') throw malformed();
  if (token === undefined) {
    // "More to come" without a way to ask for it is a broken page, not the last one.
    if (raw.isLast === false) throw malformed();
    return { items: items as Ticket[] };
  }
  if (typeof token !== 'string' || !PAGE_TOKEN.test(token) || raw.isLast === true) throw malformed();
  return { items: items as Ticket[], next: token };
}

function parseIssue(v: unknown, site: Site): Ticket | undefined {
  if (!isRecord(v) || !isRecord(v.fields)) return undefined;
  const { fields } = v;
  const id = parseIssueId(v.id);
  const key = parseIssueKey(v.key);
  const status = isRecord(fields.status) ? fields.status : undefined;
  const category = status && isRecord(status.statusCategory) ? status.statusCategory.key : undefined;
  const created = instant(fields.created);
  const updated = instant(fields.updated);
  if (!id || !key || typeof fields.summary !== 'string' || typeof status?.name !== 'string' || typeof category !== 'string') return undefined;
  if (!(fields.resolution === null || isRecord(fields.resolution)) || !created || !updated) return undefined;
  return { site, id, key, summary: fields.summary, status: status.name, created, updated };
}

function instant(v: unknown): string | undefined {
  if (typeof v !== 'string' || !JIRA_INSTANT.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
