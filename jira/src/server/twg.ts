// The Jira reader over the installed twg CLI. It spawns the executable directly (no shell) with fixed
// arguments, an explicit site, a deadline and a cap on stdout. stderr is discarded unread. Output is
// parsed only after a clean exit, and every value is checked before it becomes a domain type. A failure
// keeps only its class: twg's own messages can hold profile data, so they are never kept or logged.
//
// The reader takes an IssueQuery, never query text (jql.ts composes it), and confirms a project scope with
// a separate positive read, because Jira answers a query on an inaccessible project with an empty page.

import { spawn } from 'node:child_process';
import {
  browseUrl,
  Failure,
  parseCursor,
  parseIssueId,
  parseIssueKey,
  parseProjectKey,
  type AccountId,
  type AccountTag,
  type Board,
  type Cursor,
  type Identity,
  type IssuePage,
  type IssueQuery,
  type JiraReader,
  type Jql,
  type Operation,
  type Project,
  type Scope,
  type Site,
  type Ticket,
} from '../domain';
import { ACCOUNT_ID, accountTag } from './account';
import { createBoardRest } from './boardRest';
import { boardReason, type Config, type TwgCommand } from './config';
import { createGate, MAX_RETRY_AFTER_SECONDS } from './gate';
import { isRecord, parseJson } from './json';
import { toJql } from './jql';


/** The fields a ticket row needs. Category and resolution are type-checked, then dropped. */
export const TICKET_FIELDS = ['summary', 'status', 'resolution', 'created', 'updated'] as const;

export interface Limits {
  timeoutMs: number;
  maxStdoutBytes: number;
}

export interface ReaderOptions extends Partial<Limits> {
  /** Tickets per page. Defaults to the config's, else 50. */
  pageSize?: number;
  /** The clock for the throttle gate and the project cache, in milliseconds. */
  now?: () => number;
  /** Where the board search connects instead of `https://<site>`. Only tests give it, to reach a peer on this machine. */
  restOrigin?: string;
  /** The deadline of one board REST read, in milliseconds. */
  restTimeoutMs?: number;
}

const DEFAULT_LIMITS: Limits = { timeoutMs: 20_000, maxStdoutBytes: 4 * 1024 * 1024 };
const DEFAULT_PAGE_SIZE = 50;
/** The most boards one `jira board query` page returns, as the installed twg answered (checked at 50). */
const BOARD_PAGE_SIZE = 50;
/** A guard against a paging loop: 40 pages of 50 are 2000 boards. */
const MAX_BOARD_PAGES = 40;
/** After SIGTERM, how long twg may take to exit before SIGKILL. */
const KILL_GRACE_MS = 1000;
const PROJECTS_TTL_MS = 60_000;
const PROJECT_PAGE_SIZE = 50;
/** A guard against a paging loop: 40 pages of 50 are 2000 projects. */
const MAX_PROJECT_PAGES = 40;

const common = (site: Site) => [`--site=${site}`, '--output=json', '--output-summary=none'];

const identityArgs = (site: Site): string[] => ['user', 'get', ...common(site)];

const boardsArgs = (site: Site, startAt: number): string[] => [
  'jira',
  'board',
  'query',
  ...common(site),
  `--max-results=${BOARD_PAGE_SIZE}`,
  `--start-at=${startAt}`,
];

const projectsArgs = (site: Site, startAt: number): string[] => [
  'jira',
  'space',
  'query',
  ...common(site),
  `--limit=${PROJECT_PAGE_SIZE}`,
  `--start-at=${startAt}`,
  '--action=browse',
  '--sort-by=key',
];

export interface Query {
  jql: Jql;
  fields: readonly string[];
  limit: number;
  after?: Cursor;
}

/** Every value goes in `--name=value` form, so a value can never be read as another option. */
function searchArgs(site: Site, query: Query): string[] {
  return [
    'jira',
    'workitem',
    'query',
    ...common(site),
    `--jql=${query.jql}`,
    `--fields=${query.fields.join(',')}`,
    `--limit=${query.limit}`,
    ...(query.after ? [`--after=${query.after}`] : []),
  ];
}

export type ReaderConfig = Pick<Config, 'site' | 'twg'> & Partial<Pick<Config, 'pageSize' | 'credentials' | 'verifiedBoards'>>;

export function createTwgReader(config: ReaderConfig, options: ReaderOptions = {}): JiraReader {
  const limits: Limits = {
    timeoutMs: options.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
    maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_LIMITS.maxStdoutBytes,
  };
  const pageSize = options.pageSize ?? config.pageSize ?? DEFAULT_PAGE_SIZE;
  const now = options.now ?? Date.now;

  // Throttle gate. After a throttled answer no child is spawned and no REST read is made until the delay
  // has passed. Owner: this reader.
  const gate = createGate(now);
  const run = async (operation: Operation, args: readonly string[], signal?: AbortSignal): Promise<unknown> => {
    gate.check(operation);
    try {
      return await runTwg(config.twg, operation, args, limits, signal);
    } catch (err) {
      gate.note(err);
      throw err;
    }
  };

  // The board search. It exists only with REST credentials; a board without them is refused before any read.
  const credentials = config.credentials ?? null;
  const verifiedBoards = config.verifiedBoards ?? new Set<number>();
  const rest = credentials
    ? createBoardRest({
        site: config.site,
        credentials,
        // The account twg reports now: a fresh read, so a login change shows within one confirmation.
        account: async (signal) => {
          const { tag } = parseIdentity(await run('identity', identityArgs(config.site), signal), config.site);
          noteAccount(tag);
          return tag;
        },
        gate,
        pageSize,
        now,
        origin: options.restOrigin,
        timeoutMs: options.restTimeoutMs,
      })
    : undefined;

  // The visible-project list, shared by concurrent callers and kept for a minute. One shared read serves
  // everyone, so a caller that gives up stops waiting without ending it for the others.
  let cached: { read: Promise<Project[]>; at: number } | undefined;
  const projects = (signal?: AbortSignal): Promise<Project[]> => {
    if (!cached || now() - cached.at >= PROJECTS_TTL_MS) {
      const entry = { read: readAllProjects(config.site, (args) => run('projects', args)), at: now() };
      cached = entry;
      // A failed read is not kept: the next caller reads again.
      entry.read.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    return untilAborted(cached.read, signal);
  };

  // The account the list was read for. A different login drops the list, including a read still in flight,
  // so a project the new account cannot see is never confirmed from the old account's answer. A list read
  // before any login was known belongs to no account, so the first identity() drops it too. Owner: this reader.
  let lastTag: AccountTag | undefined;
  const noteAccount = (tag: AccountTag) => {
    if (lastTag !== tag) cached = undefined;
    // A board confirmation compares the REST login with a fresh twg login, so only a change from a known
    // login makes it stale: the first identity() must not drop the confirmation that asked for it.
    if (lastTag !== undefined && lastTag !== tag) rest?.forgetConfirmations();
    lastTag = tag;
  };

  const confirmScope = async (scope: Scope, signal?: AbortSignal): Promise<void> => {
    if (scope.kind !== 'projects') return;
    const visible = new Set((await projects(signal)).map((p) => p.key));
    if (scope.keys.some((key) => !visible.has(key))) throw new Failure('search', 'scope_unavailable');
  };

  const readPage = async (jql: Jql, after: Cursor | undefined, signal?: AbortSignal) => {
    const raw = await run('search', searchArgs(config.site, { jql, fields: TICKET_FIELDS, limit: pageSize, after }), signal);
    return parseIssuePage(raw, config.site);
  };

  /** The page and its continuation, reported only when the scope confirmation succeeded beside the read. */
  const page = async (query: IssueQuery, jql: Jql, after: Cursor | undefined, signal?: AbortSignal): Promise<IssuePage> => {
    const inner = new AbortController();
    const both = signal ? AbortSignal.any([signal, inner.signal]) : inner.signal;
    let decoded;
    try {
      [, decoded] = await Promise.all([confirmScope(query.scope, both), readPage(jql, after, both)]);
    } catch (err) {
      inner.abort();
      throw err;
    }
    const result: IssuePage = { items: decoded.items };
    if (decoded.next) {
      const cursor = decoded.next;
      result.next = (nextSignal) => page(query, jql, cursor, nextSignal);
    }
    return result;
  };

  return {
    async identity(signal) {
      const identity = parseIdentity(await run('identity', identityArgs(config.site), signal), config.site);
      noteAccount(identity.tag);
      return identity;
    },
    projects,
    boards: async (signal) => {
      const list = await readAllBoards(config.site, (args) => run('boards', args, signal));
      return list.map((b) => {
        const reason = boardReason({ credentials, verifiedBoards }, b.id);
        return reason ? { ...b, available: false, reason } : { ...b, available: true };
      });
    },
    search: async (query, signal) => {
      if (query.scope.kind === 'board') {
        // Whether a board is readable is the owner's setting alone (design D5): decided before any read, child or request.
        if (!rest || boardReason({ credentials, verifiedBoards }, query.scope.boardId)) throw new Failure('search', 'board_unavailable');
        return rest.search(query.scope.boardId, query, signal);
      }
      return page(query, toJql(query), undefined, signal);
    },
  };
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

/** One search page, decoded, together with the JSON it came from for a caller that checks extra fields. */
export async function queryPage(
  config: Pick<Config, 'site' | 'twg'>,
  query: Query,
  limits: Limits = DEFAULT_LIMITS,
  signal?: AbortSignal,
): Promise<{ raw: unknown; page: DecodedPage }> {
  const raw = await runTwg(config.twg, 'search', searchArgs(config.site, query), limits, signal);
  return { raw, page: parseIssuePage(raw, config.site) };
}

/** One twg read for a check: the parsed answer of a clean exit, or a Failure. No gate, no cache. */
export function readTwg(config: Pick<Config, 'twg'>, operation: Operation, args: readonly string[], limits: Limits = DEFAULT_LIMITS, signal?: AbortSignal): Promise<unknown> {
  return runTwg(config.twg, operation, args, limits, signal);
}

/**
 * Run twg once. Resolves with the parsed stdout of a clean exit. Rejects with the signal's reason when
 * aborted, or with a Failure. Once settled, later output is ignored; an early stop also ends the child.
 */
function runTwg(
  twg: TwgCommand,
  operation: Operation,
  args: readonly string[],
  limits: Limits,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (!twg.path) return reject(new Failure(operation, 'cli_missing'));
    const child = spawn(twg.path, args, { env: twg.env, stdio: ['ignore', 'pipe', 'ignore'], shell: false });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      kill.unref();
      child.once('exit', () => clearTimeout(kill));
    };
    const settle = (outcome: () => void, stopChild = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (stopChild) {
        chunks.length = 0;
        stop();
      }
      outcome();
    };
    const onAbort = () => settle(() => reject(signal!.reason), true);
    const deadline = setTimeout(() => settle(() => reject(new Failure(operation, 'timeout')), true), limits.timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limits.maxStdoutBytes) return settle(() => reject(new Failure(operation, 'malformed')), true);
      chunks.push(chunk);
    });
    child.on('error', (err: NodeJS.ErrnoException) =>
      settle(() => reject(new Failure(operation, err.code === 'ENOENT' || err.code === 'EACCES' ? 'cli_missing' : 'failed'))),
    );
    child.on('close', (exitCode) =>
      settle(() => {
        const json = parseJson(Buffer.concat(chunks).toString('utf8'));
        if (exitCode === 0 && json === undefined) reject(new Failure(operation, 'malformed'));
        else if (exitCode === 0 && !(isRecord(json) && json.ok === false)) resolve(json);
        else reject(classify(operation, json));
      }),
    );
  });
}

const NETWORK = /unable to connect|connection failed|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;

/** Map twg's error envelope to a class. The message is read for a network hint and a delay, never kept. */
function classify(operation: Operation, json: unknown): Failure {
  const error = isRecord(json) && isRecord(json.error) ? json.error : {};
  const code = typeof error.code === 'string' ? error.code : '';
  const status = typeof error.statusCode === 'number' ? error.statusCode : undefined;
  const message = typeof error.message === 'string' ? error.message : '';
  if (status === 401 || code === 'AUTH_REQUIRED' || code === 'REAUTH_REQUIRED') return new Failure(operation, 'signed_out');
  if (status === 403 || code === 'TWG_INSUFFICIENT_SCOPES') return new Failure(operation, 'forbidden');
  if (status === 429 || code === 'TWG_RATE_LIMITED') return new Failure(operation, 'throttled', retryAfter(message));
  if (code === 'TWG_REQUEST_TIMEOUT') return new Failure(operation, 'timeout');
  if (code === 'TWG_NETWORK_ERROR' || (status === undefined && NETWORK.test(message))) return new Failure(operation, 'offline');
  return new Failure(operation, 'failed');
}

/** twg appends "(…, retry-after=N)" to a 429 message when Jira sent the header in seconds. */
function retryAfter(message: string): number | undefined {
  const match = /\bretry-after=(\d{1,5})\b/.exec(message);
  const seconds = match ? Number(match[1]) : NaN;
  return seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

function parseIdentity(raw: unknown, site: Site): Identity {
  const malformed = () => new Failure('identity', 'malformed');
  if (!isRecord(raw) || raw.apiVersion !== 'v2' || raw.command !== 'user.get' || !isRecord(raw.data)) throw malformed();
  const id = raw.data.accountId;
  if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) throw malformed();
  return { site, accountId: id as AccountId, tag: accountTag(site, id as AccountId) };
}

/** A whole page or nothing: one bad issue, a foreign site or a broken continuation rejects it. */
/** A decoded page with the provider's cursor still attached. */
export interface DecodedPage {
  items: Ticket[];
  next?: Cursor;
}

function parseIssuePage(raw: unknown, site: Site): DecodedPage {
  const malformed = () => new Failure('search', 'malformed');
  if (!isRecord(raw) || raw.apiVersion !== 'v2' || raw.command !== 'jira.workitem.query') throw malformed();
  if (!isRecord(raw.request) || raw.request.site !== site) throw malformed();
  if (!isRecord(raw.data) || !Array.isArray(raw.data.issues)) throw malformed();
  const items = raw.data.issues.map((issue) => parseTicket(issue, site));
  if (items.some((item) => item === undefined)) throw malformed();
  const page: DecodedPage = { items: items as Ticket[] };
  if (raw.pageInfo === undefined) return page;
  if (!isRecord(raw.pageInfo) || typeof raw.pageInfo.hasNextPage !== 'boolean') throw malformed();
  if (!raw.pageInfo.hasNextPage) return page;
  const next = parseCursor(raw.pageInfo.nextCursor);
  if (!next) throw malformed();
  return { ...page, next };
}

/** Read every page of the visible projects. A page that does not advance is malformed, never a loop. */
async function readAllProjects(site: Site, read: (args: readonly string[]) => Promise<unknown>): Promise<Project[]> {
  const malformed = () => new Failure('projects', 'malformed');
  const all: Project[] = [];
  const seen = new Set<string>();
  for (let startAt = 0, pages = 0; ; pages++) {
    if (pages >= MAX_PROJECT_PAGES) throw malformed();
    const raw = await read(projectsArgs(site, startAt));
    if (!isRecord(raw) || raw.apiVersion !== 'v2' || raw.command !== 'jira.space.query') throw malformed();
    if (!isRecord(raw.request) || raw.request.site !== site) throw malformed();
    const data = raw.data;
    if (!isRecord(data) || !Array.isArray(data.projects) || typeof data.isLast !== 'boolean' || data.startAt !== startAt) throw malformed();
    for (const entry of data.projects) {
      const key = isRecord(entry) ? parseProjectKey(entry.key) : undefined;
      if (!key || !isRecord(entry) || typeof entry.name !== 'string' || seen.has(key)) throw malformed();
      seen.add(key);
      all.push({ key, name: entry.name });
    }
    if (data.isLast) return all;
    if (data.projects.length === 0) throw malformed();
    startAt += data.projects.length;
  }
}

/** Every board, page after page. A page that does not advance is malformed, never a loop. */
async function readAllBoards(site: Site, read: (args: readonly string[]) => Promise<unknown>): Promise<BoardInfo[]> {
  const malformed = () => new Failure('boards', 'malformed');
  const all: BoardInfo[] = [];
  const seen = new Set<number>();
  for (let startAt = 0, pages = 0; ; pages++) {
    if (pages >= MAX_BOARD_PAGES) throw malformed();
    const raw = await read(boardsArgs(site, startAt));
    if (!isRecord(raw) || raw.apiVersion !== 'v2' || raw.command !== 'jira.board.query') throw malformed();
    if (!isRecord(raw.request) || raw.request.site !== site) throw malformed();
    const data = raw.data;
    if (!isRecord(data) || !Array.isArray(data.boards) || typeof data.isLast !== 'boolean' || data.startAt !== startAt) throw malformed();
    for (const entry of data.boards) {
      const board = parseBoard(entry);
      if (!board || seen.has(board.id)) throw malformed();
      seen.add(board.id);
      all.push(board);
    }
    if (data.isLast) return all;
    if (data.boards.length === 0) throw malformed();
    startAt += data.boards.length;
  }
}

const BOARD_TYPE = /^[a-z]{1,20}$/;
/** A board as `jira board query` lists it, before the dashboard decides whether it can be read. */
type BoardInfo = Omit<Board, 'available' | 'reason'>;

function parseBoard(v: unknown): BoardInfo | undefined {
  if (!isRecord(v)) return undefined;
  const { id, name, type } = v;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return undefined;
  // eslint-disable-next-line no-control-regex
  if (typeof name !== 'string' || name.length < 1 || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
  if (typeof type !== 'string' || !BOARD_TYPE.test(type)) return undefined;
  const location = isRecord(v.location) ? v.location : undefined;
  const projectKey = location ? parseProjectKey(location.projectKey) : undefined;
  return { id, name, type, ...(projectKey ? { projectKey } : {}) };
}

function parseTicket(v: unknown, site: Site): Ticket | undefined {
  if (!isRecord(v)) return undefined;
  const id = parseIssueId(v.id);
  const key = parseIssueKey(v.key);
  const status = isRecord(v.status) ? v.status : undefined;
  const category = status && isRecord(status.statusCategory) ? status.statusCategory.key : undefined;
  const created = instant(v.created);
  const updated = instant(v.updated);
  if (!id || !key || typeof v.summary !== 'string' || typeof status?.name !== 'string' || typeof category !== 'string') return undefined;
  if (!(v.resolution === null || isRecord(v.resolution)) || !created || !updated) return undefined;
  if (v.url !== browseUrl(site, key)) return undefined;
  return { site, id, key, summary: v.summary, status: status.name, created, updated };
}

const JIRA_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/;

function instant(v: unknown): string | undefined {
  if (typeof v !== 'string' || !JIRA_INSTANT.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
