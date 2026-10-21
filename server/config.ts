// Loads and validates config.json. Plain checks only; every problem is reported at once.

import { readFileSync } from 'node:fs';
import { AGENT_IDS, DRIVERS, EFFORT_LEVELS, type AgentId, type Driver } from '../shared/types';
import type { AgentConfig, AppConfig, DriverConfig } from './interfaces';

const DEFAULTS = { port: 3001, tickMs: 2000, maxStepsPerRun: 30 } as const;

/**
 * A model id is passed to an agent CLI as one argument. Aliases and ids such as `opus`,
 * `claude-opus-5-5[1m]` or `gpt-5.5`: no spaces or shell syntax, and no leading `-`
 * that the CLI could read as a flag.
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;

type Json = Record<string, unknown>;
type ModelEntry = AgentConfig['models'][number];

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as string[]).includes(value);
}

function isDriver(value: unknown): value is Driver {
  return typeof value === 'string' && (DRIVERS as string[]).includes(value);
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

function parseEfforts(id: AgentId, raw: unknown, problems: string[]): string[] {
  const where = `agents.${id}.efforts`;
  const levels = EFFORT_LEVELS.join(', ');
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a non-empty list of: ${levels})`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${where} must be a non-empty list of: ${levels} (got ${show(raw)})`);
    return [];
  }
  const efforts: string[] = [];
  raw.forEach((value: unknown, i) => {
    if (typeof value !== 'string' || !(EFFORT_LEVELS as string[]).includes(value)) {
      problems.push(`${where}[${i}] must be one of: ${levels} (got ${show(value)})`);
    } else if (efforts.includes(value)) {
      problems.push(`${where} lists ${show(value)} more than once`);
    } else {
      efforts.push(value);
    }
  });
  return efforts;
}

const SESSION = '{session}';

/**
 * `drivers` maps each driver the agent offers to its command template and an optional resume
 * template. Only a resume template gets {session}, and it must use it.
 */
function parseDrivers(id: AgentId, raw: unknown, problems: string[]): AgentConfig['drivers'] {
  const where = `agents.${id}.drivers`;
  const known = DRIVERS.join(', ');
  const drivers: AgentConfig['drivers'] = {};
  if (raw === undefined) {
    problems.push(`${where} is missing (expected an object keyed by: ${known})`);
    return drivers;
  }
  if (!isObject(raw) || Object.keys(raw).length === 0) {
    problems.push(`${where} must be a non-empty object keyed by: ${known} (got ${show(raw)})`);
    return drivers;
  }
  for (const [key, entry] of Object.entries(raw)) {
    const at = `${where}.${key}`;
    if (!isDriver(key)) {
      problems.push(`${at} is not a known driver (expected one of: ${known})`);
      continue;
    }
    if (!isObject(entry)) {
      problems.push(`${at} must be an object with a command (got ${show(entry)})`);
      continue;
    }
    const { command, resume } = entry;
    let ok = true;
    if (command === undefined) {
      problems.push(`${at}.command is missing`);
      ok = false;
    } else if (!isNonEmptyString(command)) {
      problems.push(`${at}.command must be a non-empty string (got ${show(command)})`);
      ok = false;
    } else if (command.includes(SESSION)) {
      problems.push(`${at}.command must not use ${SESSION}; only a resume template gets it`);
      ok = false;
    }
    if (resume !== undefined) {
      if (!isNonEmptyString(resume)) {
        problems.push(`${at}.resume must be a non-empty string when given (got ${show(resume)})`);
        ok = false;
      } else if (!resume.includes(SESSION)) {
        problems.push(`${at}.resume has no ${SESSION} placeholder, so it cannot continue a session`);
        ok = false;
      }
    }
    if (!ok) continue;
    const driver: DriverConfig = { command: command as string };
    if (resume !== undefined) driver.resume = resume as string;
    drivers[key] = driver;
  }
  return drivers;
}

function parseDefaultDriver(id: AgentId, raw: unknown, drivers: AgentConfig['drivers'], problems: string[]): Driver {
  const offered = DRIVERS.filter((d) => drivers[d] !== undefined).join(', ');
  if (raw === undefined) {
    problems.push(`agents.${id}.defaultDriver is missing (expected one of its drivers: ${offered})`);
  } else if (!isDriver(raw) || drivers[raw] === undefined) {
    problems.push(`agents.${id}.defaultDriver must be one of its drivers: ${offered} (got ${show(raw)})`);
  }
  return raw as Driver;
}

/** `owners` maps every model id seen so far to its agent: a model belongs to exactly one agent. */
function parseModels(id: AgentId, raw: unknown, owners: Map<string, AgentId>, problems: string[]): ModelEntry[] {
  const where = `agents.${id}.models`;
  if (raw === undefined) {
    problems.push(`${where} is missing (expected a non-empty list of model ids or { id, label } objects)`);
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`${where} must be a non-empty list of model ids or { id, label } objects (got ${show(raw)})`);
    return [];
  }
  const models: ModelEntry[] = [];
  raw.forEach((entry: unknown, i) => {
    const at = `${where}[${i}]`;
    let modelId: unknown;
    let label: unknown;
    if (typeof entry === 'string') {
      modelId = entry;
    } else if (isObject(entry)) {
      modelId = entry.id;
      label = entry.label;
    } else {
      problems.push(`${at} must be a model id or an { id, label } object (got ${show(entry)})`);
      return;
    }
    if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) {
      problems.push(
        `${at} id must start with a letter or digit and use only letters, digits and . _ : / [ ] - ` +
          `(at most 100 characters; got ${show(modelId)})`,
      );
      return;
    }
    if (label !== undefined && !isNonEmptyString(label)) {
      problems.push(`${at}.label must be a non-empty string when given (got ${show(label)})`);
      return;
    }
    const owner = owners.get(modelId);
    if (owner === id) {
      problems.push(`${where} lists ${show(modelId)} more than once`);
      return;
    }
    if (owner !== undefined) {
      problems.push(`${at} ${show(modelId)} is already a model of agents.${owner}; a model belongs to exactly one agent`);
      return;
    }
    owners.set(modelId, id);
    models.push(typeof entry === 'string' ? modelId : label === undefined ? { id: modelId } : { id: modelId, label });
  });
  return models;
}

function parseAgents(raw: unknown, problems: string[]): Record<AgentId, AgentConfig> {
  const agents = {} as Record<AgentId, AgentConfig>;
  if (raw === undefined) {
    problems.push(`agents is missing (expected an entry for each of: ${AGENT_IDS.join(', ')})`);
    return agents;
  }
  if (!isObject(raw)) {
    problems.push(`agents must be an object (got ${show(raw)})`);
    return agents;
  }
  for (const key of Object.keys(raw)) {
    if (!isAgentId(key)) problems.push(`agents.${key} is not a known agent (expected one of: ${AGENT_IDS.join(', ')})`);
  }
  const owners = new Map<string, AgentId>();
  for (const id of AGENT_IDS) {
    const entry = raw[id];
    if (entry === undefined) {
      problems.push(`agents.${id} is missing`);
      continue;
    }
    if (!isObject(entry)) {
      problems.push(`agents.${id} must be an object (got ${show(entry)})`);
      continue;
    }
    const { label, weeklyQuota } = entry;
    if (label === undefined) problems.push(`agents.${id}.label is missing`);
    else if (!isNonEmptyString(label)) {
      problems.push(`agents.${id}.label must be a non-empty string (got ${show(label)})`);
    }
    if (entry.command !== undefined) {
      problems.push(
        `agents.${id}.command is no longer supported; move it to agents.${id}.drivers.<driver>.command (drivers: ${DRIVERS.join(', ')})`,
      );
    }
    const drivers = parseDrivers(id, entry.drivers, problems);
    const defaultDriver = parseDefaultDriver(id, entry.defaultDriver, drivers, problems);
    const efforts = parseEfforts(id, entry.efforts, problems);
    const models = parseModels(id, entry.models, owners, problems);
    if (weeklyQuota === undefined) problems.push(`agents.${id}.weeklyQuota is missing`);
    else if (typeof weeklyQuota !== 'number' || !Number.isFinite(weeklyQuota) || weeklyQuota < 0) {
      problems.push(`agents.${id}.weeklyQuota must be a non-negative number (got ${show(weeklyQuota)})`);
    }
    agents[id] = {
      label: label as string,
      drivers,
      defaultDriver,
      efforts,
      models,
      weeklyQuota: weeklyQuota as number,
    };
  }
  return agents;
}

function parseFallback(raw: unknown, problems: string[]): Partial<Record<AgentId, AgentId>> {
  const fallback: Partial<Record<AgentId, AgentId>> = {};
  // Optional: no fallback means the allocator always serves the preferred agent.
  if (raw === undefined) return fallback;
  if (!isObject(raw)) {
    problems.push(`fallback must be an object mapping agent ids to agent ids (got ${show(raw)})`);
    return fallback;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isAgentId(key)) {
      problems.push(`fallback.${key} is not a known agent (expected one of: ${AGENT_IDS.join(', ')})`);
      continue;
    }
    if (!isAgentId(value)) {
      problems.push(`fallback.${key} must be one of: ${AGENT_IDS.join(', ')} (got ${show(value)})`);
      continue;
    }
    fallback[key] = value;
  }
  return fallback;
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
  const config: AppConfig = {
    port: intField(raw, 'port', 1, 65535, problems),
    tickMs: intField(raw, 'tickMs', 1, Infinity, problems),
    maxStepsPerRun: intField(raw, 'maxStepsPerRun', 1, Infinity, problems),
    agents: parseAgents(raw.agents, problems),
    fallback: parseFallback(raw.fallback, problems),
  };
  if (raw.onRequest !== undefined) {
    if (isNonEmptyString(raw.onRequest)) config.onRequest = raw.onRequest;
    else problems.push(`onRequest must be a non-empty string when given (got ${show(raw.onRequest)})`);
  }

  if (problems.length > 0) {
    throw new Error(`Invalid config file ${path}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return config;
}
