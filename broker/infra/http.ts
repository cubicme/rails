// The broker's HTTP layer: the routes of shared/broker.ts on top of the BrokerService input port.
// Mounted at /broker by broker/index.ts, which installs express.json() and `brokerErrorHandler`.
//
// What it checks itself: the shape of the HTTP input (a JSON object body, `refresh`, `limit`, the
// AttemptReport, the cost range). The runner request is checked by the service, whose InvalidRequest becomes
// 400 { error, problems }. Errors are always { error, problems? }.
//
// Responses carry only the contract's fields. The service builds runners, records and the catalog
// field by field; availability comes from the usage sources, which read provider responses, so it
// is copied field by field here before it leaves the broker. A report is stored as the contract's
// fields only, so a later /assignments never returns what a client added to it. Every time the broker
// keeps or compares (a report's finishedAt, a cost range) is in `toISOString()` form, UTC with
// milliseconds, so the store can compare times as text.

import express from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response, Router } from 'express';
import type { AccountAvailability, AttemptReport, RunnerRequest, TokenUsage, UsageWindow } from '../../shared/broker';
import { InvalidRequest } from '../application/ports';
import type { BrokerService } from '../application/ports';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** An error with the HTTP status it answers with, and the problems a client can fix. */
class HttpError extends Error {
  readonly status: number;
  readonly problems?: string[];
  constructor(status: number, message: string, problems?: string[]) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (problems !== undefined) this.problems = problems;
  }
}

function statusOf(err: unknown): number {
  if (err instanceof InvalidRequest) return 400;
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
  }
  return 500;
}

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'Internal server error';
}

function problemsOf(err: unknown): string[] | undefined {
  if (typeof err !== 'object' || err === null || !('problems' in err)) return undefined;
  const problems = (err as { problems: unknown }).problems;
  if (!Array.isArray(problems) || problems.length === 0) return undefined;
  return problems.every((p) => typeof p === 'string') ? (problems as string[]) : undefined;
}

/**
 * body-parser's own messages quote a piece of the body, which may hold a secret, so its errors get
 * a fixed message instead. The status stays body-parser's (400 for broken JSON, 413 for too large).
 */
const BODY_ERRORS: Record<string, string> = {
  'entity.parse.failed': 'the request body is not valid JSON',
  'entity.too.large': 'the request body is too large',
};

function bodyErrorOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('type' in err)) return undefined;
  const type = (err as { type: unknown }).type;
  return typeof type === 'string' && Object.hasOwn(BODY_ERRORS, type) ? BODY_ERRORS[type] : undefined;
}

/**
 * Renders any error as `{ error, problems? }`. An InvalidRequest is 400 with its problems; a body
 * that is not JSON or is too large gets a fixed message; an error with a numeric 4xx/5xx `status`
 * keeps it; anything else is 500 and is logged. Also install it on the app, after the router.
 */
export const brokerErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = statusOf(err);
  const bodyError = bodyErrorOf(err);
  if (bodyError !== undefined) {
    res.status(status).json({ error: bodyError });
    return;
  }
  if (status >= 500) console.error(`[broker] ${req.method} ${req.originalUrl} failed:`, err);
  const problems = status < 500 ? problemsOf(err) : undefined;
  res.status(status).json(problems ? { error: messageOf(err), problems } : { error: messageOf(err) });
};

/** Express 4 does not catch rejected promises; forward them to the error handler. */
function wrap(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const REPORT_STATUSES: AttemptReport['status'][] = ['succeeded', 'failed', 'cancelled'];
type FailureKind = NonNullable<AttemptReport['failure']>['kind'];
const FAILURE_KINDS: FailureKind[] = ['capacity', 'usage_limit', 'auth', 'other'];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** An ISO 8601 date and time with a zone, as `Date.toISOString()` writes it. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_HINT = 'an ISO date and time, such as 2026-11-02T09:30:00.000Z';

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** An ISO time in `toISOString()` form, the one form the broker keeps; undefined when it is not one. */
function isoTimeOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ISO_TIME.test(value) || !isCalendarDay(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** The day exists in its month. Date rolls 2026-02-30 over to March 2, so the day no longer matches. */
function isCalendarDay(value: string): boolean {
  return new Date(value.slice(0, 10)).getUTCDate() === Number(value.slice(8, 10));
}

function requireObjectBody(body: unknown): Json {
  if (!isObject(body)) throw new HttpError(400, 'Request body must be a JSON object');
  return body;
}

/** `?refresh=1` reads every account again; absent or `0` serves the cache. */
function parseRefresh(value: unknown): boolean {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw new HttpError(400, 'refresh must be 1 or 0');
}

/** `?limit=<n>`: an integer from 1 to 500; absent means 50. */
function parseLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_LIMIT) {
    throw new HttpError(400, `limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return Number(value);
}

/**
 * `?since=<iso>&until=<iso>`, every problem at once. `until` defaults to now. Both come back in
 * `toISOString()` form, so a time with an offset names the same instant in the answer.
 */
function parseRange(sinceParam: unknown, untilParam: unknown): { since: string; until: string } {
  const problems: string[] = [];
  const since = isoTimeOf(sinceParam);
  const until = untilParam === undefined ? new Date().toISOString() : isoTimeOf(untilParam);
  if (sinceParam === undefined) problems.push(`since is missing (${ISO_HINT})`);
  else if (since === undefined) problems.push(`since must be ${ISO_HINT}`);
  if (until === undefined) problems.push(`until must be ${ISO_HINT}`);
  if (since !== undefined && until !== undefined) {
    // toISOString form: text order is time order.
    if (since < until) return { since, until };
    problems.push('since must be before until');
  }
  throw new HttpError(400, `Invalid cost range: ${problems.join('; ')}`, problems);
}

/**
 * The report's shape, every problem at once. Returns only the contract's fields: anything else a
 * client sends is dropped, the way the service drops unknown fields of a runner request.
 */
function parseReport(body: unknown): AttemptReport {
  const raw = requireObjectBody(body);
  const problems: string[] = [];
  const { status, exitCode, failure, tokens, finishedAt } = raw;

  if (!oneOf(REPORT_STATUSES, status)) problems.push(`status must be one of ${REPORT_STATUSES.join(', ')}`);

  if (exitCode !== undefined && !Number.isInteger(exitCode)) problems.push('exitCode must be an integer when given');

  if (failure !== undefined) {
    if (!isObject(failure)) problems.push('failure must be { kind, message } when given');
    else {
      if (!oneOf(FAILURE_KINDS, failure.kind)) problems.push(`failure.kind must be one of ${FAILURE_KINDS.join(', ')}`);
      if (typeof failure.message !== 'string') problems.push('failure.message must be a string');
    }
  }

  if (tokens !== undefined) {
    if (!isObject(tokens)) problems.push('tokens must be { input, output, cached?, cacheWrite? } when given');
    else {
      if (!isCount(tokens.input)) problems.push('tokens.input must be a number >= 0');
      if (!isCount(tokens.output)) problems.push('tokens.output must be a number >= 0');
      for (const part of ['cached', 'cacheWrite'] as const) {
        if (tokens[part] !== undefined && !isCount(tokens[part])) problems.push(`tokens.${part} must be a number >= 0 when given`);
      }
    }
  }

  const finishedAtUtc = isoTimeOf(finishedAt);
  if (finishedAtUtc === undefined) problems.push(`finishedAt must be ${ISO_HINT}`);

  if (problems.length > 0) throw new HttpError(400, `Invalid attempt report: ${problems.join('; ')}`, problems);

  return {
    status: status as AttemptReport['status'],
    ...(exitCode !== undefined ? { exitCode: exitCode as number } : {}),
    ...(isObject(failure)
      ? { failure: { kind: failure.kind as FailureKind, message: failure.message as string } }
      : {}),
    ...(isObject(tokens) ? { tokens: tokenCounts(tokens) } : {}),
    finishedAt: finishedAtUtc as string,
  };
}

/** Call after the checks in `parseReport`. */
function tokenCounts(tokens: Json): TokenUsage {
  const counts: TokenUsage = { input: tokens.input as number, output: tokens.output as number };
  if (tokens.cached !== undefined) counts.cached = tokens.cached as number;
  if (tokens.cacheWrite !== undefined) counts.cacheWrite = tokens.cacheWrite as number;
  return counts;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function windowOut(w: UsageWindow): UsageWindow {
  const out: UsageWindow = {
    kind: w.kind,
    label: w.label,
    percent: w.percent,
    severity: w.severity,
    exhausted: w.exhausted,
  };
  if (w.resetsAt !== undefined) out.resetsAt = w.resetsAt;
  if (w.scopeModel !== undefined) out.scopeModel = w.scopeModel;
  return out;
}

function availabilityOut(a: AccountAvailability): AccountAvailability {
  const out: AccountAvailability = {
    accountId: a.accountId,
    fetchedAt: a.fetchedAt,
    windows: a.windows.map(windowOut),
    unavailableModels: [...a.unavailableModels],
  };
  if (a.error !== undefined) out.error = a.error;
  return out;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createBrokerRouter(service: BrokerService): Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  router.get('/catalog', (_req, res) => {
    res.json(service.catalog());
  });

  router.get('/availability', wrap(async (req, res) => {
    const refresh = parseRefresh(req.query.refresh);
    const accounts = await service.availability(refresh ? { refresh: true } : undefined);
    res.json(accounts.map(availabilityOut));
  }));

  router.post('/runners', wrap(async (req, res) => {
    // Only "is it an object" is checked here. The service checks every field, since a request comes
    // from HTTP and nothing about it is trusted; its InvalidRequest is answered with 400 and the problems.
    const body = requireObjectBody(req.body) as unknown as RunnerRequest;
    res.json(await service.requestRunner(body));
  }));

  router.get('/runners/:assignmentId', wrap(async (req, res) => {
    const runner = await service.runner(req.params.assignmentId);
    if (!runner) throw new HttpError(404, `Runner ${req.params.assignmentId} not found`);
    res.json(runner);
  }));

  router.post('/runners/:assignmentId/report', wrap(async (req, res) => {
    const report = parseReport(req.body);
    if (!(await service.report(req.params.assignmentId, report))) {
      throw new HttpError(404, `Runner ${req.params.assignmentId} not found`);
    }
    res.status(204).end();
  }));

  router.get('/assignments', wrap(async (req, res) => {
    res.json(await service.assignments(parseLimit(req.query.limit)));
  }));

  router.get('/costs', wrap(async (req, res) => {
    res.json(await service.costs(parseRange(req.query.since, req.query.until)));
  }));

  router.use((req, res) => {
    res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}` });
  });
  router.use(brokerErrorHandler);

  return router;
}
