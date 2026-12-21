import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLegacyWorkload } from './legacy';
import { parseListing, type Process } from './processes.mjs';

async function step(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { stepDir: root, runId: path.basename(root), index: 1, startedAt: new Date().toISOString() };
}

test('only the matching run and whole step count, in either listing and across a move', async (t) => {
  const ref = await step(t);
  const dir = `/old path/${ref.runId}/steps/1`;
  const proc = (args: string, environment?: string): Process => ({ pid: 123, pgid: 89, ppid: 1, startedAt: 0, args, environment });
  const observe = (p: Process) => createLegacyWorkload(async () => [p]).observe(ref);
  for (const p of [proc(`tail ${dir}/log.txt`), proc('node', `WF_STEP_DIR=${dir} SECRET=hidden`), proc(`node WF_STEP_DIR=${dir}`)]) {
    const seen = await observe(p);
    assert.ok(seen.kind === 'alive' && seen.reason?.includes('123'));
    assert.doesNotMatch(JSON.stringify(seen), /SECRET|hidden/);
  }
  for (const p of [proc(`tail ${dir}0/log.txt`), proc('node', `WF_STEP_DIR=${dir}0`), proc('node', `WF_STEP_DIR=/other${ref.runId}/steps/1`)]) {
    assert.equal((await observe(p)).kind, 'dead');
  }
});

test('a tail is evidence, never a stop target', async (t) => {
  const ref = await step(t);
  const log = path.join(ref.stepDir, 'steps', '1', 'log.txt');
  await mkdir(path.dirname(log), { recursive: true });
  await writeFile(log, '');
  const tail = spawn('/usr/bin/tail', ['-f', log], { stdio: 'ignore' });
  t.after(() => { tail.kill(); });
  await once(tail, 'spawn');
  const seen = await createLegacyWorkload().stop({ ...ref, stepDir: path.dirname(log) }, true);
  assert.ok(seen.kind === 'alive' && seen.reason?.includes(String(tail.pid)));
  assert.ok(process.kill(tail.pid!, 0));
});

test('failed, partial, malformed and missing-self process lists cannot establish loss', async (t) => {
  const ref = await step(t);
  const row = (pid: number) => `${pid} 1 1 S Mon Jan  1 00:00:00 2024 node SECRET=hidden\n`;
  assert.equal(parseListing(row(process.pid)).size, 1);
  for (const text of [undefined, '', row(1), row(process.pid).trimEnd(), row(process.pid) + 'SECRET=hidden\n']) {
    const seen = await createLegacyWorkload(async () => {
      if (!text) throw new Error('ps timeout SECRET=hidden');
      return [...parseListing(text).values()];
    }).observe(ref);
    assert.equal(seen.kind, 'unknown');
    assert.doesNotMatch(JSON.stringify(seen), /SECRET|hidden/);
  }
});

test('a result published during the listings wins over absence and keeps its timestamp', async (t) => {
  const ref = await step(t);
  const file = path.join(ref.stepDir, 'exit');
  const observer = createLegacyWorkload(async () => { await writeFile(file, '137\n'); return []; });
  assert.deepEqual(await observer.observe(ref), { kind: 'completed', claimedAt: ref.startedAt, at: (await stat(file)).mtime.toISOString(), code: 137, stopped: false });
  for (const text of ['', '-1', '12abc', '1\n2', '256']) {
    await writeFile(file, text);
    assert.equal((await createLegacyWorkload(async () => []).observe(ref)).kind, 'unknown');
  }
});

test('a failed scan still collects a late exit and never certifies the absence of survivors', async (t) => {
  const ref = await step(t);
  const observer = createLegacyWorkload(async () => {
    await writeFile(path.join(ref.stepDir, 'exit'), '137\n');
    throw new Error('listing failed');
  });
  const seen = await observer.observe(ref);
  assert.ok(seen.kind === 'unknown' && !seen.noSurvivorsSeen);
  assert.equal(seen.ended?.code, 137);
});
