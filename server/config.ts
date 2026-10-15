// Loads and validates config.json. Plain checks only; every problem is reported at once.

import { readFileSync } from 'node:fs';
import { AGENT_IDS, type AgentId } from '../shared/types';
import type { AgentConfig, AppConfig } from './interfaces';

const DEFAULTS = { port: 3001, tickMs: 2000, maxStepsPerRun: 30 } as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as string[]).includes(value);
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
    const { command, weeklyQuota } = entry;
    if (command === undefined) problems.push(`agents.${id}.command is missing`);
    else if (typeof command !== 'string' || command.trim() === '') {
      problems.push(`agents.${id}.command must be a non-empty string (got ${show(command)})`);
    }
    if (weeklyQuota === undefined) problems.push(`agents.${id}.weeklyQuota is missing`);
    else if (typeof weeklyQuota !== 'number' || !Number.isFinite(weeklyQuota) || weeklyQuota < 0) {
      problems.push(`agents.${id}.weeklyQuota must be a non-negative number (got ${show(weeklyQuota)})`);
    }
    agents[id] = { command: command as string, weeklyQuota: weeklyQuota as number };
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

  if (problems.length > 0) {
    throw new Error(`Invalid config file ${path}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return config;
}
