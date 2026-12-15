// The BrokerClient port over HTTP: rails asks the broker (shared/broker.ts) for its catalog and for
// runners, and reports how each attempt ended. Plain fetch, one timeout per request, no retries.
//
// Errors: a catalog that cannot be read throws `broker: catalog read failed: <reason>`; a runner
// request the broker refuses (400) throws a BrokerRequestError with the broker's problems; any other
// failed runner request throws `broker: request for runner <key> failed: <reason>`, an answer that is
// no assignment included (a none whose retryAt is not a time, a runner without its key or assignedAt). A report never
// throws; a failure is logged once. Nothing here logs or quotes a request body.

import { DRIVERS, HARNESS_KINDS } from '../shared/broker';
import type { Assignment, AttemptReport, Catalog, Runner, RunnerRequest } from '../shared/broker';
import type { BrokerClient } from './interfaces';

const DEFAULT_CATALOG_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
/** The broker's error text is quoted in messages and logs; keep them short. */
const MAX_ERROR_TEXT = 200;

/** The broker refused a runner request (400). The message is the broker's error text. */
export class BrokerRequestError extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[]) {
    super(message);
    this.name = 'BrokerRequestError';
    this.problems = problems;
  }
}

export interface BrokerClientOptions {
  fetch?: typeof fetch;
  /** How long a catalog is used from the time it was read. Default 60 s. */
  catalogTtlMs?: number;
  /** Every request, its answer included, is cut after this long. Default 10 s. */
  timeoutMs?: number;
  now?: () => Date;
  /** Where a failed report is logged. Default console.warn. */
  log?: (line: string) => void;
}

type Json = Record<string, unknown>;

/** The body of an answer: parsed JSON, undefined when empty, NOT_JSON when it does not parse. */
const NOT_JSON = Symbol('not JSON');

interface Answer {
  status: number;
  body: unknown;
}

/** Raised by the timer; the request is aborted with it. */
class Timeout extends Error {
  constructor(ms: number) {
    super(`no answer within ${ms} ms`);
    this.name = 'Timeout';
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBody(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return NOT_JSON;
  }
}

function errorText(body: unknown): string | undefined {
  if (!isObject(body) || typeof body.error !== 'string' || body.error.trim() === '') return undefined;
  const text = body.error.trim();
  return text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}...` : text;
}

/** `HTTP 503`, with the broker's error text when the body has one. */
function httpReason(answer: Answer): string {
  const text = errorText(answer.body);
  return text === undefined ? `HTTP ${answer.status}` : `HTTP ${answer.status}: ${text}`;
}

/** Why a request got no answer: the timeout, or the network error with its code (ECONNREFUSED). */
function failureReason(err: unknown): string {
  if (err instanceof Timeout) return err.message;
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const code = isObject(cause) && typeof cause.code === 'string' ? cause.code : undefined;
    return code !== undefined && !err.message.includes(code) ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

function problemsOf(body: Json): string[] {
  const { problems } = body;
  return Array.isArray(problems) ? problems.filter((p): p is string => typeof p === 'string') : [];
}

function isCatalog(body: unknown): body is Catalog {
  return isObject(body) && Array.isArray(body.models) && Array.isArray(body.harnesses) && Array.isArray(body.accounts);
}

function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function isAssignment(body: unknown): body is Assignment {
  if (!isObject(body)) return false;
  if (body.kind === 'runner') return 'runner' in body;
  return body.kind === 'none' && typeof body.reason === 'string' && (body.retryAt === undefined || isIsoTime(body.retryAt));
}

/** The runner fields the engine uses, with their types; anything else in the runner is passed on as given. */
function isRunner(value: unknown): value is Runner {
  if (!isObject(value)) return false;
  const strings = ['assignmentId', 'key', 'harness', 'account', 'model', 'harnessModel', 'modelArgs', 'reason'] as const;
  if (!strings.every((field) => typeof value[field] === 'string') || !isIsoTime(value.assignedAt)) return false;
  if (!(HARNESS_KINDS as unknown[]).includes(value.kind) || !(DRIVERS as unknown[]).includes(value.driver)) return false;
  const { env, command } = value;
  if (!isObject(env) || !Object.values(env).every((v) => typeof v === 'string')) return false;
  return isObject(command) && typeof command.run === 'string' && (command.resume === undefined || typeof command.resume === 'string');
}

export function createBrokerClient(url: string, options: BrokerClientOptions = {}): BrokerClient {
  const base = url.endsWith('/') ? url.slice(0, -1) : url;
  const fetchImpl = options.fetch ?? fetch;
  const catalogTtlMs = options.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.warn(line));

  /**
   * GET (no payload) or POST (a JSON payload) and read the whole answer, all under one timeout.
   * The race cuts the request even when a fetch ignores the abort. Redirects are refused: the broker
   * is on this machine and rails never follows it anywhere else.
   */
  async function send(path: string, payload?: unknown): Promise<Answer> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Timeout(timeoutMs);
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });
    const exchange = async (): Promise<Answer> => {
      const init: RequestInit = {
        method: payload === undefined ? 'GET' : 'POST',
        headers: payload === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      };
      if (payload !== undefined) init.body = JSON.stringify(payload);
      const res = await fetchImpl(`${base}${path}`, init);
      return { status: res.status, body: parseBody(await res.text()) };
    };
    try {
      return await Promise.race([exchange(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  let cached: { catalog: Catalog; readAt: number } | undefined;
  let reading: Promise<Catalog> | undefined;

  /** Only a good catalog is cached: a failure leaves the last good one as it was. */
  async function readCatalog(): Promise<Catalog> {
    const failed = (reason: string) => new Error(`broker: catalog read failed: ${reason}`);
    let answer: Answer;
    try {
      answer = await send('/catalog');
    } catch (err) {
      throw failed(failureReason(err));
    }
    if (answer.status !== 200) throw failed(httpReason(answer));
    if (answer.body === NOT_JSON) throw failed('the answer is not JSON');
    if (!isCatalog(answer.body)) throw failed('the answer is not a catalog');
    return answer.body;
  }

  return {
    async catalog({ refresh = false } = {}): Promise<Catalog> {
      if (!refresh) {
        if (cached !== undefined && now().getTime() - cached.readAt < catalogTtlMs) return structuredClone(cached.catalog);
        if (reading) return structuredClone(await reading);
      }
      // An earlier read may predate the assignment we need to validate. Only the newest read may populate the cache.
      const request = readCatalog();
      reading = request;
      try {
        const catalog = await request;
        if (reading === request) cached = { catalog, readAt: now().getTime() };
        return structuredClone(catalog);
      } finally {
        if (reading === request) reading = undefined;
      }
    },

    async requestRunner(request: RunnerRequest): Promise<Assignment> {
      const failed = (reason: string) => new Error(`broker: request for runner ${request.key} failed: ${reason}`);
      let answer: Answer;
      try {
        answer = await send('/runners', request);
      } catch (err) {
        throw failed(failureReason(err));
      }
      if (answer.status === 400 && isObject(answer.body) && typeof answer.body.error === 'string') {
        throw new BrokerRequestError(answer.body.error, problemsOf(answer.body));
      }
      if (answer.status !== 200) throw failed(httpReason(answer));
      if (answer.body === NOT_JSON) throw failed('the answer is not JSON');
      if (!isAssignment(answer.body)) throw failed('the answer is not an assignment');
      if (answer.body.kind === 'runner' && !isRunner(answer.body.runner)) throw failed('the answer is not a runner');
      return answer.body;
    },

    async report(assignmentId: string, report: AttemptReport): Promise<void> {
      let reason: string | undefined;
      try {
        const answer = await send(`/runners/${encodeURIComponent(assignmentId)}/report`, report);
        if (answer.status !== 204) reason = httpReason(answer);
      } catch (err) {
        reason = failureReason(err);
      }
      if (reason !== undefined) log(`[broker] report for ${assignmentId} failed: ${reason}`);
    },
  };
}
