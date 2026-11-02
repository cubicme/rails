import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AgentId } from '../shared/types';
import { createAllocator, weekStartKey } from './allocator';
import type { AppConfig } from './interfaces';

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'rails-alloc-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function config(
  quotas: Record<AgentId, number>,
  fallback: AppConfig['fallback'] = { claude: 'codex', codex: 'claude' },
): AppConfig {
  return {
    port: 3001,
    tickMs: 2000,
    broker: { url: 'http://127.0.0.1:3002/broker' },
    maxStepsPerRun: 30,
    agents: {
      claude: { label: 'Claude', drivers: { batch: { command: 'claude' } }, defaultDriver: 'batch', efforts: ['low'], models: ['opus'], weeklyQuota: quotas.claude },
      codex: { label: 'Codex', drivers: { batch: { command: 'codex' } }, defaultDriver: 'batch', efforts: ['low'], models: ['gpt-6-astra'], weeklyQuota: quotas.codex },
    },
    fallback,
  };
}

// Wednesday 2026-10-14 12:00 local time; its week starts Monday 2026-10-12.
const WED = new Date(2026, 9, 14, 12, 0, 0);
const req = (preferred: AgentId) => ({ preferred, runId: 'run-1', stepId: 'step-1' });

async function readUsage() {
  return JSON.parse(await readFile(path.join(dataDir, 'usage.json'), 'utf8'));
}

describe('weekStartKey', () => {
  it('buckets by the Monday 00:00 local time that starts the week', () => {
    assert.equal(weekStartKey(new Date(2026, 9, 12, 0, 0, 0)), '2026-10-12'); // Monday midnight
    assert.equal(weekStartKey(new Date(2026, 9, 14, 12, 0, 0)), '2026-10-12'); // Wednesday
    assert.equal(weekStartKey(new Date(2026, 9, 18, 23, 59, 59, 999)), '2026-10-12'); // Sunday, last ms
    assert.equal(weekStartKey(new Date(2026, 9, 19, 0, 0, 0)), '2026-10-19'); // next Monday
    assert.equal(weekStartKey(new Date(2026, 9, 11, 23, 59, 59)), '2026-10-05'); // previous Sunday
  });

  it('crosses month and year boundaries', () => {
    assert.equal(weekStartKey(new Date(2026, 10, 1, 9, 0)), '2026-10-26'); // Sun 1 Nov
    assert.equal(weekStartKey(new Date(2027, 0, 1, 9, 0)), '2026-12-28'); // Fri 1 Jan 2027
    assert.equal(weekStartKey(new Date(2024, 2, 1, 9, 0)), '2024-02-26'); // Fri 1 Mar, leap year
  });
});

describe('allocator', () => {
  it('returns the preferred agent while it has quota left', async () => {
    const alloc = createAllocator(config({ claude: 2, codex: 2 }), dataDir, { now: () => WED });
    const a = await alloc.allocate(req('claude'));
    assert.equal(a.agent, 'claude');
    assert.equal(a.preferred, 'claude');
    assert.equal(a.isFallback, false);
    assert.match(a.reason, /claude/);
  });

  it('persists usage per week in usage.json and reports it', async () => {
    const alloc = createAllocator(config({ claude: 5, codex: 7 }), dataDir, { now: () => WED });
    await alloc.recordUsage('claude', 'run-1');
    await alloc.recordUsage('claude', 'run-2');
    await alloc.recordUsage('codex', 'run-1');
    assert.deepEqual(await readUsage(), { '2026-10-12': { claude: 2, codex: 1 } });
    assert.deepEqual(await alloc.usage(), {
      claude: { used: 2, quota: 5, weekStart: '2026-10-12' },
      codex: { used: 1, quota: 7, weekStart: '2026-10-12' },
    });
    // A new allocator over the same data dir (server restart) sees the same counts.
    const restarted = createAllocator(config({ claude: 5, codex: 7 }), dataDir, { now: () => WED });
    assert.equal((await restarted.usage()).claude.used, 2);
  });

  it('falls back when the preferred agent exhausts its quota', async () => {
    const alloc = createAllocator(config({ claude: 2, codex: 2 }), dataDir, { now: () => WED });
    await alloc.recordUsage('claude', 'r');
    assert.equal((await alloc.allocate(req('claude'))).agent, 'claude'); // 1/2 used
    await alloc.recordUsage('claude', 'r');

    const a = await alloc.allocate(req('claude')); // 2/2 used
    assert.equal(a.agent, 'codex');
    assert.equal(a.preferred, 'claude');
    assert.equal(a.isFallback, true);
    assert.match(a.reason, /quota exceeded/);
    assert.match(a.reason, /fallback codex/);
  });

  it('uses the preferred agent anyway when the fallback is exhausted too', async () => {
    const alloc = createAllocator(config({ claude: 1, codex: 1 }), dataDir, { now: () => WED });
    await alloc.recordUsage('claude', 'r');
    await alloc.recordUsage('codex', 'r');
    const a = await alloc.allocate(req('claude'));
    assert.equal(a.agent, 'claude');
    assert.equal(a.isFallback, false);
    assert.match(a.reason, /quota exceeded/);
  });

  it('uses the preferred agent anyway when no fallback is configured', async () => {
    const alloc = createAllocator(config({ claude: 0, codex: 5 }, {}), dataDir, { now: () => WED });
    const a = await alloc.allocate(req('claude'));
    assert.equal(a.agent, 'claude');
    assert.equal(a.isFallback, false);
    assert.match(a.reason, /quota exceeded/);
    assert.match(a.reason, /no fallback/);
  });

  it('ignores a fallback that points at the preferred agent itself', async () => {
    const alloc = createAllocator(config({ claude: 0, codex: 5 }, { claude: 'claude' }), dataDir, { now: () => WED });
    const a = await alloc.allocate(req('claude'));
    assert.equal(a.agent, 'claude');
    assert.match(a.reason, /quota exceeded/);
  });

  it('starts counting from zero in a new week', async () => {
    let now = new Date(2026, 9, 18, 23, 59); // Sunday night
    const alloc = createAllocator(config({ claude: 1, codex: 1 }), dataDir, { now: () => now });
    await alloc.recordUsage('claude', 'r');
    assert.equal((await alloc.allocate(req('claude'))).agent, 'codex');

    now = new Date(2026, 9, 19, 0, 0); // Monday 00:00
    const a = await alloc.allocate(req('claude'));
    assert.equal(a.agent, 'claude');
    assert.equal(a.isFallback, false);
    assert.deepEqual((await alloc.usage()).claude, { used: 0, quota: 1, weekStart: '2026-10-19' });

    await alloc.recordUsage('claude', 'r');
    assert.deepEqual(await readUsage(), { '2026-10-12': { claude: 1 }, '2026-10-19': { claude: 1 } });
  });

  it('does not lose counts under concurrent recordUsage calls', async () => {
    const alloc = createAllocator(config({ claude: 100, codex: 100 }), dataDir, { now: () => WED });
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => alloc.recordUsage(i % 2 ? 'claude' : 'codex', `run-${i}`)),
    );
    const usage = await alloc.usage();
    assert.equal(usage.claude.used, 20);
    assert.equal(usage.codex.used, 20);
  });

  it('never throws for a known agent when usage.json is corrupt', async () => {
    await writeFile(path.join(dataDir, 'usage.json'), '{ truncated');
    const alloc = createAllocator(config({ claude: 1, codex: 1 }), dataDir, { now: () => WED });
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.equal((await alloc.allocate(req('codex'))).agent, 'codex');
      assert.equal((await alloc.usage()).codex.used, 0);
      await alloc.recordUsage('codex', 'r');
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(await readUsage(), { '2026-10-12': { codex: 1 } });
  });

  it('works with a data dir that does not exist yet', async () => {
    const nested = path.join(dataDir, 'not', 'yet');
    const alloc = createAllocator(config({ claude: 1, codex: 1 }), nested, { now: () => WED });
    assert.equal((await alloc.usage()).claude.used, 0);
    await alloc.recordUsage('claude', 'r');
    assert.equal((await alloc.usage()).claude.used, 1);
  });

  it('rejects an unknown agent', async () => {
    const alloc = createAllocator(config({ claude: 1, codex: 1 }), dataDir, { now: () => WED });
    await assert.rejects(alloc.allocate(req('gemini' as AgentId)), /Unknown agent/);
  });
});
