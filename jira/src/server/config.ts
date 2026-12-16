// Startup settings, parsed once from the environment. A bad value fails with the variable's name only,
// so a misconfigured secret never reaches a log. The result is frozen: a change needs a restart.

import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoardReason, Site } from '../domain';

/** The one Jira site this dashboard reads. */
export const SITE = 'ajdigital.atlassian.net' as Site;

/** How the server runs twg: an absolute executable (null when none was found) and the child's whole environment. */
export interface TwgCommand {
  readonly path: string | null;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The owner's Jira REST login, used only by the board search (design D5). The Basic header is made on
 * demand and no field holds the email or token as a property, so printing or serialising a config shows neither.
 */
export interface RestCredentials {
  authorization(): string;
}

export interface Config {
  readonly site: Site;
  readonly port: number;
  /** Rails API base without a trailing slash, such as http://127.0.0.1:3001/api. */
  readonly railsApiUrl: string;
  /** Rails web base without a trailing slash; run links are `${railsWebUrl}/runs/{id}`. */
  readonly railsWebUrl: string;
  readonly twg: TwgCommand;
  /** Absolute directory for the dashboard's own files (saved views). Never inside Rails' data. */
  readonly dataDir: string;
  /** Tickets per page, 1 to 100. */
  readonly pageSize: number;
  /** JIRA_EMAIL and JIRA_API_TOKEN, both or neither. Never passed to a child twg. */
  readonly credentials: RestCredentials | null;
  /** Board IDs the owner enabled after `check:board` passed (JIRA_VERIFIED_BOARDS). Empty by default. */
  readonly verifiedBoards: ReadonlySet<number>;
}

/** The credentials come first: with none, the board's verification is not the thing to fix. Undefined when the board is readable. */
export function boardReason(config: Pick<Config, 'credentials' | 'verifiedBoards'>, boardId: number): BoardReason | undefined {
  if (!config.credentials) return 'no_credentials';
  return config.verifiedBoards.has(boardId) ? undefined : 'not_verified';
}

export class ConfigError extends Error {
  constructor(readonly variable: string) {
    super(`${variable} is invalid`);
    this.name = 'ConfigError';
  }
}

const DEFAULTS = {
  JIRA_PORT: '3101',
  RAILS_API_URL: 'http://127.0.0.1:3001/api',
  RAILS_WEB_URL: 'http://localhost:5173',
  JIRA_PAGE_SIZE: '50',
};

/** `jira/data`, beside the package's sources. It is ignored by git. */
const DEFAULT_DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CHILD_PATH = '/usr/bin:/bin';

export function parseConfig(env: Record<string, string | undefined>): Config {
  return Object.freeze({
    site: SITE,
    port: parsePort(env.JIRA_PORT ?? DEFAULTS.JIRA_PORT),
    railsApiUrl: parseLoopbackBase('RAILS_API_URL', env.RAILS_API_URL ?? DEFAULTS.RAILS_API_URL),
    railsWebUrl: parseLoopbackBase('RAILS_WEB_URL', env.RAILS_WEB_URL ?? DEFAULTS.RAILS_WEB_URL),
    dataDir: parseDataDir(env.JIRA_DATA_DIR),
    pageSize: parsePageSize(env.JIRA_PAGE_SIZE ?? DEFAULTS.JIRA_PAGE_SIZE),
    credentials: parseCredentials(env.JIRA_EMAIL, env.JIRA_API_TOKEN),
    verifiedBoards: parseVerifiedBoards(env.JIRA_VERIFIED_BOARDS),
    twg: Object.freeze({
      path: twgPath(env),
      // twg finds its login through HOME, or TWG_CONFIG_DIR when set. Tokens and other secrets stay out.
      env: Object.freeze({
        ...(env.HOME ? { HOME: env.HOME } : {}),
        PATH: CHILD_PATH,
        ...(env.TWG_CONFIG_DIR ? { TWG_CONFIG_DIR: env.TWG_CONFIG_DIR } : {}),
      }),
    }),
  });
}

function parsePort(raw: string): number {
  const port = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1 && port <= 65535)) throw new ConfigError('JIRA_PORT');
  return port;
}

function parsePageSize(raw: string): number {
  const size = /^[0-9]{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(size >= 1 && size <= 100)) throw new ConfigError('JIRA_PAGE_SIZE');
  return size;
}

const EMAIL = /^[^\s@:]{1,64}@[^\s@:]{1,255}$/;
/** Printable ASCII without spaces: it goes into an HTTP header. */
const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const BOARD_ID = /^[1-9][0-9]{0,9}$/;

/** An empty variable counts as unset. One without the other is an error that names the missing one. */
function parseCredentials(email: string | undefined, token: string | undefined): RestCredentials | null {
  const e = email === '' ? undefined : email;
  const t = token === '' ? undefined : token;
  if (e === undefined && t === undefined) return null;
  if (e === undefined) throw new ConfigError('JIRA_EMAIL');
  if (t === undefined) throw new ConfigError('JIRA_API_TOKEN');
  if (!EMAIL.test(e)) throw new ConfigError('JIRA_EMAIL');
  if (!TOKEN.test(t)) throw new ConfigError('JIRA_API_TOKEN');
  const header = `Basic ${Buffer.from(`${e}:${t}`, 'utf8').toString('base64')}`;
  return Object.freeze({ authorization: () => header });
}

function parseVerifiedBoards(raw: string | undefined): ReadonlySet<number> {
  if (raw === undefined || raw.trim() === '') return new Set();
  const ids = raw.split(',').map((part) => part.trim());
  if (!ids.every((id) => BOARD_ID.test(id))) throw new ConfigError('JIRA_VERIFIED_BOARDS');
  return new Set(ids.map(Number));
}

function parseDataDir(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_DATA_DIR;
  if (!path.isAbsolute(raw) || raw.includes('\0')) throw new ConfigError('JIRA_DATA_DIR');
  return path.normalize(raw);
}

function parseLoopbackBase(variable: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(variable);
  }
  const ok =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    LOOPBACK.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !raw.includes('?') &&
    !raw.includes('#');
  if (!ok) throw new ConfigError(variable);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** TWG_PATH when set (it must be absolute), else the first executable `twg` on PATH. */
function twgPath(env: Record<string, string | undefined>): string | null {
  if (env.TWG_PATH !== undefined) {
    if (!path.isAbsolute(env.TWG_PATH)) throw new ConfigError('TWG_PATH');
    return env.TWG_PATH;
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'twg');
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not executable here: try the next directory
    }
  }
  return null;
}
