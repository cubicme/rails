// Loads and validates broker.json. Plain checks only; every problem is reported at once.
//
// Besides checking, the loader normalizes three things, so everything downstream gets a clean shape:
//   - paths: a leading `~/` in dataDir, env values, usage.configDir and usage.authFile becomes the
//     home directory; a relative dataDir is taken from the folder of the config file;
//   - efforts: each harness model's efforts come back in EFFORT_LEVELS order (ascending), whatever
//     order the file lists them in;
//   - defaults: port, usageTtlMs, usageTimeoutMs, dataDir and env are filled in when absent.
// Unknown keys are reported in every object of the file: they are usually typos.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DRIVERS,
  EFFORT_LEVELS,
  HARNESS_KINDS,
  PROVIDER_IDS,
  type Audience,
  type Capability,
  type Driver,
  type Effort,
  type HarnessModel,
  type ModelPrice,
  type ProviderId,
} from '../shared/broker';
import type {
  AccountConfig,
  BrokerConfig,
  DriverTemplates,
  HarnessConfig,
  ModelConfig,
  UsageConfig,
} from './config.types';

const DEFAULTS = { port: 3002, usageTtlMs: 300_000, usageTimeoutMs: 5000 } as const;

/**
 * A model id is passed to a harness CLI as one argument. Aliases and ids such as `opus`,
 * `claude-opus-5-5[1m]` or `gpt-5.5`: no spaces or shell syntax, and no leading `-`
 * that the CLI could read as a flag. Copied from server/config.ts (broker/ never imports server/).
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const MODEL_ID_RULE =
  'start with a letter or digit and use only letters, digits and . _ : / [ ] - (at most 100 characters)';

/** Harness and account ids. They show up in records, logs and the UI. */
const ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ID_RULE = 'start with a letter and use only letters, digits, _ and -';

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SKILL = /^skill:\S+$/;
const SESSION = '{session}';
const AUDIENCES: Audience[] = ['work', 'personal'];

const TOP_KEYS = ['port', 'usageTtlMs', 'usageTimeoutMs', 'dataDir', 'models', 'harnesses', 'accounts'];
const MODEL_KEYS = ['id', 'provider', 'label', 'price', 'fallback'];
const PRICE_KEYS = ['input', 'cached', 'cacheWrite', 'output'] as const;
const HARNESS_KEYS = ['kind', 'label', 'drivers', 'defaultDriver', 'capabilities', 'models'];
const DRIVER_KEYS = ['command', 'resume'];
const HARNESS_MODEL_KEYS = ['id', 'efforts'];
const ACCOUNT_KEYS = ['id', 'label', 'provider', 'serves', 'harnesses', 'env', 'usage'];

/** Each usage kind reads the login of one provider, and may name one path. */
const USAGE_KINDS = {
  'claude-oauth': { provider: 'anthropic', pathKey: 'configDir' },
  codex: { provider: 'openai', pathKey: 'authFile' },
} as const satisfies Record<UsageConfig['kind'], { provider: ProviderId; pathKey: string }>;
type UsageKind = keyof typeof USAGE_KINDS;
const USAGE_KIND_IDS = Object.keys(USAGE_KINDS) as UsageKind[];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function show(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

/**
 * `~` alone and a leading `~/` become the home directory. Anything else is returned unchanged
 * (`~user/` is not expanded, and the rest of the value is never normalized).
 */
export function expandHome(value: string, home: string = homedir()): string {
  if (value === '~') return home;
  if (value.startsWith('~/')) return home.replace(/\/+$/, '') + value.slice(1);
  return value;
}

/** Reports every key of `obj` that is not in `allowed`. `where` is '' at the top level. */
function checkKeys(obj: Json, allowed: readonly string[], where: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const at = where === '' ? key : `${where}.${key}`;
    problems.push(`${at} is not a known key (known keys: ${allowed.join(', ')})`);
  }
}

function requiredString(obj: Json, key: string, where: string, problems: string[]): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    problems.push(`${where}.${key} is missing`);
    return undefined;
  }
  if (!isNonEmptyString(value)) {
    problems.push(`${where}.${key} must be a non-empty string (got ${show(value)})`);
    return undefined;
  }
  return value;
}

function requiredOneOf<T extends string>(
  obj: Json,
  key: string,
  list: readonly T[],
  where: string,
  problems: string[],
): T | undefined {
  const value = obj[key];
  const known = list.join(', ');
  if (value === undefined) {
    problems.push(`${where}.${key} is missing (expected one of: ${known})`);
    return undefined;
  }
  if (!oneOf(list, value)) {
    problems.push(`${where}.${key} must be one of: ${known} (got ${show(value)})`);
    return undefined;
  }
  return value;
}

function intField(obj: Json, key: keyof typeof DEFAULTS, min: number, max: number, problems: string[]): number {
  const value = obj[key];
  if (value === undefined) return DEFAULTS[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    const range = Number.isFinite(max) ? `between ${min} and ${max}` : `>= ${min}`;
    problems.push(`${key} must be an integer ${range} (got ${show(value)})`);
    return DEFAULTS[key];
  }
  return value;
}

/** Absent: `<folder of the config file>/data/broker`. A relative path is taken from that folder too. */
function parseDataDir(raw: unknown, base: string, home: string, problems: string[]): string {
  const fallback = join(base, 'data', 'broker');
  if (raw === undefined) return fallback;
  if (!isNonEmptyString(raw)) {
    problems.push(`dataDir must be a non-empty string (got ${show(raw)})`);
    return fallback;
  }
  return resolve(base, expandHome(raw, home));
}

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

/**
 * Every well-formed model id, mapped to its provider (undefined when the provider is wrong).
 * The harnesses and accounts are checked against it, so one bad model entry does not also
 * produce a problem for every harness that names it.
 */
type ModelIndex = Map<string, ProviderId | undefined>;

function parseModels(raw: unknown, problems: string[]): { models: ModelConfig[]; index: ModelIndex } {
  const index: ModelIndex = new Map();
  const models: ModelConfig[] = [];
  const shape = 'a non-empty list of { id, provider, label }';
  if (raw === undefined) {
    problems.push(`models is missing (expected ${shape})`);
    return { models, index };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`models must be ${shape} (got ${show(raw)})`);
    return { models, index };
  }
  raw.forEach((entry: unknown, i) => {
    const at = `models[${i}]`;
    if (!isObject(entry)) {
      problems.push(`${at} must be an object { id, provider, label } (got ${show(entry)})`);
      return;
    }
    checkKeys(entry, MODEL_KEYS, at, problems);
    const { id } = entry;
    let goodId: string | undefined;
    if (id === undefined) problems.push(`${at}.id is missing`);
    else if (typeof id !== 'string' || !MODEL_ID.test(id)) {
      problems.push(`${at}.id must ${MODEL_ID_RULE} (got ${show(id)})`);
    } else if (index.has(id)) problems.push(`models lists ${show(id)} more than once`);
    else goodId = id;
    const provider = requiredOneOf(entry, 'provider', PROVIDER_IDS, at, problems);
    const label = requiredString(entry, 'label', at, problems);
    const price = parsePrice(entry.price, at, problems);
    if (goodId !== undefined) index.set(goodId, provider);
    const { fallback } = entry;
    models.push({
      id: id as string,
      provider: provider as ProviderId,
      label: label as string,
      ...(price ? { price } : {}),
      ...(fallback !== undefined ? { fallback: fallback as string } : {}),
    });
  });
  models.forEach((model, i) => {
    if (model.fallback !== undefined) checkFallback(model, index, `models[${i}]`, problems);
  });
  return { models, index };
}

function checkFallback(model: ModelConfig, index: ModelIndex, at: string, problems: string[]): void {
  const target: unknown = model.fallback;
  if (!isNonEmptyString(target)) problems.push(`${at}.fallback must be a non-empty model id (got ${show(target)})`);
  else if (target === model.id) problems.push(`${at}.fallback must name another model, not ${show(target)} itself`);
  else if (!index.has(target)) problems.push(`${at}.fallback names an unknown model ${show(target)}`);
}

/** Optional. Four rates in USD per million tokens, each a number >= 0 (0 is a price: free). */
function parsePrice(raw: unknown, at: string, problems: string[]): ModelPrice | undefined {
  if (raw === undefined) return undefined;
  const where = `${at}.price`;
  if (!isObject(raw)) {
    problems.push(`${where} must be an object { ${PRICE_KEYS.join(', ')} } in USD per million tokens (got ${show(raw)})`);
    return undefined;
  }
  checkKeys(raw, PRICE_KEYS, where, problems);
  const price = {} as ModelPrice;
  for (const key of PRICE_KEYS) {
    const value = raw[key];
    if (value === undefined) problems.push(`${where}.${key} is missing`);
    else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      problems.push(`${where}.${key} must be a number >= 0 (got ${show(value)})`);
    }
    price[key] = value as number;
  }
  return price;
}

// ---------------------------------------------------------------------------
// harnesses
// ---------------------------------------------------------------------------

/** What the rest of the checks need to know about the drivers a harness declares. */
interface DeclaredDrivers {
  /** Every key that is a known driver, valid templates or not. */
  names: Driver[];
  /** Drivers whose entry is an object without a `resume` key. */
  withoutResume: Driver[];
}

/**
 * `drivers` maps each driver the harness offers to its command template and an optional resume
 * template. Only a resume template gets {session}, and it must use it.
 */
function parseDrivers(
  raw: unknown,
  at: string,
  problems: string[],
): { drivers: HarnessConfig['drivers']; declared: DeclaredDrivers } {
  const where = `${at}.drivers`;
  const known = DRIVERS.join(', ');
  const drivers: HarnessConfig['drivers'] = {};
  const declared: DeclaredDrivers = { names: [], withoutResume: [] };
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a non-empty object keyed by: ${known})`);
    return { drivers, declared };
  }
  if (!isObject(raw) || Object.keys(raw).length === 0) {
    problems.push(`${where} must be a non-empty object keyed by: ${known} (got ${show(raw)})`);
    return { drivers, declared };
  }
  for (const [key, entry] of Object.entries(raw)) {
    const dAt = `${where}.${key}`;
    if (!oneOf(DRIVERS, key)) {
      problems.push(`${dAt} is not a known driver (expected one of: ${known})`);
      continue;
    }
    declared.names.push(key);
    if (!isObject(entry)) {
      problems.push(`${dAt} must be an object with a command (got ${show(entry)})`);
      continue;
    }
    checkKeys(entry, DRIVER_KEYS, dAt, problems);
    const { command, resume } = entry;
    if (resume === undefined) declared.withoutResume.push(key);
    let ok = true;
    if (command === undefined) {
      problems.push(`${dAt}.command is missing`);
      ok = false;
    } else if (!isNonEmptyString(command)) {
      problems.push(`${dAt}.command must be a non-empty string (got ${show(command)})`);
      ok = false;
    } else if (command.includes(SESSION)) {
      problems.push(`${dAt}.command must not use ${SESSION}; only a resume template gets it`);
      ok = false;
    }
    if (resume !== undefined) {
      if (!isNonEmptyString(resume)) {
        problems.push(`${dAt}.resume must be a non-empty string when given (got ${show(resume)})`);
        ok = false;
      } else if (!resume.includes(SESSION)) {
        problems.push(`${dAt}.resume has no ${SESSION} placeholder, so it cannot continue a session`);
        ok = false;
      }
    }
    if (!ok) continue;
    const templates: DriverTemplates = { command: command as string };
    if (resume !== undefined) templates.resume = resume as string;
    drivers[key] = templates;
  }
  return { drivers, declared };
}

function parseDefaultDriver(raw: unknown, declared: DeclaredDrivers, at: string, problems: string[]): Driver {
  const offered = declared.names.join(', ');
  if (raw === undefined) {
    problems.push(`${at}.defaultDriver is missing (expected one of its drivers: ${offered})`);
  } else if (!oneOf(declared.names, raw)) {
    problems.push(`${at}.defaultDriver must be one of its drivers: ${offered} (got ${show(raw)})`);
  }
  return raw as Driver;
}

/**
 * A harness only claims what it can do: `interactive` needs an interactive driver, and `resume`
 * needs a resume template on every driver. A need is matched against the capabilities whatever
 * driver is picked, so a step that needs interactive and resume must get a resume template on the
 * interactive driver too. `[]` is a valid list (no capabilities).
 */
function parseCapabilities(raw: unknown, declared: DeclaredDrivers, at: string, problems: string[]): Capability[] {
  const where = `${at}.capabilities`;
  const expected = 'interactive, resume, skill:<name>';
  const capabilities: Capability[] = [];
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a list of: ${expected}; [] for none)`);
    return capabilities;
  }
  if (!Array.isArray(raw)) {
    problems.push(`${where} must be a list of: ${expected} (got ${show(raw)})`);
    return capabilities;
  }
  raw.forEach((value: unknown, i) => {
    if (value !== 'interactive' && value !== 'resume' && !(typeof value === 'string' && SKILL.test(value))) {
      problems.push(`${where}[${i}] must be one of: ${expected}, with a skill name that has no spaces (got ${show(value)})`);
      return;
    }
    const capability = value as Capability;
    if (capabilities.includes(capability)) {
      problems.push(`${where} lists ${show(capability)} more than once`);
      return;
    }
    if (capability === 'interactive' && !declared.names.includes('interactive')) {
      problems.push(`${where} lists "interactive" but the harness has no interactive driver`);
    }
    if (capability === 'resume') {
      for (const driver of declared.withoutResume) {
        problems.push(`${where} lists "resume" but driver ${driver} has no resume template`);
      }
    }
    capabilities.push(capability);
  });
  return capabilities;
}

/** Any order is accepted; the result is in EFFORT_LEVELS order (ascending), as the contract wants. */
function parseEfforts(raw: unknown, where: string, problems: string[]): Effort[] {
  const levels = EFFORT_LEVELS.join(', ');
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a non-empty list of: ${levels})`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${where} must be a non-empty list of: ${levels} (got ${show(raw)})`);
    return [];
  }
  const efforts: Effort[] = [];
  raw.forEach((value: unknown, i) => {
    if (!oneOf(EFFORT_LEVELS, value)) {
      problems.push(`${where}[${i}] must be one of: ${levels} (got ${show(value)})`);
    } else if (efforts.includes(value)) {
      problems.push(`${where} lists ${show(value)} more than once`);
    } else {
      efforts.push(value);
    }
  });
  return EFFORT_LEVELS.filter((effort) => efforts.includes(effort));
}

function parseHarnessModels(
  raw: unknown,
  models: ModelIndex,
  at: string,
  problems: string[],
): Record<string, HarnessModel> {
  const where = `${at}.models`;
  const shape = 'a non-empty object keyed by model id, each { id, efforts }';
  const result: Record<string, HarnessModel> = {};
  if (raw === undefined) {
    problems.push(`${where} is missing (expected ${shape})`);
    return result;
  }
  if (!isObject(raw) || Object.keys(raw).length === 0) {
    problems.push(`${where} must be ${shape} (got ${show(raw)})`);
    return result;
  }
  for (const [modelId, entry] of Object.entries(raw)) {
    const mAt = `${where}.${modelId}`;
    // When the models list itself is broken, that problem is reported once, not here again.
    if (models.size > 0 && !models.has(modelId)) {
      problems.push(`${mAt}: ${show(modelId)} is not a model in models (known: ${[...models.keys()].join(', ')})`);
    }
    if (!isObject(entry)) {
      problems.push(`${mAt} must be an object { id, efforts } (got ${show(entry)})`);
      continue;
    }
    checkKeys(entry, HARNESS_MODEL_KEYS, mAt, problems);
    const { id } = entry;
    if (id === undefined) problems.push(`${mAt}.id is missing (the id this harness's CLI wants)`);
    else if (typeof id !== 'string' || !MODEL_ID.test(id)) {
      problems.push(`${mAt}.id must ${MODEL_ID_RULE} (got ${show(id)})`);
    }
    const efforts = parseEfforts(entry.efforts, `${mAt}.efforts`, problems);
    result[modelId] = { id: id as string, efforts };
  }
  return result;
}

/**
 * Harness id -> the providers of the models it runs, used to check the accounts. Undefined when
 * they cannot be known (the models list, the harness's models or a model's provider is broken):
 * that problem is reported once, where it is.
 */
type HarnessIndex = Map<string, Set<ProviderId> | undefined>;

function parseHarnesses(
  raw: unknown,
  models: ModelIndex,
  problems: string[],
): { harnesses: Record<string, HarnessConfig>; index: HarnessIndex } {
  const harnesses: Record<string, HarnessConfig> = {};
  const index: HarnessIndex = new Map();
  const shape = 'a non-empty object keyed by harness id';
  if (raw === undefined) {
    problems.push(`harnesses is missing (expected ${shape})`);
    return { harnesses, index };
  }
  if (!isObject(raw) || Object.keys(raw).length === 0) {
    problems.push(`harnesses must be ${shape} (got ${show(raw)})`);
    return { harnesses, index };
  }
  for (const [id, entry] of Object.entries(raw)) {
    const at = `harnesses.${id}`;
    if (!ID.test(id)) problems.push(`harnesses has an invalid id ${show(id)} (an id must ${ID_RULE})`);
    index.set(id, undefined);
    if (!isObject(entry)) {
      problems.push(`${at} must be an object (got ${show(entry)})`);
      continue;
    }
    checkKeys(entry, HARNESS_KEYS, at, problems);
    const kind = requiredOneOf(entry, 'kind', HARNESS_KINDS, at, problems);
    const label = requiredString(entry, 'label', at, problems);
    const { drivers, declared } = parseDrivers(entry.drivers, at, problems);
    const defaultDriver = parseDefaultDriver(entry.defaultDriver, declared, at, problems);
    const capabilities = parseCapabilities(entry.capabilities, declared, at, problems);
    const harnessModels = parseHarnessModels(entry.models, models, at, problems);
    const providers = new Set<ProviderId>();
    let known = models.size > 0 && Object.keys(harnessModels).length > 0;
    for (const modelId of Object.keys(harnessModels)) {
      const provider = models.get(modelId);
      if (provider !== undefined) providers.add(provider);
      else if (models.has(modelId)) known = false;
    }
    index.set(id, known ? providers : undefined);
    harnesses[id] = {
      kind: kind as HarnessConfig['kind'],
      label: label as string,
      drivers,
      defaultDriver,
      capabilities,
      models: harnessModels,
    };
  }
  return { harnesses, index };
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

function parseServes(raw: unknown, at: string, problems: string[]): Audience[] {
  const where = `${at}.serves`;
  const known = AUDIENCES.join(', ');
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a non-empty list of: ${known})`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${where} must be a non-empty list of: ${known} (got ${show(raw)})`);
    return [];
  }
  const serves: Audience[] = [];
  raw.forEach((value: unknown, i) => {
    if (!oneOf(AUDIENCES, value)) problems.push(`${where}[${i}] must be one of: ${known} (got ${show(value)})`);
    else if (serves.includes(value)) problems.push(`${where} lists ${show(value)} more than once`);
    else serves.push(value);
  });
  return serves;
}

/** Every entry is a harness in `harnesses` that runs at least one model of the account's provider. */
function parseAccountHarnesses(
  raw: unknown,
  provider: ProviderId | undefined,
  harnesses: HarnessIndex,
  at: string,
  problems: string[],
): string[] {
  const where = `${at}.harnesses`;
  const shape = 'a non-empty list of harness ids';
  if (raw === undefined) {
    problems.push(`${where} is missing (expected ${shape})`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${where} must be ${shape} (got ${show(raw)})`);
    return [];
  }
  const result: string[] = [];
  raw.forEach((value: unknown, i) => {
    const hAt = `${where}[${i}]`;
    if (typeof value !== 'string') {
      problems.push(`${hAt} must be a harness id (got ${show(value)})`);
      return;
    }
    if (result.includes(value)) {
      problems.push(`${where} lists ${show(value)} more than once`);
      return;
    }
    result.push(value);
    // When the harnesses object itself is broken, that problem is reported once, not here again.
    if (harnesses.size === 0) return;
    if (!harnesses.has(value)) {
      problems.push(`${hAt} ${show(value)} is not a harness in harnesses (known: ${[...harnesses.keys()].join(', ')})`);
      return;
    }
    const providers = harnesses.get(value);
    if (providers !== undefined && provider !== undefined && !providers.has(provider)) {
      problems.push(`${hAt} ${show(value)} runs no ${provider} model, so it cannot use this account`);
    }
  });
  return result;
}

/** Variable names are [A-Z_][A-Z0-9_]*; values are strings, with a leading `~/` expanded. */
function parseEnv(raw: unknown, home: string, at: string, problems: string[]): Record<string, string> {
  const where = `${at}.env`;
  const env: Record<string, string> = {};
  if (raw === undefined) return env;
  if (!isObject(raw)) {
    problems.push(`${where} must be an object of NAME: "value" pairs (got ${show(raw)})`);
    return env;
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!ENV_NAME.test(name)) {
      problems.push(
        `${where} has an invalid variable name ${show(name)} (use A-Z, 0-9 and _, and do not start with a digit)`,
      );
      continue;
    }
    if (typeof value !== 'string') {
      problems.push(`${where}.${name} must be a string (got ${show(value)})`);
      continue;
    }
    env[name] = expandHome(value, home);
  }
  return env;
}

/** A usage path is `~/...` or absolute; the result is always absolute. */
function optionalPath(obj: Json, key: string, where: string, home: string, problems: string[]): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value)) {
    problems.push(`${where}.${key} must be a non-empty string when given (got ${show(value)})`);
    return undefined;
  }
  const expanded = expandHome(value, home);
  if (!isAbsolute(expanded)) {
    problems.push(`${where}.${key} must be an absolute path or start with ~/ (got ${show(value)})`);
    return undefined;
  }
  return expanded;
}

function parseUsage(
  raw: unknown,
  provider: ProviderId | undefined,
  home: string,
  at: string,
  problems: string[],
): UsageConfig | undefined {
  const where = `${at}.usage`;
  const shape = '{ "kind": "claude-oauth", "configDir"?: path } or { "kind": "codex", "authFile"?: path }';
  if (raw === undefined) {
    problems.push(`${where} is missing (expected ${shape})`);
    return undefined;
  }
  if (!isObject(raw)) {
    problems.push(`${where} must be ${shape} (got ${show(raw)})`);
    return undefined;
  }
  const kind = requiredOneOf(raw, 'kind', USAGE_KIND_IDS, where, problems);
  if (kind === undefined) {
    checkKeys(raw, ['kind', ...USAGE_KIND_IDS.map((k) => USAGE_KINDS[k].pathKey)], where, problems);
    return undefined;
  }
  const rule = USAGE_KINDS[kind];
  checkKeys(raw, ['kind', rule.pathKey], where, problems);
  if (provider !== undefined && provider !== rule.provider) {
    problems.push(`${where}.kind ${show(kind)} reads a login of provider ${rule.provider}, but the account's provider is ${provider}`);
  }
  const file = optionalPath(raw, rule.pathKey, where, home, problems);
  if (kind === 'claude-oauth') return file === undefined ? { kind } : { kind, configDir: file };
  return file === undefined ? { kind } : { kind, authFile: file };
}

function parseAccounts(
  raw: unknown,
  harnesses: HarnessIndex,
  home: string,
  problems: string[],
): AccountConfig[] {
  const accounts: AccountConfig[] = [];
  const shape = 'a non-empty list of { id, label, provider, serves, harnesses, env, usage }';
  if (raw === undefined) {
    problems.push(`accounts is missing (expected ${shape})`);
    return accounts;
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`accounts must be ${shape} (got ${show(raw)})`);
    return accounts;
  }
  const seen = new Set<string>();
  raw.forEach((entry: unknown, i) => {
    const at = `accounts[${i}]`;
    if (!isObject(entry)) {
      problems.push(`${at} must be an object (got ${show(entry)})`);
      return;
    }
    checkKeys(entry, ACCOUNT_KEYS, at, problems);
    const { id } = entry;
    if (id === undefined) problems.push(`${at}.id is missing`);
    else if (typeof id !== 'string' || !ID.test(id)) problems.push(`${at}.id must ${ID_RULE} (got ${show(id)})`);
    else if (seen.has(id)) problems.push(`accounts lists the id ${show(id)} more than once`);
    else seen.add(id);
    const label = requiredString(entry, 'label', at, problems);
    const provider = requiredOneOf(entry, 'provider', PROVIDER_IDS, at, problems);
    accounts.push({
      id: id as string,
      label: label as string,
      provider: provider as ProviderId,
      serves: parseServes(entry.serves, at, problems),
      harnesses: parseAccountHarnesses(entry.harnesses, provider, harnesses, at, problems),
      env: parseEnv(entry.env, home, at, problems),
      // Undefined only when a problem was reported, and then nothing is returned.
      usage: parseUsage(entry.usage, provider, home, at, problems) as UsageConfig,
    });
  });
  return accounts;
}

// ---------------------------------------------------------------------------

export function loadBrokerConfig(path: string): BrokerConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read broker config ${path}: ${(err as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Broker config ${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(raw)) {
    throw new Error(`Invalid broker config ${path}: top level must be a JSON object`);
  }

  const problems: string[] = [];
  const home = homedir();
  const base = dirname(resolve(path));
  checkKeys(raw, TOP_KEYS, '', problems);
  const port = intField(raw, 'port', 1, 65535, problems);
  const usageTtlMs = intField(raw, 'usageTtlMs', 0, Infinity, problems);
  const usageTimeoutMs = intField(raw, 'usageTimeoutMs', 1, Infinity, problems);
  const dataDir = parseDataDir(raw.dataDir, base, home, problems);
  const { models, index: modelIndex } = parseModels(raw.models, problems);
  const { harnesses, index: harnessIndex } = parseHarnesses(raw.harnesses, modelIndex, problems);
  const accounts = parseAccounts(raw.accounts, harnessIndex, home, problems);

  if (problems.length > 0) {
    throw new Error(`Invalid broker config ${path}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return { port, usageTtlMs, usageTimeoutMs, dataDir, models, harnesses, accounts };
}
