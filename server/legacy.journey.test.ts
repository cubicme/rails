// An upgrade with the work already running. Use the old wrapper and the production script runner.
// Count the writer by the PID it writes, independently of Rails' process listings.
import express from 'express';
import { once } from 'node:events';
import { apiErrorHandler, createApi } from './api';
import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Run, Step } from '../shared/types';
import { createEngine, EngineError } from './engine';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createStore } from './store';
import { createTerminalRecords } from './terminal/records';
import { until } from './testing/contracts';
import { FakeBrokerClient, FakeWorkload } from './testing/fakes';
import { linesOf, privateTmux } from './testing/privateTmux';
import { commandScript } from './workload/script';
import { createSupervisedWorkload } from './workload/supervised';

const smoke = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 45_000 };
const conflict = (err: unknown) => err instanceof EngineError && err.status === 409;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function fixture(t: TestContext, moved = false, code = 137) {
  const stage = await privateTmux();
  const root = stage.dir;
  const starts = path.join(root, 'starts');
  const writers = () => linesOf(starts).map(Number).filter(alive);
  t.after(async () => {
    writeFileSync(path.join(root, 'end'), '');
    try { await until(() => !writers().length, 'writer cleanup'); } finally { await stage.close(); }
  });
  let store = createStore(path.join(root, moved ? 'before' : 'data'));
  const scripts = createScriptRunner();
  let skew = 0;
  const deps = { store, scripts, terminalSocket: stage.socket, broker: new FakeBrokerClient(), harnesses: createHarnessAdapters(),
    legacy: createLegacyWorkload(), fsm: createFsm(), now: () => Date.now() + skew,
    config: { port: 41100, tickMs: 1000, maxParallel: 4, maxStepsPerRun: 10, quotaAskAfterMs: 600_000, broker: { url: 'unused' } } };
  const engine = createEngine({ ...deps, workload: new FakeWorkload() });
  const at = new Date().toISOString();
  const task = `process.on("SIGHUP",()=>{});const fs=require("fs");fs.appendFileSync("starts", process.pid+"\\n");setInterval(()=>{if(fs.existsSync("end"))process.exit(${code})}, 50);setTimeout(()=>process.exit(99), 60000)`;
  const script = `"${process.execPath}" -e '${task}' > task.out 2>&1 &\nwait $!`;
  const writer: Step = { id: 'write', name: 'write', script, kind: 'script', position: { x: 0, y: 0 }, model: '', dispatch: '' };
  await store.contexts.put({ id: 'ctx', name: 'test', cwd: root, text: '', createdAt: at, updatedAt: at });
  await store.workflows.put({ id: 'wf', name: 'test', version: 1, initialStepId: writer.id, steps: [writer], edges: [], variables: [], createdAt: at, updatedAt: at });
  const { id } = await engine.start({ workflowId: 'wf', contextId: 'ctx', request: '' });
  await engine.tick();
  const get = async (): Promise<Run> => (await store.runs.get(id))!;
  const old = await get();
  delete old.history[0].attempt;
  await store.runs.put(old);
  const stepDir = store.stepDir(id, 0);
  const exit = path.join(stepDir, 'exit');
  const command = await scripts.command({ promptFile: path.join(stepDir, 'prompt.md'), logFile: path.join(stepDir, 'log.txt'), lastMessageFile: path.join(stepDir, 'last.md'), cwd: root }, script);
  const wrapper = path.join(stepDir, 'run.sh');
  writeFileSync(wrapper, commandScript({ cwd: root, command, env: { WF_RUN_ID: id, WF_STEP_INDEX: '0', WF_STEP_DIR: stepDir } }) + `echo $? > "${exit}"\n`);
  stage.tmux('new-session', '-d', '-s',`wf-${id}`, '-c', root);
  const group = Number(stage.tmux('new-window', '-d', '-P', '-F', '#{pane_pid}', 'bash', wrapper));
  await until(() => writers().length === 1, 'legacy writer');
  const [pid] = writers();
  if (moved) {
    renameSync(path.join(root, 'before'), path.join(root, 'data'));
    store = createStore(path.join(root, 'data'));
  }
  const upgraded = createEngine({ ...deps, store, terminalSocket: 'another-port', workload: createSupervisedWorkload({ host: stage.host, replacements: createTerminalRecords({ store }) }) });
  const tick = async () => { skew += 65_000; await upgraded.tick(); return get(); };
  return { old, id, store, restart: () => createEngine({ ...deps, store, workload: createSupervisedWorkload({ host: stage.host, replacements: createTerminalRecords({ store }) }) }), legacy: deps.legacy, exit, pid, writers, get, tick, upgraded, stage,
    finish: async () => { writeFileSync(path.join(root, 'end'), ''); await until(() => existsSync(exit), 'legacy exit'); },
    orphan: async () => {
      // The root, pipeline shells and tee die. Only WF_STEP_DIR still links the task to this step.
      const rows = spawnSync('/bin/ps', ['-axww', '-o', 'pid=, pgid=, command='], { encoding: 'utf8', maxBuffer: 1 << 27 });
      assert.equal(rows.status, 0);
      const wrappers = rows.stdout.split('\n').filter((line) => line.includes(stepDir + '/') && Number(line.trim().split(/\s+/)[1]) === group)
        .map((line) => Number(line.trim().split(/\s+/)[0]));
      assert.ok(wrappers.includes(group) && wrappers.length >= 3 && !wrappers.includes(pid));
      for (const p of wrappers) { try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
      await until(() => wrappers.every((p) => !alive(p)), 'wrapper death');
      assert.deepEqual(writers(), [pid]);
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * After the writer dies, Cancel may need more than one tick: its last stop scan can still answer "alive" after the
 * death and only reschedule the check. Every tick must show no live writer, one start and the same retry.
 */
async function cancelledAfterDeath(h: Fixture, retry?: unknown): Promise<Run> {
  for (let i = 0; i < 5; i++) {
    const run = await h.tick();
    const starts = linesOf(path.join(h.stage.dir, 'starts')).map(Number);
    assert.deepEqual([starts.length, starts.filter(alive)], [1, []]);
    if (retry) assert.deepEqual(run.history[1], retry);
    if (run.status !== 'running') {
      assert.equal(run.status, 'cancelled');
      return run;
    }
    await sleep(100);
  }
  assert.fail('Cancel did not finish within 5 ticks after the writer ended');
}

test('a missing socket and a new port cannot end a legacy writer, and real 137 retains its time', smoke, async (t) => {
  const h = await fixture(t);
  h.stage.serverPid();
  renameSync(h.stage.socketPath, h.stage.socketPath + '.away');
  const live = await h.tick();
  assert.equal(live.status, 'running');
  assert.equal(live.history[0].attempt?.host, 'legacy');
  await assert.rejects(h.upgraded.resume(h.id), conflict);
  assert.deepEqual(h.writers(), [h.pid]);
  await h.finish();
  const failed = await h.tick();
  assert.deepEqual([failed.status, failed.history[0].exitCode, failed.history[0].finishedAt], ['failed', 137, statSync(h.exit).mtime.toISOString()]);
});

test('a marker-only writer under a moved root blocks Resume, confirmation and Cancel until it ends', smoke, async (t) => {
  const h = await fixture(t, true);
  await h.orphan();
  const live = await h.tick();
  assert.equal(live.status, 'running');
  await assert.rejects(h.upgraded.resume(h.id), (err) => conflict(err) && String(err).includes(String(h.pid)));
  await assert.rejects(h.upgraded.confirmEnded(h.id, 0, { attemptId: live.history[0].attempt!.id, expectedUpdatedAt: live.updatedAt }), conflict);
  const stopping = await h.upgraded.cancel(h.id);
  assert.deepEqual([stopping.status, stopping.ending?.kind, h.writers()], ['running', 'cancel', [h.pid]]);
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'writer death');
  await cancelledAfterDeath(h);
});

test('an old inferred 137 needs fresh evidence and concurrent Resume launches just one replacement', smoke, async (t) => {
  const h = await fixture(t);
  await h.orphan();
  const failed = h.old;
  failed.status = 'failed';
  failed.error = 'step exited 137';
  Object.assign(failed.history[0], { status: 'failed', exitCode: 137, finishedAt: failed.updatedAt });
  await h.store.runs.put(failed);
  const resume = () => h.upgraded.resume(h.id, { expectedUpdatedAt: failed.updatedAt });
  await assert.rejects(resume(), (err) => conflict(err) && String(err).includes(String(h.pid)));
  assert.deepEqual(await h.get(), failed);
  assert.deepEqual(h.writers(), [h.pid]);
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'writer death');
  const answers = await Promise.allSettled([resume(), resume()]);
  assert.equal(answers.filter((a) => a.status === 'fulfilled').length, 1);
  assert.ok(answers.some((a) => a.status === 'rejected' && conflict(a.reason)));
  const run = await h.tick();
  assert.equal(run.history[0].exitCode, undefined);
  assert.equal(run.history[1].attempt?.host, 'supervised');
  await until(() => h.writers().length > 0, 'replacement');
  assert.equal(h.writers().length, 1);
  assert.equal(linesOf(path.join(h.stage.dir, 'starts')).length, 2);
});

test('Cancel stops the private run.sh tree even on a different port and leaves the session for inspection', smoke, async (t) => {
  const h = await fixture(t);
  const run = await h.upgraded.cancel(h.id);
  assert.deepEqual([run.status, h.writers(), await h.stage.names()], ['cancelled', [], [`wf-${h.id}`]]);
});

test('confirmed legacy loss is reported without a code and requires explicit Resume', smoke, async (t) => {
  const h = await fixture(t);
  await h.orphan();
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'writer death');
  const lost = await h.tick();
  assert.deepEqual([lost.status, lost.history[0].exitCode, h.writers()], ['failed', undefined, []]);
  assert.match(lost.error!, /where Rails cannot see it/);
  assert.equal((await h.tick()).history.length, 1);
  await h.upgraded.resume(h.id, { expectedUpdatedAt: lost.updatedAt });
  await h.tick();
  await until(() => h.writers().length === 1, 'one replacement');
  assert.equal((await h.get()).history.length, 2);
});

test('a late success after inferred 137 advances the saved work without replaying it', smoke, async (t) => {
  const h = await fixture(t, false, 0);
  const failed = h.old;
  failed.status = 'failed';
  failed.error = 'step exited 137';
  Object.assign(failed.history[0], { status: 'failed', exitCode: 137, finishedAt: failed.updatedAt });
  await h.store.runs.put(failed);
  await h.finish();
  await h.upgraded.resume(h.id, { expectedUpdatedAt: failed.updatedAt });
  const run = await h.tick();
  assert.deepEqual([run.status, run.history.length, run.history[0].status, run.history[0].exitCode], ['done', 1, 'succeeded', 0]);
});

test('confirm-ended checks the displayed version, current identity and fresh evidence through HTTP', smoke, async (t) => {
  const h = await fixture(t);
  const app = express().use(express.json()).use(createApi({ store: h.store, broker: new FakeBrokerClient(), runs: h.upgraded })).use(apiErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const post = (input: object) => fetch(`http://127.0.0.1:${address.port}/runs/${h.id}/steps/0/confirm-ended`, {
    method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' },
  });
  await h.orphan();
  const observe = h.legacy.observe;
  h.legacy.observe = async () => ({ kind: 'unknown', reason: 'ps failed' });
  const run = await h.tick();
  assert.equal(run.history[0].attempt?.knowledge.kind, 'unknown');
  const input = { attemptId: run.history[0].attempt!.id, expectedUpdatedAt: run.updatedAt };
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ ...input, attemptId: 'other' })).status, 409);
  assert.equal((await post({ ...input, expectedUpdatedAt: 'older' })).status, 409);
  assert.equal((await post(input)).status, 409, 'a failed fresh listing is no clearance');
  h.legacy.observe = observe;
  const live = await post(input);
  assert.equal(live.status, 409);
  assert.match(await live.text(), new RegExp(String(h.pid)));
  assert.deepEqual(h.writers(), [h.pid]);
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'writer death');
  writeFileSync(h.exit, 'incomplete');
  const current = await h.tick();
  const confirm = { ...input, expectedUpdatedAt: current.updatedAt };
  const reply = await post(confirm);
  assert.equal(reply.status, 200);
  const result = await reply.json() as Run;
  assert.deepEqual(result, await h.get());
  const lifecycle = result.history[0].attempt!.lifecycle;
  assert.ok(lifecycle.kind === 'ended');
  assert.deepEqual(lifecycle.end, { kind: 'lost', evidence: 'operator' });
  assert.equal(result.status, 'failed');
  assert.equal((await post(confirm)).status, 409);

  const restarted = h.restart();
  const resume = () => restarted.resume(h.id, { expectedUpdatedAt: result.updatedAt });
  await assert.rejects(restarted.resume(h.id, { expectedUpdatedAt: current.updatedAt }), conflict);
  h.legacy.observe = async () => ({ kind: 'unknown', reason: 'ps failed' });
  await assert.rejects(resume(), /ps failed/);
  h.legacy.observe = async () => ({ kind: 'alive', claimedAt: result.history[0].startedAt, orphaned: false, reason: 'survivor' });
  await assert.rejects(resume(), /survivor/);
  assert.deepEqual(await h.get(), result);

  h.legacy.observe = observe;
  writeFileSync(h.exit, '0');
  const repaired = await resume();
  assert.deepEqual([repaired.pending, repaired.history[0].exitCode, repaired.history[0].finishedAt], [[], 0, statSync(h.exit).mtime.toISOString()]);
  await restarted.tick();
  assert.equal((await h.get()).status, 'done');
  assert.deepEqual(linesOf(path.join(h.stage.dir, 'starts')), [String(h.pid)]);
});

for (const end of ['loss', 'success', 'cancel']) {
  test(`upgrading after the old Resume save reconciles the writer once before ${end}`, smoke, async (t) => {
    const h = await fixture(t, false, 0);
    Object.assign(h.old.history[0], { status: 'failed', exitCode: 137, finishedAt: h.old.updatedAt });
    h.old.pending = [{ stepId: 'write', retry: { kind: 'fresh', stepIndex: 0 } }];
    await h.store.runs.put(h.old);
    if (end !== 'success') await h.orphan();
    const seen: unknown[] = [];
    const stop = h.legacy.stop;
    h.legacy.stop = async (...args) => {
      const saved = await h.get();
      seen.push([saved.ending?.kind, saved.history[0].attempt?.intent.kind, saved.pending[0]?.retry?.stepIndex]);
      return stop(...args);
    };
    const held = end === 'cancel' ? await h.upgraded.cancel(h.id) : await h.tick();
    assert.deepEqual([held.status, held.history.length, held.history[0].status, h.writers()], ['running', 1, 'running', [h.pid]]);
    assert.equal(held.history[0].attempt?.host, 'legacy');
    if (end === 'cancel') assert.deepEqual(seen[0], ['cancel', 'stop', 0]);
    if (end === 'success') await h.finish();
    else process.kill(h.pid, 'SIGKILL');
    await until(() => !alive(h.pid), 'old writer death');
    const done = end === 'cancel' ? await cancelledAfterDeath(h) : await h.tick();
    assert.deepEqual(done.pending, []);
    if (end === 'loss') {
      assert.equal(done.history[1].attempt?.host, 'supervised');
      await until(() => h.writers().length === 1, 'one replacement after clearance');
    } else {
      assert.equal(done.status, end === 'cancel' ? 'cancelled' : 'done');
      if (end === 'success') assert.deepEqual([done.history[0].exitCode, done.history[0].finishedAt], [0, statSync(h.exit).mtime.toISOString()]);
    }
    const count = end === 'loss' ? 2 : 1;
    assert.equal((await h.tick()).history.length, count);
    assert.equal(linesOf(path.join(h.stage.dir, 'starts')).length, count);
  });
}

for (const repair of ['never', 'before confirmation', 'before Resume']) {
  test(`failed legacy confirmation through HTTP, exit repaired ${repair}`, smoke, async (t) => {
    const h = await fixture(t);
    await h.orphan();
    const failed = h.old;
    failed.status = 'failed';
    failed.error = 'step exited 137';
    Object.assign(failed.history[0], { status: 'failed', exitCode: 137, finishedAt: failed.updatedAt });
    if (repair !== 'never') failed.resumePoint = { pending: [{ stepId: 'write', retry: { kind: 'fresh', stepIndex: 0 } }], joins: {}, reopen: [] };
    await h.store.runs.put(failed);
    writeFileSync(h.exit, 'incomplete');
    async function api() {
      const runs = h.restart();
      const app = express().use(express.json()).use(createApi({ store: h.store, broker: new FakeBrokerClient(), runs })).use(apiErrorHandler);
      const server = app.listen(0, '127.0.0.1');
      t.after(() => { server.closeAllConnections(); server.close(); });
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/runs/${h.id}`;
      const post = (path: string, input: object) => fetch(url + path, {
        method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' },
      });
      return {
        read: async () => (await fetch(url)).json() as Promise<Run & { confirmations?: { index: number; attemptId: string }[] }>,
        confirm: (input: object) => post('/steps/0/confirm-ended', input),
        resume: (expectedUpdatedAt: string) => post('/resume', { expectedUpdatedAt }),
      };
    }
    const first = await api();
    const shown = await first.read();
    const target = shown.confirmations?.[0];
    assert.ok(target?.attemptId && target.index === 0);
    const input = { expectedUpdatedAt: shown.updatedAt, attemptId: target.attemptId };
    assert.equal((await first.confirm({ ...input, attemptId: 'other' })).status, 409);
    assert.equal((await first.confirm({ ...input, expectedUpdatedAt: 'stale' })).status, 409);
    const live = await first.confirm(input);
    assert.equal(live.status, 409);
    assert.match(await live.text(), new RegExp(String(h.pid)));
    process.kill(h.pid, 'SIGKILL');
    await until(() => !alive(h.pid), 'writer death');
    const look = h.legacy.observe;
    h.legacy.observe = async () => ({ kind: 'unknown', reason: 'ps failed' });
    assert.equal((await first.confirm(input)).status, 409);
    h.legacy.observe = look;
    const refused = await first.resume(shown.updatedAt);
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /legacy exit/);
    assert.deepEqual(await h.get(), failed);
    const second = await api();
    assert.deepEqual((await second.read()).confirmations, shown.confirmations);
    if (repair === 'before confirmation') writeFileSync(h.exit, '0');
    const reply = await second.confirm(input);
    assert.equal(reply.status, 200);
    const saved = await h.get();
    assert.deepEqual(await reply.json(), saved);
    assert.deepEqual([saved.status, saved.pending, saved.history[0].attempt?.lifecycle.kind], ['failed', [], 'ended']);
    assert.notEqual(saved.updatedAt, shown.updatedAt);
    assert.equal((await second.confirm({ ...input, expectedUpdatedAt: saved.updatedAt })).status, 409);
    if (repair === 'before Resume') writeFileSync(h.exit, '0');
    const third = await api();
    assert.equal((await third.resume(shown.updatedAt)).status, 409);
    assert.equal((await third.resume(saved.updatedAt)).status, 200);
    const result = await h.get();
    if (repair === 'never') {
      assert.equal(result.pending.length, 1);
      assert.equal(result.history[0].exitCode, undefined);
    } else {
      assert.deepEqual([result.pending, result.history[0].exitCode, result.history[0].finishedAt], [[], 0, statSync(h.exit).mtime.toISOString()]);
      assert.equal((await h.tick()).status, 'done');
    }
    assert.equal(linesOf(path.join(h.stage.dir, 'starts')).length, 1);
  });
}

test('Cancel before the first tick waits for a marker-only writer behind a failed legacy retry', smoke, async (t) => {
  const h = await fixture(t);
  await h.orphan();
  const original = h.old.history[0];
  Object.assign(original, { status: 'failed', exitCode: 137, finishedAt: h.old.updatedAt });
  const retry = { ...original, index: 1, exitCode: 1, retry: { kind: 'fresh' as const, of: 0, resumed: false } };
  h.old.history.push(retry);
  h.old.pending = [{ stepId: 'write', retry: { kind: 'fresh', stepIndex: 1 } }];
  await h.store.runs.put(h.old);
  const seen: unknown[] = [];
  const stop = h.legacy.stop;
  h.legacy.stop = async (...args) => {
    const saved = await h.get();
    seen.push([saved.ending?.kind, saved.history[0].attempt?.intent.kind, saved.pending[0]?.retry?.stepIndex]);
    return stop(...args);
  };
  const held = await h.upgraded.cancel(h.id);
  assert.deepEqual([held.status, h.writers(), seen[0]], ['running', [h.pid], ['cancel', 'stop', 1]]);
  assert.deepEqual(held.history[1], retry);
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'old writer death');
  const done = await cancelledAfterDeath(h, retry);
  assert.deepEqual([done.history.length, done.pending], [2, []]);
});
