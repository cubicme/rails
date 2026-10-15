// Weekly quota allocator. Usage lives in <dataDir>/usage.json as
//   { "<weekStart YYYY-MM-DD>": { "<agent>": <dispatch count> } }
// A week starts on Monday 00:00 local time.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_IDS } from '../shared/types';
import type { AgentId, AgentUsage } from '../shared/types';
import type { AgentAllocator, Allocation, AppConfig } from './interfaces';

type UsageData = Record<string, Record<string, number>>;

export interface AllocatorOptions {
  /** Clock override for tests. */
  now?: () => Date;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local calendar date (YYYY-MM-DD) of the Monday that starts the week containing `date`. */
export function weekStartKey(date: Date): string {
  const daysSinceMonday = (date.getDay() + 6) % 7;
  // Built from local date parts, so DST shifts cannot move it off midnight.
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysSinceMonday);
  return `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function createAllocator(
  config: AppConfig,
  dataDir: string,
  options: AllocatorOptions = {},
): AgentAllocator {
  const file = path.join(path.resolve(dataDir), 'usage.json');
  const now = options.now ?? (() => new Date());

  // Serialise all usage-file access in this process so concurrent recordUsage calls never lose counts.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }

  /** Never throws: a missing or corrupt usage file reads as no usage. */
  async function load(): Promise<UsageData> {
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      return isRecord(parsed) ? (parsed as UsageData) : {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[allocator] ignoring unreadable ${file}: ${(err as Error).message}`);
      }
      return {};
    }
  }

  function isKnown(agent: unknown): agent is AgentId {
    return (
      typeof agent === 'string' &&
      ((AGENT_IDS as string[]).includes(agent) ||
        (isRecord(config.agents) && Object.hasOwn(config.agents, agent)))
    );
  }

  function used(data: UsageData, week: string, agent: AgentId): number {
    const bucket = data[week];
    const n = isRecord(bucket) ? bucket[agent] : undefined;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
  }

  /** Configured weekly quota; an agent without a numeric quota is treated as unlimited. */
  function quota(agent: AgentId): number {
    const q = config.agents?.[agent]?.weeklyQuota;
    return typeof q === 'number' && !Number.isNaN(q) ? q : Infinity;
  }

  return {
    allocate(req) {
      return serial(async (): Promise<Allocation> => {
        const preferred = req.preferred;
        if (!isKnown(preferred)) throw new Error(`Unknown agent: ${String(preferred)}`);

        const data = await load();
        const week = weekStartKey(now());
        const stat = (agent: AgentId) => `${used(data, week, agent)}/${quota(agent)}`;
        const hasQuota = (agent: AgentId) => used(data, week, agent) < quota(agent);

        if (hasQuota(preferred)) {
          return {
            agent: preferred,
            preferred,
            isFallback: false,
            reason: `preferred agent ${preferred} has weekly quota left (${stat(preferred)} used)`,
          };
        }

        const exceeded = `${preferred} weekly quota exceeded (${stat(preferred)} used)`;
        const fallback = config.fallback?.[preferred];
        if (fallback && fallback !== preferred && isKnown(fallback)) {
          if (hasQuota(fallback)) {
            return {
              agent: fallback,
              preferred,
              isFallback: true,
              reason: `${exceeded}; using fallback ${fallback} (${stat(fallback)} used)`,
            };
          }
          return {
            agent: preferred,
            preferred,
            isFallback: false,
            reason: `${exceeded} and fallback ${fallback} quota exceeded too (${stat(fallback)} used); using ${preferred} anyway`,
          };
        }
        return {
          agent: preferred,
          preferred,
          isFallback: false,
          reason: `${exceeded} and no fallback is configured; using ${preferred} anyway`,
        };
      });
    },

    recordUsage(agent, _runId) {
      return serial(async () => {
        const data = await load();
        const week = weekStartKey(now());
        const bucket = isRecord(data[week]) ? data[week] : {};
        bucket[agent] = used(data, week, agent) + 1;
        data[week] = bucket;
        await writeJsonAtomic(file, data);
      });
    },

    usage() {
      return serial(async () => {
        const data = await load();
        const weekStart = weekStartKey(now());
        const result = {} as Record<AgentId, AgentUsage>;
        for (const agent of AGENT_IDS) {
          result[agent] = { used: used(data, weekStart, agent), quota: quota(agent), weekStart };
        }
        return result;
      });
    },
  };
}
