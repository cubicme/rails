// Talks to the Rails API over HTTP. Reads: a failure names the list it was reading, so a broken contexts
// list never looks like a broken workflows list. The one write, `startRun`, is the only place the dashboard
// changes anything outside itself. Redirects are refused and bodies are capped.

import http from 'node:http';
import https from 'node:https';
import { Failure, RAILS_ID, type Outcome, type RailsList, type StartInput } from '../domain';
import type { Config } from './config';
import { isRecord, parseJson } from './json';

export interface ListOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
/** The workflows list carries every step: measured at about 2 MB for 21 workflows. */
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET']);

/** GET `${apiBase}/${list}` and return it if it is a JSON array. */
export async function getRailsList(apiBase: string, list: RailsList, options: ListOptions = {}): Promise<unknown[]> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let body: string;
  try {
    const res = await fetch(`${apiBase}/${list}`, { method: 'GET', redirect: 'error', headers: { accept: 'application/json' }, signal });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Failure(list, 'failed');
    }
    body = await readCapped(res, options.maxBytes ?? DEFAULT_MAX_BYTES, list);
  } catch (err) {
    if (err instanceof Failure) throw err;
    if (options.signal?.aborted) throw options.signal.reason;
    if (timeout.aborted) throw new Failure(list, 'timeout');
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    throw new Failure(list, typeof code === 'string' && NETWORK_CODES.has(code) ? 'offline' : 'failed');
  }
  const value = parseJson(body);
  if (!Array.isArray(value)) throw new Failure(list, 'malformed');
  return value;
}

async function readCapped(res: Response, maxBytes: number, list: RailsList): Promise<string> {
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
      throw new Failure(list, 'malformed');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A rejection holds at most 20 problems of 500 characters, so 64 KiB is more than it can use. */
const MAX_REJECTION_BYTES = 64 * 1024;
const DEFAULT_DEADLINE_MS = 30_000;
const MAX_TEXT = 500;
const MAX_PROBLEMS = 20;

export interface StartOptions {
  /** How long the whole start may take, from the first byte sent to the last byte read. */
  deadlineMs?: number;
}

/**
 * POST one run to Rails. Resolves to what could be observed and never rejects, retries or follows a redirect.
 * A new connection is used (`agent: false`), so no layer can resend the request. Only the run's ID and link
 * leave this function; the answer body, which holds the context text, is read, bounded and dropped.
 */
export function startRun(config: Pick<Config, 'railsApiUrl' | 'railsWebUrl'>, input: StartInput, options: StartOptions = {}): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    let finished = false;
    // True once the socket is connected: from then on the request may have reached Rails.
    let connected = false;
    // The status of a 4xx answer once it arrived: Rails raised it before storing, whatever happens to its body.
    let refusedWith: number | undefined;
    let req: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (outcome: Outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(outcome);
    };
    const lost = (message: string) => {
      if (refusedWith !== undefined) return finish({ kind: 'rejected', status: refusedWith, ...rejectionOf(undefined) });
      finish(connected ? { kind: 'unconfirmed', message } : { kind: 'offline' });
    };
    timer = setTimeout(() => lost('Rails did not answer in time'), options.deadlineMs ?? DEFAULT_DEADLINE_MS);

    try {
      const url = new URL(`${config.railsApiUrl}/runs`);
      const payload = JSON.stringify({ contextId: input.contextId, workflowId: input.workflowId, request: input.request });
      req = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), accept: 'application/json', connection: 'close' },
      });
      req.on('socket', (socket) => {
        if (!socket.connecting) connected = true;
        else socket.once('connect', () => (connected = true));
      });
      req.on('error', () => lost('The connection to Rails failed'));
      req.on('response', (res) => {
        const status = res.statusCode ?? 0;
        if (status === 201) {
          return readBody(res, DEFAULT_MAX_BYTES, (text) => {
            const runId = text === undefined ? undefined : runIdOf(text);
            if (runId === undefined) return finish({ kind: 'unconfirmed', message: 'Rails answered without a usable run ID' });
            finish({ kind: 'started', runId, runUrl: `${config.railsWebUrl}/runs/${runId}` });
          });
        }
        if (status >= 400 && status < 500) {
          refusedWith = status;
          return readBody(res, MAX_REJECTION_BYTES, (text) => finish({ kind: 'rejected', status, ...rejectionOf(text) }));
        }
        res.destroy();
        finish({ kind: 'unconfirmed', message: `Rails answered with status ${status}` });
      });
      req.end(payload);
    } catch {
      // Nothing was sent: the request could not even be built.
      finish({ kind: 'offline' });
    }
  });
}

/** The whole body as text, or undefined when it was cut short, too large or the connection failed. Calls `done` once. */
function readBody(res: http.IncomingMessage, maxBytes: number, done: (text: string | undefined) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let called = false;
  const once = (text: string | undefined) => {
    if (called) return;
    called = true;
    done(text);
  };
  res.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {
      res.destroy();
      return once(undefined);
    }
    chunks.push(chunk);
  });
  res.on('end', () => once(res.complete ? Buffer.concat(chunks).toString('utf8') : undefined));
  res.on('error', () => once(undefined));
  res.on('close', () => once(undefined));
}

function runIdOf(text: string): string | undefined {
  const run = parseJson(text);
  return isRecord(run) && typeof run.id === 'string' && RAILS_ID.test(run.id) ? run.id : undefined;
}

/** Rails' `{ error, problems }`, cut to a bounded size. A body that is not that gives a fixed message. */
function rejectionOf(text: string | undefined): { message: string; problems: string[] } {
  const body = text === undefined ? undefined : parseJson(text);
  const message = isRecord(body) && typeof body.error === 'string' && body.error !== '' ? body.error.slice(0, MAX_TEXT) : 'Rails refused the request';
  const problems = isRecord(body) && Array.isArray(body.problems) ? body.problems.filter((p): p is string => typeof p === 'string').slice(0, MAX_PROBLEMS).map((p) => p.slice(0, MAX_TEXT)) : [];
  return { message, problems };
}
