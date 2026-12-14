// Loads and validates config.json. Plain checks only; every problem is reported at once.
// Models, harnesses and accounts are not here: they belong to the broker (broker.json).

import { readFileSync } from 'node:fs';
import type { AppConfig } from './interfaces';

const DEFAULTS = { port: 3001, tickMs: 2000, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 } as const;
const DEFAULT_BROKER_URL = 'http://127.0.0.1:3002/broker';

/**
 * Settings rails no longer reads: the broker owns every model, harness, command template and
 * account (broker.json). A config.json that still has one is refused, so nobody edits a setting
 * that does nothing.
 */
const MOVED_TO_BROKER: Record<string, string> = {
  agents: 'agents moved to broker.json: models, harnesses with their command templates, and accounts live there now; remove agents from config.json',
  fallback: 'fallback moved to broker.json: the broker picks the account and falls back to a personal one by itself; remove fallback from config.json',
};

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function show(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

function intField(
  obj: Json,
  key: keyof typeof DEFAULTS,
  min: number,
  max: number,
  problems: string[],
): number {
  const value = obj[key];
  if (value === undefined) return DEFAULTS[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    const range = Number.isFinite(max) ? `between ${min} and ${max}` : `>= ${min}`;
    problems.push(`${key} must be an integer ${range} (got ${show(value)})`);
    return DEFAULTS[key];
  }
  return value;
}

/** True for localhost, 127.0.0.0/8 and ::1, as the URL parser writes them (`127.1` becomes `127.0.0.1`). */
function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * `broker` is optional and defaults to the local broker. Its url must be http or https on this machine:
 * rails sends runner requests only to a broker on the same machine. No user or password (fetch refuses
 * them), and no query or fragment, since rails appends the route to the url. A problem names only the
 * rule, never the value: a url may hold a password.
 */
function parseBroker(raw: unknown, problems: string[]): AppConfig['broker'] {
  const broker = { url: DEFAULT_BROKER_URL };
  if (raw === undefined) return broker;
  if (!isObject(raw)) {
    problems.push('broker must be an object with a url');
    return broker;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'url') problems.push(`broker.${key} is not a known setting (expected: url)`);
  }
  const { url } = raw;
  if (url === undefined) {
    problems.push(`broker.url is missing (expected an http or https URL on this machine, such as ${DEFAULT_BROKER_URL})`);
    return broker;
  }
  if (!isNonEmptyString(url)) {
    problems.push(`broker.url must be a non-empty string, such as ${DEFAULT_BROKER_URL}`);
    return broker;
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    problems.push('broker.url is not a valid URL');
    return broker;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    problems.push('broker.url must use http or https');
  } else if (!isLoopback(parsed.hostname)) {
    problems.push(
      'broker.url must point at this machine (localhost, 127.x.x.x or [::1]); rails sends runner requests only to a local broker',
    );
  } else if (parsed.username !== '' || parsed.password !== '') {
    problems.push('broker.url must not carry a user or password');
  } else if (parsed.search !== '' || parsed.hash !== '') {
    problems.push('broker.url must not have a query or a fragment');
  } else {
    // As the parser writes it, so a bare `?` or `#` is gone before rails appends a route.
    broker.url = `${parsed.origin}${parsed.pathname}`;
  }
  return broker;
}

export function loadConfig(path: string): AppConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read config file ${path}: ${(err as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Config file ${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(raw)) {
    throw new Error(`Invalid config file ${path}: top level must be a JSON object`);
  }

  const problems: string[] = [];
  for (const [key, moved] of Object.entries(MOVED_TO_BROKER)) {
    if (Object.hasOwn(raw, key)) problems.push(moved);
  }
  const config: AppConfig = {
    port: intField(raw, 'port', 1, 65535, problems),
    tickMs: intField(raw, 'tickMs', 1, Infinity, problems),
    maxStepsPerRun: intField(raw, 'maxStepsPerRun', 1, Infinity, problems),
    maxParallel: intField(raw, 'maxParallel', 1, Infinity, problems),
    quotaAskAfterMs: intField(raw, 'quotaAskAfterMs', 0, Infinity, problems),
    broker: parseBroker(raw.broker, problems),
  };
  if (raw.plannotatorInbox !== undefined) {
    if (typeof raw.plannotatorInbox !== 'boolean') problems.push('plannotatorInbox must be a boolean');
    else config.plannotatorInbox = raw.plannotatorInbox;
  }
  if (raw.tmuxSocket !== undefined) {
    // A plain name, so it is safe in the attach command the user copies into a shell.
    if (typeof raw.tmuxSocket === 'string' && /^[A-Za-z0-9_-]+$/.test(raw.tmuxSocket)) config.tmuxSocket = raw.tmuxSocket;
    else problems.push(`tmuxSocket must be a name of letters, digits, _ and - when given (got ${show(raw.tmuxSocket)})`);
  }
  if (raw.onRequest !== undefined) {
    if (isNonEmptyString(raw.onRequest)) config.onRequest = raw.onRequest;
    else problems.push(`onRequest must be a non-empty string when given (got ${show(raw.onRequest)})`);
  }

  if (problems.length > 0) {
    throw new Error(`Invalid config file ${path}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return config;
}
