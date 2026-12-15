// Reads from the Rails API over HTTP. A failure names the list it was reading, so a broken contexts
// list never looks like a broken workflows list. Redirects are refused and bodies are capped.

import { Failure, type RailsList } from '../domain';
import { parseJson } from './json';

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
