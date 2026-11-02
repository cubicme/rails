// Usage of the ChatGPT login Codex uses, from the free ChatGPT usage endpoint, with the token and
// account id in ~/.codex/auth.json. The body also carries the user's email and account id: only
// the windows and the model availability are kept, and no error ever quotes the body, the auth
// file or a credential.

import { readFile } from 'node:fs/promises';
import { BlockList, isIPv4, isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { UsageWindow, WindowSeverity } from '../../../shared/broker';
import type { UsageSource } from '../../application/ports';

export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
/** The most of a usage body the broker reads. */
const MAX_BODY_BYTES = 1 << 20;
/** A window shorter than a day is the session (5 h); longer is the week. */
const SESSION_WINDOW_SECONDS = 24 * 60 * 60;
const WARNING_PERCENT = 80;
const REDIRECTED = 'codex: the usage endpoint redirected; refusing to follow';

type Usage = Awaited<ReturnType<UsageSource['fetch']>>;

/** The login in `authFile` (absent: ~/.codex/auth.json). `env` is read for CODEX_USAGE_URL. */
export function createCodexUsage(
  options: { authFile?: string; fetch?: typeof fetch; now?: () => Date; env?: NodeJS.ProcessEnv } = {},
): UsageSource {
  const authFile = options.authFile ?? path.join(os.homedir(), '.codex', 'auth.json');
  const request = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;

  return {
    async fetch(signal) {
      const { token, accountId } = await readCredential(authFile, signal);
      const secrets = [token, accountId];

      let response: Response;
      try {
        // A redirect would carry the token and account id to wherever it points: never follow one.
        response = await request(usageUrl(env.CODEX_USAGE_URL), {
          headers: { Authorization: `Bearer ${token}`, 'ChatGPT-Account-Id': accountId },
          redirect: 'error',
          signal,
        });
      } catch (err) {
        if (isRedirectRefusal(err)) throw new Error(REDIRECTED);
        throw new Error(`codex: request failed: ${redact(reason(err), secrets)}`);
      }
      if (isRedirect(response)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(REDIRECTED);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`codex: unexpected status ${response.status}`);
      }
      const text = await readCapped(response);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        // The parser's message quotes the body, which holds the email; say only what went wrong.
        throw new Error('codex: the usage body is not JSON');
      }
      return parseUsage(body, now());
    },
  };
}

/**
 * The endpoint: CODEX_USAGE_URL only when it is an http(s) URL on a loopback host (localhost,
 * 127.0.0.0/8, ::1), so a stray override can never send the token off the machine. Anything else is
 * ignored and the real endpoint is used.
 */
function usageUrl(override: string | undefined): string {
  if (!override) return CODEX_USAGE_URL;
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    return CODEX_USAGE_URL;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return CODEX_USAGE_URL;
  return isLoopbackHost(url.hostname) ? override : CODEX_USAGE_URL;
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (host.toLowerCase() === 'localhost') return true;
  if (isIPv4(host)) return LOOPBACK.check(host, 'ipv4');
  // BlockList matches an IPv4-mapped IPv6 address (::ffff:127.0.0.1) against the IPv4 subnet.
  if (isIPv6(host)) return LOOPBACK.check(host, 'ipv6');
  return false;
}

/** `{ "tokens": { "access_token", "account_id" } }` from the auth file. No error quotes the file. */
async function readCredential(authFile: string, signal: AbortSignal): Promise<{ token: string; accountId: string }> {
  let raw: string;
  try {
    raw = await readFile(authFile, { encoding: 'utf8', signal });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(`codex: cannot read ${authFile}${code ? ` (${code})` : ''}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`codex: ${authFile} is not JSON`);
  }
  const tokens = isRecord(parsed) ? parsed.tokens : undefined;
  const token = isRecord(tokens) ? tokens.access_token : undefined;
  const accountId = isRecord(tokens) ? tokens.account_id : undefined;
  if (typeof token !== 'string' || token === '') throw new Error(`codex: no access token in ${authFile}`);
  if (typeof accountId !== 'string' || accountId === '') throw new Error(`codex: no account id in ${authFile}`);
  return { token, accountId };
}

/** The body as text, refusing one larger than MAX_BODY_BYTES (1 MiB). */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read().catch((err: unknown) => {
      throw new Error(`codex: read the usage body: ${reason(err)}`);
    });
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      throw new Error('codex: the usage body is larger than 1 MiB');
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The windows of `rate_limit` (primary, then secondary) and the models `model_usage` marks
 * unavailable. A window without a used_percent is skipped. limit_reached or
 * allowed: false exhausts the first usable window, which is the one the provider enforces; with no
 * usable window it becomes a Limit window of its own, so an explicit refusal always reaches the
 * availability.
 */
function parseUsage(body: unknown, now: Date): Usage {
  const rateLimit = isRecord(body) ? body.rate_limit : undefined;
  if (!isRecord(rateLimit)) throw new Error('codex: the usage body has no rate_limit');
  const blocked = rateLimit.limit_reached === true || rateLimit.allowed === false;

  const windows: UsageWindow[] = [];
  for (const slot of [rateLimit.primary_window, rateLimit.secondary_window]) {
    const window = toWindow(slot, windows.length === 0 && blocked, now);
    if (window) windows.push(window);
  }
  if (blocked && windows.length === 0) windows.push(limitWindow(rateLimit.primary_window, now));

  const modelUsage = isRecord(body) && isRecord(body.model_usage) ? body.model_usage : {};
  const unavailableModels = Object.entries(modelUsage)
    .filter(([, usage]) => isRecord(usage) && usage.available === false)
    .map(([model]) => model);

  if (windows.length === 0 && Object.keys(modelUsage).length === 0) {
    throw new Error('codex: the usage body has no usable window and no model_usage');
  }
  return { windows, unavailableModels };
}

/** The provider refuses requests but gave no usable window: one full Limit window, reset time from the primary slot when it has one. */
function limitWindow(primary: unknown, now: Date): UsageWindow {
  const window: UsageWindow = { kind: 'rate_limit', label: 'Limit', percent: 100, severity: 'critical', exhausted: true };
  const resetsAt = isRecord(primary) ? resetTime(primary, now) : undefined;
  if (resetsAt) window.resetsAt = resetsAt;
  return window;
}

/**
 * The span decides only the kind: under a day the Session, else the Week. A window without a span is
 * still a limit the provider enforces, so it stays, as Limit.
 */
function kindOf(span: unknown): Pick<UsageWindow, 'kind' | 'label'> {
  if (!isFiniteNumber(span)) return { kind: 'limit', label: 'Limit' };
  return span < SESSION_WINDOW_SECONDS ? { kind: 'session', label: 'Session' } : { kind: 'weekly', label: 'Week' };
}

function toWindow(slot: unknown, blocked: boolean, now: Date): UsageWindow | undefined {
  if (!isRecord(slot)) return undefined;
  const { used_percent: percent, limit_window_seconds: span } = slot;
  if (!isFiniteNumber(percent)) return undefined;
  const exhausted = percent >= 100 || blocked;
  const severity: WindowSeverity = exhausted ? 'critical' : percent >= WARNING_PERCENT ? 'warning' : 'normal';
  const window: UsageWindow = { ...kindOf(span), percent, severity, exhausted };
  const resetsAt = resetTime(slot, now);
  if (resetsAt) window.resetsAt = resetsAt;
  return window;
}

/** `reset_at` (epoch seconds), else now + `reset_after_seconds`, as ISO; undefined when neither is usable. */
function resetTime(slot: Record<string, unknown>, now: Date): string | undefined {
  const { reset_at: resetAt, reset_after_seconds: resetAfter } = slot;
  const ms = isFiniteNumber(resetAt)
    ? resetAt * 1000
    : isFiniteNumber(resetAfter)
      ? now.getTime() + resetAfter * 1000
      : undefined;
  if (ms === undefined) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A 3xx answer: a fetch that hands one back instead of refusing it. */
function isRedirect(response: Response): boolean {
  return response.redirected || (response.status >= 300 && response.status < 400);
}

/** The error fetch throws for `redirect: 'error'`: "fetch failed", caused by "unexpected redirect". */
function isRedirectRefusal(err: unknown): boolean {
  const cause = (err as { cause?: { message?: unknown } } | undefined)?.cause;
  return cause?.message === 'unexpected redirect';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redact(text: string, secrets: string[]): string {
  return secrets.reduce((out, secret) => out.replaceAll(secret, '<redacted>'), text);
}

/** One line from an error: its message, and the cause's when it has one (fetch hides the reason there). */
function reason(err: unknown): string {
  const { message, cause } = (err ?? {}) as { message?: unknown; cause?: { message?: unknown } };
  const text = typeof message === 'string' && message !== '' ? message : String(err);
  const why = typeof cause?.message === 'string' && cause.message !== '' ? ` (${cause.message})` : '';
  return `${text}${why}`.split('\n')[0].trim();
}
