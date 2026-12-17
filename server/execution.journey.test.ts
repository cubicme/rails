// What an owner sees of steps that run while Rails, its terminal server or the socket between them comes and goes: the real engine, store,
// supervisor and Claude wrapper with its Stop hook, on private tmux servers. Only `claude` and the broker are stubs. Whether work runs is
// asked of the work itself, by the PIDs that it wrote.

import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Run, Step } from '../shared/types';
import { createEngine, EngineError } from './engine';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createStore } from './store';
import { until } from './testing/contracts';
import { FakeBrokerClient } from './testing/fakes';
import { linesOf, privateTmux } from './testing/privateTmux';
import { attemptDir } from './workload/attemptFiles';
import { createSupervisedWorkload } from './workload/supervised';

const { claude } = JSON.parse(readFileSync(fileURLToPath(new URL('../broker.json', import.meta.url)), 'utf8')).harnesses;
const options = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 90_000 };
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const conflict = (err: unknown) => err instanceof EngineError && err.status === 409;

/** Works until `go.<step>` exists, ends its turn as the real one does, then waits at its prompt for /exit. Ends by itself after a minute. */
const CLAUDE = String.raw`#!/bin/bash
name=$(sed -n 's/^do //p' <<< "${'$'}{@: -1}" | head -1)
echo $$ >> "$STAGE/starts.$name"
[ -t 0 ] && echo tty > "$STAGE/stdin.$name"
printf '%s\0' "$@" > "$STAGE/argv.$name"
[ -e "$STAGE/crash.$name" ] && exit 0
settings=; prev=; for a in "$@"; do [ "$prev" = --settings ] && settings=$a; prev=$a; done
for ((n = 0; n < 1200; n++)); do [ -e "$STAGE/go.$name" ] && break; sleep .05; done
echo '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"text","text":"from the transcript"}]}}' > "$STAGE/transcript"
"$NODE" -e 'const [, f, t] = process.argv; const cmd = JSON.parse(require("fs").readFileSync(f, "utf8")).hooks.Stop[0].hooks[0].command;
  require("child_process").execSync(cmd, { stdio: ["pipe", "inherit", "inherit"], input: JSON.stringify({ last_assistant_message: "DONE", transcript_path: t, session_id: "s-1" }) })' "$settings" "$STAGE/transcript"
while read -r -t 60 line; do echo "$line" >> "$STAGE/typed.$name"; [ "$line" = /exit ] && exit 0; done
exit 9
`;

async function stage(t: TestContext) {
  const tmux = await privateTmux();
  t.after(() => tmux.close());
  const file = (name: string) => path.join(tmux.dir, name);
  const stubs = file('stubs');
  mkdirSync(stubs);
  mkdirSync(file('repo'));
  writeFileSync(path.join(stubs, 'claude'), CLAUDE, { mode: 0o755 });
  Object.assign(tmux.env, { PATH: `${stubs}:${tmux.env.PATH}`, STAGE: tmux.dir, NODE: process.execPath, CLAUDE_STEP_EXIT_DELAY_MS: '100' });
  const store = createStore(file('data'));
  const broker = new FakeBrokerClient();
  const requestRunner = broker.requestRunner.bind(broker);
  broker.requestRunner = async (request) => {
    const answer = await requestRunner(request);
    if (answer.kind === 'runner') Object.assign(answer.runner, { driver: 'interactive', modelArgs: "--model 'haiku'", env: {}, command: { run: claude.drivers.interactive.command, resume: claude.drivers.interactive.resume } });
    return answer;
  };
  const config = { port: 0, tickMs: 1000, broker: { url: 'unused' }, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 };
  let skew = 0;
  /** As after a restart: what was not saved is gone. */
  const boot = () => {
    const now = () => Date.now() + skew;
    const host = tmux.another({ timeoutMs: 1500 });
    return createEngine({
      store, broker, fsm: createFsm(), harnesses: createHarnessAdapters(), scripts: createScriptRunner(), config, now,
      workload: createSupervisedWorkload({ host, now }), terminalSocket: tmux.socket, legacy: createLegacyWorkload(),
    });
  };
  const at = new Date().toISOString();
  await store.contexts.put({ id: 'ctx', name: 'ctx', cwd: file('repo'), text: '', createdAt: at, updatedAt: at });
  const s = {
    tmux, store, file, boot, broker, engine: boot(),
    /** Passes the time that Rails waits before it looks again. */
    skip: (ms: number) => { skew += ms; },
    async start(steps: Step[], edges: [string, string][] = []): Promise<string> {
      const id = `wf-${steps.map((x) => x.id).join('-')}`;
      await store.workflows.put({ id, name: id, version: 1, initialStepId: steps[0].id, variables: [], steps, createdAt: at, updatedAt: at,
        edges: edges.map(([from, to]) => ({ id: `${from}-${to}`, from, to, rule: { kind: 'always' } })) });
      return (await s.engine.start({ workflowId: id, contextId: 'ctx', request: '' })).id;
    },
    run: async (id: string): Promise<Run> => (await store.runs.get(id))!,
    pids: (name: string) => linesOf(file(`starts.${name}`)).map(Number),
    writers: (name: string) => s.pids(name).filter(isAlive).length,
    go: (name: string) => writeFileSync(file(`go.${name}`), ''),
    /** Ticks until it holds. */
    reach: async (id: string, holds: (run: Run) => boolean, what: string): Promise<Run> => {
      let run!: Run;
      await until(async () => { await s.engine.tick(); run = await s.run(id); return holds(run); }, what);
      return run;
    },
    attemptFile: async (id: string, index: number, name: string) => path.join(attemptDir({ stepDir: store.stepDir(id, index), attemptId: (await s.run(id)).history[index].attempt!.id }), name),
    async delivery(id: string, index = 0) {
      const saved = await s.attemptFile(id, index, 'close-delivery.json');
      return existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')) : undefined;
    },
    move: (to: 'away' | 'back') => (to === 'away' ? renameSync(tmux.socketPath, `${tmux.socketPath}.away`) : renameSync(`${tmux.socketPath}.away`, tmux.socketPath)),
  };
  return s;
}
type Stage = Awaited<ReturnType<typeof stage>>;

const position = { x: 0, y: 0 };
const agent = (id: string): Step => ({ id, name: id, kind: 'agent', model: 'opus', dispatch: `do ${id}`, script: '', position });
/** Works until `go.<id>` exists and then exits with what that says, or 0. Ends by itself after a minute. */
const script = (id: string, code = 0): Step => ({ id, name: id, kind: 'script', model: '', dispatch: '', position,
  script: `echo $$ >> "$STAGE/starts.${id}"\nfor ((n = 0; n < 1200; n++)); do [ -e "$STAGE/go.${id}" ] && exit ${code}; sleep .05; done\nexit 98` });
const split: Step = { id: 'split', name: 'split', kind: 'split', model: '', dispatch: '', script: '', position };
const journey = (what: string, run: (s: Stage) => Promise<void>) => void test(what, options, async (t) => run(await stage(t)));
const over = (run: Run) => ['done', 'failed', 'cancelled'].includes(run.status);

async function working(s: Stage, name: string): Promise<string> {
  const id = await s.start([agent(name)]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers(name) === 1, 'the agent works');
  return id;
}
async function assertFinished(s: Stage, id: string, name: string): Promise<void> {
  const r = await s.reach(id, over, 'the step ends');
  assert.deepEqual([r.status, r.history[0].exitCode, r.error, r.history.length], ['done', 0, undefined, 1]);
  assert.equal(await readFile(path.join(s.store.artifactsDir(id), `0-${name}.md`), 'utf8'), 'DONE');
  assert.match(await readFile(path.join(s.store.stepDir(id, 0), 'log.txt'), 'utf8'), /from the transcript/);
  assert.equal(await readFile(path.join(s.store.stepDir(id, 0), 'session'), 'utf8'), 's-1');
  assert.deepEqual([linesOf(s.file(`stdin.${name}`)), s.pids(name).length, linesOf(s.file(`typed.${name}`))], [['tty'], 1, ['/exit']]);
}

journey('S1-F2: the socket of the server is renamed under a running step: it stays running, nothing starts beside it, and its exit is applied', async (s) => {
  const id = await s.start([script('w', 7)]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('w') === 1, 'the step works');
  s.move('away');
  s.engine = s.boot();
  for (let n = 0; n < 3; n++) { await s.engine.tick(); s.skip(60_000); }
  let r = await s.run(id);
  assert.deepEqual([r.status, r.history[0].status, r.history.length], ['running', 'running', 1]);
  await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
  await s.engine.tick();
  assert.deepEqual([s.pids('w').length, s.writers('w')], [1, 1], 'one process does the work');
  s.go('w');
  r = await s.reach(id, over, 'its exit is seen without any terminal');
  assert.deepEqual([r.status, r.error, r.history[0].exitCode], ['failed', 'step exited 7', 7]);
  assert.equal(r.history[0].startedAt, r.history[0].attempt?.lifecycle.kind === 'ended' ? r.history[0].attempt.lifecycle.claimedAt : '', 'it worked from its claim on');
  assert.equal((await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt })).status, 'running', 'now a fresh attempt is safe');
  s.move('back');
});

journey('an interactive agent ends its turn: Rails types /exit in its terminal, and its real exit with its message is the result', async (s) => {
  const id = await working(s, 'a');
  s.go('a');
  await assertFinished(s, id, 'a');
  const argv = readFileSync(s.file('argv.a'), 'utf8').split('\0').slice(0, -1);
  assert.deepEqual(argv.slice(0, 3), ['--model', 'haiku', '--settings']);
  assert.match(argv[4], /^do a$/m);
  assert.match(s.tmux.tmux('list-windows', '-t', `=wf-${id}`, '-F', '#{window_name} #{pane_dead}'), /^0-a 1$/m, 'the window stays for a look at it');
});

journey('an agent that is gone without ending its turn fails, instead of passing without a message', async (s) => {
  writeFileSync(s.file('crash.a'), '');
  const id = await s.start([agent('a')]);
  const r = await s.reach(id, over, 'the step ends');
  assert.deepEqual([r.status, r.history[0].exitCode, existsSync(path.join(s.store.stepDir(id, 0), 'last.md'))], ['failed', 1, false]);
  assert.deepEqual([await s.delivery(id), existsSync(path.join(s.store.stepDir(id, 0), 'session'))], [undefined, false]);
});

journey('the terminal server is frozen when the turn ends: the agent is closed after the thaw', async (s) => {
  const id = await working(s, 'a');
  await s.tmux.freeze();
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.reason !== undefined; }, 'the wait to be saved');
  const r = await s.run(id);
  assert.deepEqual([r.status, s.writers('a')], ['running', 1]);
  await s.tmux.thaw();
  s.skip(120_000);
  await assertFinished(s, id, 'a');
});

journey('the socket is gone when the turn ends: the reason and what helps are saved, and after a restart and a repair the agent is closed by itself', async (s) => {
  const id = await working(s, 'a');
  s.move('away');
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.reason !== undefined; }, 'the wait to be saved');
  const wait = await s.delivery(id), r = await s.run(id);
  assert.deepEqual([wait.state, wait.action, r.status, r.history[0].attempt?.knowledge, s.writers('a')], ['waiting', 'repair', 'running', { kind: 'known' }, 1], 'the step is known to be alive');
  assert.match(wait.reason, /^The agent finished its turn and waits to be closed, but its terminal cannot be reached: /);
  assert.ok(Date.parse(wait.nextTryAt) > Date.parse(wait.since));
  s.engine = s.boot();
  s.skip(5_000);
  await s.engine.tick();
  assert.deepEqual([(await s.delivery(id)).state, s.writers('a')], ['waiting', 1]);
  s.move('back');
  s.skip(120_000);
  await assertFinished(s, id, 'a');
});

journey('R7: another server replaced the terminal: it gets no input, the turn is kept, Resume is refused, and Cancel waits for the confirmed end', async (s) => {
  const id = await working(s, 'a');
  await s.tmux.replace();
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.state === 'refused'; }, 'the close to be refused');
  const refused = await s.delivery(id);
  assert.deepEqual([refused.action, refused.nextTryAt], ['cancel', undefined]);
  s.engine = s.boot();
  for (let n = 0; n < 3; n++) { s.skip(60_000); await s.engine.tick(); }
  await sleep(300);
  assert.deepEqual([await s.tmux.strayKeys(), linesOf(s.file('typed.a')), s.writers('a')], [[], [], 1], 'nobody got the keys');
  assert.equal(await readFile(path.join(s.store.stepDir(id, 0), 'last.md'), 'utf8'), 'DONE');
  let r = await s.run(id);
  assert.deepEqual([r.status, r.history[0].status], ['running', 'running'], 'a message is no end');
  await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
  assert.equal(s.pids('a').length, 1);

  const cancelled = s.engine.cancel(id);
  await until(async () => (await s.run(id)).ending !== undefined || over(await s.run(id)), 'the cancel to be saved');
  await cancelled;
  r = await s.reach(id, over, 'the agent to be stopped');
  assert.deepEqual([r.status, r.history[0].error, s.writers('a')], ['cancelled', 'cancelled', 0]);
  await assert.rejects(s.engine.resume(id), conflict);
  assert.deepEqual(await s.tmux.strayKeys(), []);
});

journey('S2-3: the server freezes while a step is launched: other runs go on, Cancel ends that run, and nothing starts after the thaw', async (s) => {
  const b = await s.start([script('b')]);
  await s.reach(b, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running', 'B works');
  await s.tmux.freeze();
  const a = await s.start([script('a')]);
  const launching = s.engine.tick();
  s.go('b');
  await until(async () => { void s.engine.tick(); return (await s.run(b)).status === 'done'; }, 'B to finish while the launch of A hangs');
  const cancelled = await s.engine.cancel(a);
  assert.ok(cancelled.status === 'cancelled' || cancelled.ending?.kind === 'cancel');
  await launching;
  const r = await s.reach(a, over, 'A to end while the server is still frozen');
  assert.deepEqual([r.status, r.history[0].error], ['cancelled', 'cancelled']);
  await s.tmux.thaw();
  for (let n = 0; n < 5; n++) { await sleep(300); await s.engine.tick(); }
  assert.deepEqual(s.pids('a'), [], 'the launch that arrives late starts nothing');
});

journey('a sibling fails: the other step is stopped, and the run has failed only once its process is gone', async (s) => {
  const id = await s.start([split, script('bad', 3), script('w')], [['split', 'bad'], ['split', 'w']]);
  await s.reach(id, () => s.writers('bad') === 1 && s.writers('w') === 1, 'both work');
  s.go('bad');
  const put = s.store.runs.put.bind(s.store.runs);
  const aliveWhenFailed: number[] = [];
  s.store.runs.put = async (run) => { if (run.id === id && run.status === 'failed') aliveWhenFailed.push(s.writers('w')); return put(run); };
  const r = await s.reach(id, over, 'the run to end');
  assert.deepEqual([r.status, r.error, r.history[2].error, aliveWhenFailed], ['failed', 'step exited 3', 'run failed: step exited 3', [0]]);
  assert.deepEqual(r.resumePoint?.pending.map((p) => p.stepId), ['bad', 'w']);
});

journey('a worker that is killed from outside is lost, without an exit code, and Resume starts a fresh attempt', async (s) => {
  const id = await s.start([script('w')]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('w') === 1, 'the step works');
  const claim = JSON.parse(await readFile(await s.attemptFile(id, 0, 'claim.json'), 'utf8'));
  process.kill(claim.pid, 'SIGKILL');
  process.kill(-claim.pid, 'SIGKILL');
  await until(() => s.writers('w') === 0, 'the worker to die');
  const r = await s.reach(id, over, 'the loss to be seen');
  assert.deepEqual([r.status, r.history[0].exitCode], ['failed', undefined]);
  assert.match(r.error ?? '', /^lost: /);
  s.go('w');
  await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
  assert.equal((await s.reach(id, over, 'the fresh attempt to end')).status, 'done');
  assert.equal(s.pids('w').length, 2);
});
