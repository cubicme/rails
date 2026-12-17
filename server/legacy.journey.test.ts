// An upgrade with the work already running. Use the old wrapper and the production script runner.
// Count the writer by the PID it writes, independently of Rails' process listings.
import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Run, Step } from '../shared/types';
import { createEngine, EngineError } from './engine';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createStore } from './store';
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
  const upgraded = createEngine({ ...deps, store, terminalSocket: 'another-port', workload: createSupervisedWorkload({ host: stage.host }) });
  const tick = async () => { skew += 65_000; await upgraded.tick(); return get(); };
  return { old, id, store, exit, pid, writers, get, tick, upgraded, stage,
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

test('a marker-only writer under a moved root blocks Resume and Cancel until it ends', smoke, async (t) => {
  const h = await fixture(t, true);
  await h.orphan();
  const live = await h.tick();
  assert.equal(live.status, 'running');
  await assert.rejects(h.upgraded.resume(h.id), (err) => conflict(err) && String(err).includes(String(h.pid)));
  const stopping = await h.upgraded.cancel(h.id);
  assert.deepEqual([stopping.status, stopping.ending?.kind, h.writers()], ['running', 'cancel', [h.pid]]);
  process.kill(h.pid, 'SIGKILL');
  await until(() => !alive(h.pid), 'writer death');
  assert.equal((await h.tick()).status, 'cancelled');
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
