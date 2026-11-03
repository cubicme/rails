// Usage of one Claude login from the OAuth usage endpoint. The endpoint is free (no billed message)
// and lists every limit of the login: the session, the week, and the week of one model (Fable).
// The OAuth token comes from the macOS keychain, under the service of the login's config dir. It is
// used for this one request and dropped: never returned, logged, stored or put in an error.

import type { UsageWindow, WindowSeverity } from '../../../shared/broker';
import type { UsageSource } from '../../application/ports';
import { keychainServiceFor, type Keychain } from './keychain';

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const REDIRECTED = 'claude: the usage endpoint redirected; refusing to follow';

const SEVERITIES: WindowSeverity[] = ['normal', 'warning', 'critical'];

type Usage = Awaited<ReturnType<UsageSource['fetch']>>;

/** The login kept under `configDir` (absent: the default login in ~/.claude). */
export function createClaudeOauthUsage(options: {
  configDir?: string;
  keychain: Keychain;
  fetch?: typeof fetch;
  now?: () => Date;
}): UsageSource {
  const service = keychainServiceFor(options.configDir);
  const request = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date());

  return {
    async fetch(signal) {
      let credential: string;
      try {
        credential = await options.keychain.read(service, signal);
      } catch (err) {
        // The keychain's error is its own one line (stderr or exit code); the credential is never in it.
        throw new Error(`claude: ${firstLine(err)}`);
      }
      const token = accessToken(credential, now());

      let response: Response;
      try {
        // A redirect would carry the token to wherever it points: never follow one.
        response = await request(CLAUDE_USAGE_URL, {
          headers: { Authorization: `Bearer ${token}`, 'Anthropic-Beta': OAUTH_BETA },
          redirect: 'error',
          signal,
        });
      } catch (err) {
        if (isRedirectRefusal(err)) throw new Error(REDIRECTED);
        // Only the error code: a message could carry the request, and with it the token.
        throw new Error(`claude: the usage request failed${codeOf(err)}`);
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(REDIRECTED);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`claude: unexpected status ${response.status}`);
      }
      let text: string;
      try {
        text = await response.text();
      } catch {
        // A body read error may quote the body or the request: a fixed sentence only.
        throw new Error('claude: could not read the usage body');
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        // The parser's message quotes the body; say only what went wrong.
        throw new Error('claude: the usage body is not JSON');
      }
      return parseUsage(body);
    },
  };
}

/**
 * The access token in the keychain item `{ "claudeAiOauth": { "accessToken", "expiresAt" (epoch ms) } }`.
 * A missing token, a missing expiry or an expired token (against `now`) is an error that names the
 * problem. No error quotes the item: a parse error message would.
 */
function accessToken(credential: string, now: Date): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(credential);
  } catch {
    throw new Error('claude: the keychain credential is not JSON');
  }
  const oauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
  if (!isRecord(oauth)) throw new Error('claude: the keychain credential has no claudeAiOauth login');
  const { accessToken: token, expiresAt } = oauth;
  if (typeof token !== 'string' || token === '') throw new Error('claude: no access token in the keychain credential');
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error('claude: the keychain credential has no expiry');
  }
  if (now.getTime() >= expiresAt) {
    throw new Error(`claude: the OAuth token expired at ${new Date(expiresAt).toISOString()}; open claude to log in again`);
  }
  return token;
}

/** The body's `limits` list as windows. Other keys are ignored; a limit without a kind or a percent is skipped. */
function parseUsage(body: unknown): Usage {
  if (!isRecord(body) || !Array.isArray(body.limits)) throw new Error('claude: the usage body has no limits list');
  const windows: UsageWindow[] = [];
  for (const limit of body.limits) {
    const window = toWindow(limit);
    if (window) windows.push(window);
  }
  return { windows, unavailableModels: [] };
}

function toWindow(limit: unknown): UsageWindow | undefined {
  if (!isRecord(limit)) return undefined;
  const { kind, percent, severity, resets_at: resetsAt } = limit;
  if (typeof kind !== 'string' || kind === '' || typeof percent !== 'number' || !Number.isFinite(percent)) return undefined;
  const scopeModel = scopeModelOf(limit.scope);
  const window: UsageWindow = {
    kind,
    label: labelOf(kind, scopeModel),
    percent,
    severity: SEVERITIES.includes(severity as WindowSeverity) ? (severity as WindowSeverity) : 'normal',
    // Only a full limit is exhausted. `is_active` is not read: it marks the leading window, at any percent.
    exhausted: percent >= 100,
  };
  if (typeof resetsAt === 'string' && resetsAt !== '') window.resetsAt = resetsAt;
  if (scopeModel) window.scopeModel = scopeModel;
  return window;
}

/** Session, Week, or the model's own name for a week scoped to it (Fable); any other kind is its own label. */
function labelOf(kind: string, scopeModel: string | undefined): string {
  if (kind === 'session') return 'Session';
  if (kind === 'weekly_all') return 'Week';
  if (kind === 'weekly_scoped' && scopeModel) return scopeModel;
  return kind;
}

/** `scope.model.display_name`, when the limit is scoped to one model. */
function scopeModelOf(scope: unknown): string | undefined {
  const model = isRecord(scope) ? scope.model : undefined;
  const name = isRecord(model) ? model.display_name : undefined;
  return typeof name === 'string' && name.trim() !== '' ? name : undefined;
}

/** The error fetch throws for `redirect: 'error'`: "fetch failed", caused by "unexpected redirect". */
function isRedirectRefusal(err: unknown): boolean {
  const cause = (err as { cause?: { message?: unknown } } | undefined)?.cause;
  return cause?.message === 'unexpected redirect';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The first line of an error's message. */
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n')[0].trim();
}

/** ` (ECONNREFUSED)`: the error code of a failed request, or of its cause; empty when there is none. */
function codeOf(err: unknown): string {
  for (const e of [(err as { cause?: unknown } | undefined)?.cause, err]) {
    const code = (e as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return ` (${code})`;
  }
  return '';
}
