// Steps that were started before attempts had a supervisor, on real tmux servers: Rails still follows, stops and resumes them.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Run, Step } from '../shared/types';
import { createEngine, EngineError } from './engine';
import { createExecutor } from './executor';
import { singleQuote as shellSingleQuote } from './harness/shell';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createStore } from './store';
import { FakeBrokerClient, FakeWorkload } from './testing/fakes';

const smoke = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 20_000 };
const conflict = (err: unknown) => err instanceof EngineError && err.status === 409;

async function until(file: string) {
  for (let i = 0; i < 100 && !existsSync(file); i++) await delay(50);
  assert.ok(existsSync(file), `waiting for ${file}`);
}

/**
 * A run whose steps an older Rails started with the real executor, including timeout handling. Every tmux command goes to a private
 * test socket. What is started later has a supervisor: `started` says what that is.
 */
async function writerRun(t: TestContext, split = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'execution-'));
  const file = (name: string) => path.join(root, name);
  const bin = file('tmux-test');
  t.after(async () => {
    await writeFile(file('end'), '');
    for (const socket of ['rails-41100', 'rails-41101']) {
      spawnSync('tmux', ['-S', file(socket), 'kill-server']);
    }
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(bin, `#!/bin/bash
set -eu
unset TMUX TMUX_PANE
[[ "$1" = -L && "$2" = rails-4110[01] ]] || exit 101
root=${shellSingleQuote(root)}
socket=$2
shift 2
echo "$socket $1" >> "$root/trace"
if [[ $1 = has-session && -f "$root/fault" ]]; then
  n=$(cat "$root/fault")
  if (( n == 0 )); then exec sleep 5; fi
  echo $((n-1)) > "$root/fault"
fi
exec tmux -f /dev/null -S "$root/$socket" "$@"
`, { mode: 0o755 });

  const store = createStore(file('data'));
  const workload = new FakeWorkload();
  const executorOf = (port: number) => createExecutor({ socketName: `rails-${port}`, tmuxBin: bin, timeoutMs: 1000 });
  function boot(port: number) {
    return createEngine({
      store, workload, terminalSocket: `rails-${port}`, broker: new FakeBrokerClient(), harnesses: createHarnessAdapters(), scripts: createScriptRunner(),
      executor: executorOf(port), fsm: createFsm(),
      config: { port, tickMs: 1000, maxParallel: 4, maxStepsPerRun: 10, quotaAskAfterMs: 600_000, broker: { url: 'unused' } },
    });
  }
  const engine = boot(41100);
  const step = (id: string, script: string): Step => ({
    id, name: id, script, kind: script ? 'script' : 'split', position: { x: 0, y: 0 }, model: '', dispatch: '',
  });
  const writer = step('writer', 'echo $$ >> starts\nwhile [ ! -f end ]; do sleep 0.1; done\nexit 1');
  const steps = split ? [step('fork', ''), step('fail', 'exit 1'), writer] : [writer];
  const edges = split ? ['fail', 'writer'].map((to) => ({ id: to, from: 'fork', to, rule: { kind: 'always' as const } })) : [];
  const at = new Date().toISOString();
  await store.contexts.put({ id: 'ctx', name: 'test', cwd: root, text: '', createdAt: at, updatedAt: at });
  await store.workflows.put({
    id: 'wf', name: 'test', version: 1, initialStepId: steps[0].id, steps, edges, variables: [], createdAt: at, updatedAt: at,
  });
  const { id } = await engine.start({ workflowId: 'wf', contextId: 'ctx', request: '' });
  // Rails decides on the attempts and then dies: none of them is launched. What an older Rails did in its place follows.
  const { launch } = workload;
  let decided: Run | undefined;
  workload.launch = async () => {
    decided ??= structuredClone((await store.runs.get(id))!);
    return { kind: 'unknown', why: 'Rails died' };
  };
  await engine.tick();
  workload.launch = launch;
  assert.ok(decided);
  for (const rec of decided.history) {
    delete rec.attempt;
    if (rec.kind !== 'script') continue;
    const stepDir = store.stepDir(id, rec.index);
    await executorOf(41100).ensureSession(id, root);
    await executorOf(41100).runStep({
      runId: id, stepIndex: rec.index, stepName: rec.stepName, cwd: root, stepDir,
      command: await createScriptRunner().command({ promptFile: path.join(stepDir, 'prompt.md'), logFile: path.join(stepDir, 'log.txt'), lastMessageFile: path.join(stepDir, 'last.md'), cwd: root }, steps.find((s) => s.id === rec.stepId)!.script),
    });
  }
  await store.runs.put(decided);
  await until(file('starts'));
  if (split) await until(path.join(store.stepDir(id, 1), 'exit'));
  const get = async () => (await store.runs.get(id))!;
  return {
    id, engine, store, get, boot,
    started: () => workload.steps.map((s) => s.stepIndex),
    starts: () => readFile(file('starts'), 'utf8'),
    trace: () => readFile(file('trace'), 'utf8'),
    fault: (after: number) => writeFile(file('fault'), String(after)),
    restore: () => rm(file('fault')),
    finish: async () => {
      await writeFile(file('end'), '');
      await until(path.join(store.stepDir(id, 0), 'exit'));
    },
  };
}

test('a port change keeps monitoring, cleanup and retry on the original server', smoke, async (t) => {
  const h = await writerRun(t);
  const restarted = h.boot(41101);
  await restarted.tick();
  const running = await h.get();
  assert.equal(running.history[0].status, 'running');
  assert.equal(restarted.attachCommand(h.id, running.sessionNamespace), `tmux -L rails-41100 attach -t wf-${h.id}`);
  assert.equal((await h.trace()).match(/new-window/g)?.length, 1);
  await h.finish();
  await restarted.tick();
  const failed = await h.get();
  assert.equal(failed.status, 'failed');
  await restarted.resume(h.id, { expectedUpdatedAt: failed.updatedAt });
  await restarted.tick();
  assert.deepEqual([h.started(), (await h.get()).sessionNamespace], [[1], 'rails-41100'], 'the new attempt has a supervisor, on the same server');
  assert.equal((await h.trace()).match(/new-window/g)?.length, 1);
  assert.doesNotMatch(await h.trace(), /rails-41101/);
});

test('an older run with no saved server needs evidence of exit before adopting another server', smoke, async (t) => {
  const h = await writerRun(t);
  const old = await h.get();
  delete old.sessionNamespace;
  await h.store.runs.put(old);
  const restarted = h.boot(41101);
  await restarted.tick();
  assert.deepEqual(await h.get(), old);

  // An older engine may already have inferred 137 from an empty server on the new port.
  old.status = 'failed';
  old.error = 'step exited 137';
  Object.assign(old.history[0], { status: 'failed', exitCode: 137, finishedAt: old.updatedAt });
  await h.store.runs.put(old);
  const version = { expectedUpdatedAt: old.updatedAt };
  await assert.rejects(restarted.resume(h.id, version), conflict);
  assert.deepEqual(await h.get(), old);
  assert.equal((await h.trace()).match(/new-window/g)?.length, 1);

  await h.finish();
  await restarted.resume(h.id, version);
  assert.equal((await h.get()).sessionNamespace, 'rails-41101');
});

test('an older live run pins its server when Rails finds its session', smoke, async (t) => {
  const h = await writerRun(t);
  const old = await h.get();
  delete old.sessionNamespace;
  await h.store.runs.put(old);
  await h.engine.tick();
  assert.equal((await h.get()).sessionNamespace, 'rails-41100');
  await h.boot(41101).cancel(h.id);
  assert.match(await h.trace(), /rails-41100 kill-session/);
  assert.doesNotMatch(await h.trace(), /rails-41101/);
});

test('a probe timeout during sibling cleanup keeps the run going until the sibling is confirmed stopped', smoke, async (t) => {
  const h = await writerRun(t, true);
  await h.fault(1); // Confirm the writer once, then time out while trying to stop it.
  await h.engine.tick();
  const ending = await h.get();
  assert.deepEqual([ending.status, ending.ending?.kind, ending.ending?.reason, ending.history[2].status], ['running', 'failure', 'step exited 1', 'running']);
  await assert.rejects(h.engine.resume(h.id, { expectedUpdatedAt: ending.updatedAt }), conflict);
  await h.restore();
  await h.engine.tick();
  const failed = await h.get();
  assert.deepEqual([failed.status, failed.error, failed.history[2].error, failed.resumePoint?.pending.map((p) => p.stepId)],
    ['failed', 'step exited 1', 'run failed: step exited 1', ['fail', 'writer']]);
  assert.equal((await h.starts()).trim().split('\n').length, 1, 'the writer ran once');
});

test('a probe timeout during monitoring or Resume leaves the run unchanged', smoke, async (t) => {
  const h = await writerRun(t);
  const before = await h.get();
  await h.fault(0);
  await h.engine.tick();
  assert.deepEqual(await h.get(), before);
  await h.restore();
  await h.finish();
  await h.engine.tick();
  const failed = await h.get();
  await h.fault(0);
  await assert.rejects(h.engine.resume(h.id, { expectedUpdatedAt: failed.updatedAt }), conflict);
  assert.deepEqual(await h.get(), failed);
  await h.restore();
  await h.engine.resume(h.id, { expectedUpdatedAt: failed.updatedAt });
});
