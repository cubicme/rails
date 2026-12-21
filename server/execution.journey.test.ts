// What an owner sees of steps that run while Rails, its terminal server or the socket between them comes and goes: the real engine, store,
// supervisor and Claude wrapper with its Stop hook, on private tmux servers. Only `claude` and the broker are stubs. Whether work runs is
// asked of the work itself, by the PIDs that it wrote.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Run, Step } from '../shared/types';
import { toRunSummary, toRunView } from './api';
import { EngineError } from './engine';
import type { WorkloadPort } from './interfaces';
import { until } from './testing/contracts';
import { agent, assertFinished, journey, over, script, split, working, type Stage } from './testing/journey';
import { linesOf } from './testing/privateTmux';

const conflict = (err: unknown) => err instanceof EngineError && err.status === 409;
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const recordOf = (r: Run, stepId: string) => r.history.find((x) => x.stepId === stepId)!;
const supervisorOf = async (s: Stage, id: string, index: number): Promise<number> => JSON.parse(await readFile(await s.attemptFile(id, index, 'claim.json'), 'utf8')).pid;
/** A boot session name that is valid, and not this one. */
const ANOTHER_BOOT = '00000000-1111-2222-3333-444444444444';

/** A Rails that dies once `after` says so of a call to its runs or its work that went through. From then on nothing that it does reaches either. */
function mortal(s: Stage, after: (call: string, args: unknown[]) => boolean) {
  const life = { dead: false };
  const guard = <T extends object>(port: T, name: string, calls: string[]): T => new Proxy(port, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof key !== 'string' || !calls.includes(key) || typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        if (life.dead) throw new Error('Rails died');
        const result = await value.apply(target, args);
        if (after(`${name}.${key}`, args)) life.dead = true;
        if (life.dead) throw new Error('Rails died');
        return result;
      };
    },
  });
  const engine = s.boot({
    runs: (runs) => guard(runs, 'runs', ['get', 'list', 'put']),
    workload: (w) => guard(w, 'work', ['prepare', 'launch', 'terminalOf', 'observe', 'revoke', 'stop', 'forceStop', 'closeTurn', 'closeOf']),
  });
  return { engine, life };
}

/** A promise that the test settles. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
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

journey('a batch agent step reads its prompt from a file, not a terminal, and its result is its message', async (s) => {
  const id = await s.start([agent('b')]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('b') === 1, 'the agent works');
  s.go('b');
  const r = await s.reach(id, over, 'the step ends');
  assert.deepEqual([r.status, r.history[0].exitCode, r.history.length, s.pids('b').length, linesOf(s.file('stdin.b'))], ['done', 0, 1, 1, []]);
  assert.equal(await readFile(path.join(s.store.artifactsDir(id), '0-b.md'), 'utf8'), 'DONE');
  assert.deepEqual(readFileSync(s.file('argv.b'), 'utf8').split('\0').slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
}, { driver: 'batch' });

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

journey('S2-1: a terminal server without any session runs a new run and a Resume, with one writer at a time', async (s) => {
  s.tmux.tmux('start-server', ';', 'set-option', '-g', 'exit-empty', 'off');
  assert.ok(s.tmux.serverPid() > 0);
  assert.equal(s.tmux.tmux('list-sessions', '-F', '#{session_name}'), '', 'the server has no session');
  const id = await s.start([script('e', 3)]);
  await s.reach(id, () => s.writers('e') === 1, 'the step works');
  s.go('e');
  let r = await s.reach(id, over, 'the step fails');
  assert.deepEqual([r.status, r.history[0].exitCode], ['failed', 3]);
  s.tmux.tmux('kill-session', '-t', `=wf-${id}`);
  assert.equal(s.tmux.tmux('list-sessions', '-F', '#{session_name}'), '', 'the server is empty again');
  rmSync(s.file('go.e'));
  await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
  await s.reach(id, () => s.writers('e') === 1 && s.pids('e').length === 2, 'Resume runs the step again');
  const other = await s.start([script('n')]);
  await s.reach(other, () => s.writers('n') === 1, 'a new run works beside it');
  assert.equal(s.writers('e'), 1, 'one writer of the resumed step');
  s.go('n');
  assert.equal((await s.reach(other, over, 'the new run to end')).status, 'done');
  s.go('e');
  r = await s.reach(id, over, 'the resumed step to end');
  assert.deepEqual([r.status, s.pids('e').length, s.writers('e')], ['failed', 2, 0]);
});

journey('Rails dies after a save, a launch, the claim, a completion, a stop request or the stop: the restart converges, and each step starts once at most', async (s) => {
  const control = await s.start([script('ok')]);
  await s.reach(control, () => s.writers('ok') === 1, 'the control works');
  for (const point of ['save', 'launch', 'claim', 'completion', 'stop-request', 'stop'] as const) {
    const step = `x-${point}`, next = `${step}-next`;
    const id = await s.start([script(step), script(next)], [[step, next]]);
    s.go(next);
    const ours = (args: unknown[], holds: (r: Run) => boolean) => (args[0] as Run).id === id && holds(args[0] as Run);
    const { engine, life } = mortal(s, (call, args) => {
      if (point === 'save') return call === 'runs.put' && ours(args, (r) => r.history[0]?.attempt?.lifecycle.kind === 'launching');
      if (point === 'launch') return call === 'work.launch';
      if (point === 'completion') return call === 'runs.put' && ours(args, (r) => r.history[0]?.status === 'succeeded');
      if (point === 'stop-request') return call === 'runs.put' && ours(args, (r) => r.ending !== undefined);
      if (point === 'stop') return call === 'work.stop';
      return false;
    });
    s.engine = engine;
    const works = () => s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers(step) === 1, `${point}: the step works`);
    if (point === 'save' || point === 'launch') {
      await engine.tick();
      assert.equal(life.dead, true, point);
      if (point === 'save') assert.deepEqual(s.pids(step), [], 'nothing was launched');
    } else {
      await works();
      if (point === 'claim') life.dead = true;
      if (point === 'completion') {
        s.go(step);
        await until(async () => { await engine.tick(); return life.dead; }, 'Rails to die with the completion saved');
      }
      if (point === 'stop-request' || point === 'stop') {
        await engine.cancel(id).catch(() => undefined);
        assert.equal(life.dead, true, point);
        if (point === 'stop-request') assert.equal(s.writers(step), 1, 'the stop was asked for, not sent');
      }
    }
    // A dead Rails writes nothing more. The one here may still have saved its fallback failure record beside the run.
    for (const run of [id, control]) rmSync(path.join(s.store.runDir(run), '.pending-failure.json'), { force: true });
    s.engine = s.boot();
    const stopped = point === 'stop-request' || point === 'stop';
    if (!stopped && point !== 'completion') s.go(step);
    const r = await s.reach(id, over, `${point}: the restart to end the run`);
    assert.deepEqual([r.status, s.pids(step).length, s.writers(step), s.pids(next).length], stopped ? ['cancelled', 1, 0, 0] : ['done', 1, 0, 1], point);
    assert.equal(r.history.length, stopped ? 1 : 2, point);
    assert.equal(s.writers('ok'), 1, `${point}: the control still works, alone`);
  }
  s.go('ok');
  const r = await s.reach(control, over, 'the control to end');
  assert.deepEqual([r.status, s.pids('ok').length], ['done', 1]);
});

/** Works until `go.<id>` exists, and does not end when its window closes. */
const steadfast = (id: string): Step => ({ ...script(id), script: `trap '' HUP\n${script(id).script}` });

journey('a supervisor killed while its command runs: the step stays running and orphaned with the reason, and Cancel ends the command', async (s) => {
  const control = await s.start([script('ok')]);
  const id = await s.start([steadfast('o')]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('o') === 1 && s.writers('ok') === 1, 'both work');
  const supervisor = await supervisorOf(s, id, 0);
  process.kill(supervisor, 'SIGKILL');
  await until(() => !isAlive(supervisor), 'the supervisor to die');
  const r = await s.reach(id, (x) => toRunView(x).standing?.[0]?.orphaned === true && toRunView(x).standing?.[0]?.wait !== undefined, 'the step to show as orphaned');
  const [standing] = toRunView(r).standing!;
  assert.deepEqual([r.status, r.history[0].status, standing.phase, standing.wait?.kind, standing.actions, s.writers('o')], ['running', 'running', 'running', 'blocked', [], 1]);
  assert.match(standing.wait!.reason, /still runs/);
  await s.engine.cancel(id);
  const done = await s.reach(id, over, 'Cancel to end it');
  assert.deepEqual([done.status, done.history[0].error, s.writers('o'), s.pids('o').length], ['cancelled', 'cancelled', 0, 1]);
  s.go('ok');
  assert.deepEqual([(await s.reach(control, over, 'the control to end')).status, s.pids('ok').length], ['done', 1]);
});

journey('a claim from another boot: a step that died without a result is lost by the reboot, and one with a real exit keeps it', async (s) => {
  const id = await s.start([split, script('gone'), script('kept')], [['split', 'gone'], ['split', 'kept']]);
  await s.reach(id, () => s.writers('gone') === 1 && s.writers('kept') === 1, 'both work');
  const kept = await supervisorOf(s, id, 2), gone = await supervisorOf(s, id, 1);
  s.go('kept');
  await until(() => !isAlive(kept), 'the result of kept to be recorded');
  process.kill(-gone, 'SIGKILL');
  await until(() => !isAlive(gone) && s.writers('gone') === 0, 'gone to die without a result');
  for (const index of [1, 2]) {
    const file = await s.attemptFile(id, index, 'claim.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/"boot":"[^"]+"/, `"boot":"${ANOTHER_BOOT}"`));
  }
  const r = await s.reach(id, over, 'the run to end');
  const lost = recordOf(r, 'gone'), done = recordOf(r, 'kept');
  assert.deepEqual([r.status, lost.exitCode, lost.attempt?.lifecycle.kind === 'ended' && lost.attempt.lifecycle.end], ['failed', undefined, { kind: 'lost', evidence: 'reboot' }]);
  assert.deepEqual([done.status, done.exitCode], ['succeeded', 0]);
  assert.deepEqual(toRunView(r).standing?.map((x) => [x.phase, x.evidence]), [['lost', 'reboot']]);
  assert.deepEqual(r.resumePoint?.pending.map((p) => p.stepId), ['gone']);
  assert.deepEqual([s.pids('gone').length, s.pids('kept').length], [1, 1]);
});

journey('a look that comes back late changes nothing, and looks made together end a step once, with one report each', async (s) => {
  const id = await working(s, 'a');
  let hold: ReturnType<typeof gate> | undefined;
  let held = false;
  s.engine = s.boot({
    workload: (w): WorkloadPort => ({
      ...w,
      async observe(ref) {
        const seen = await w.observe(ref);
        const late = hold;
        if (late && !held) { held = true; await late.opened; }
        return seen;
      },
    }),
  });
  const first = hold = gate();
  const late = s.engine.tick();
  await until(() => held, 'a look to be held');
  hold = undefined;
  await s.engine.cancel(id);
  const r = await s.reach(id, over, 'the stop to end the step');
  assert.deepEqual([r.status, r.history.length, s.writers('a')], ['cancelled', 1, 0]);
  const before = readFileSync(path.join(s.store.runDir(id), 'run.json'));
  first.open();
  await late;
  assert.ok(readFileSync(path.join(s.store.runDir(id), 'run.json')).equals(before), 'the late look that saw it alive is not applied');

  const control = await s.start([agent('b')]);
  await s.reach(control, (x) => x.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('b') === 1, 'b works');
  s.go('b');
  await until(async () => { await Promise.all([s.engine.tick(), s.engine.tick(), s.engine.tick()]); return over(await s.run(control)); }, 'b to end');
  const b = await s.run(control);
  assert.deepEqual([b.status, b.history.length, b.history[0].exitCode, s.pids('b').length], ['done', 1, 0, 1]);
  for (let n = 0; n < 3; n++) await Promise.all([s.engine.tick(), s.boot().tick()]);
  const reports = s.broker.reports.map((x) => x.assignmentId);
  assert.deepEqual([reports.length, new Set(reports).size], [2, 2], 'one report per attempt');
});

journey('a split where one branch fails and the other ends with 0 before its stop: the late work is kept, and Resume runs only the failed branch', async (s) => {
  const id = await s.start([split, script('bad', 3), script('late')], [['split', 'bad'], ['split', 'late']]);
  await s.reach(id, () => s.writers('bad') === 1 && s.writers('late') === 1, 'both work');
  s.engine = s.boot({
    workload: (w): WorkloadPort => ({
      ...w,
      async stop(ref) {
        s.go('late');
        await until(() => s.writers('late') === 0, 'late to end by itself');
        await sleep(300);
        return w.stop(ref);
      },
    }),
  });
  s.go('bad');
  const r = await s.reach(id, over, 'the run to fail');
  assert.deepEqual([r.status, r.error, recordOf(r, 'late').status, recordOf(r, 'late').exitCode], ['failed', 'step exited 3', 'succeeded', 0]);
  assert.deepEqual(r.resumePoint?.pending.map((p) => p.stepId), ['bad']);
  rmSync(s.file('go.bad'));
  s.engine = s.boot();
  await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
  await s.reach(id, () => s.writers('bad') === 1, 'bad works again');
  assert.deepEqual([s.pids('bad').length, s.pids('late').length], [2, 1]);
  writeFileSync(s.file('go.bad'), '');
  await s.reach(id, over, 'bad to end again');
});

journey('C2: a detached /bin/zsh -c outlives its supervisor and its command: Rails cannot see it, so the loss is confirmed, nothing replays it, and it is counted apart', async (s) => {
  const tool = `echo $$ >> '${s.file('starts.zsh')}'; for n in {1..1200}; do [ -e '${s.file('end.zsh')}' ] && exit; /bin/sleep .05; done`;
  const spawn = `require('child_process').spawn('/bin/zsh', ['-c', process.argv[1]], { stdio: 'ignore', detached: true }).unref()`;
  const step: Step = { ...script('tool'), script: `"$NODE" -e "${spawn}" ${JSON.stringify(tool).replaceAll('$', '\\$')}\n${script('tool').script}` };
  const id = await s.start([step]);
  await s.reach(id, () => s.writers('tool') === 1 && s.writers('zsh') === 1, 'the step and its tool work');
  const [shell] = s.pids('zsh');
  s.t.after(() => { if (isAlive(shell)) process.kill(shell, 'SIGKILL'); });
  const supervisor = await supervisorOf(s, id, 0);
  process.kill(-supervisor, 'SIGKILL');
  await until(() => !isAlive(supervisor) && s.writers('tool') === 0, 'the supervisor and the command to die');
  const r = await s.reach(id, over, 'the loss to be seen');
  for (let n = 0; n < 3; n++) { s.skip(60_000); await s.engine.tick(); }
  assert.deepEqual([r.status, r.history[0].exitCode, toRunView(r).standing?.[0]?.phase, toRunView(r).standing?.[0]?.evidence], ['failed', undefined, 'lost', 'released']);
  assert.deepEqual([s.writers('zsh'), s.pids('zsh').length, s.pids('tool').length, (await s.run(id)).history.length], [1, 1, 1, 1], 'it still runs, and nothing started again');
  writeFileSync(s.file('end.zsh'), '');
  await until(() => s.writers('zsh') === 0, 'the tool to end');
});

journey('C4: the list tells a launch that no supervisor claimed yet, work that runs and a stop under way apart', async (s) => {
  const stopping = gate();
  s.engine = s.boot({
    workload: (w): WorkloadPort => ({ ...w, stop: async (ref) => { await stopping.opened; return w.stop(ref); } }),
  });
  const running = await s.start([script('r')]), stopped = await s.start([script('st')]);
  const claimed = async (id: string) => (await s.run(id)).history[0]?.attempt?.lifecycle.kind === 'running';
  await until(async () => { await s.engine.tick(); return await claimed(running) && await claimed(stopped) && s.writers('r') === 1 && s.writers('st') === 1; }, 'both work');
  const cancel = s.engine.cancel(stopped);
  await until(async () => (await s.run(stopped)).ending !== undefined, 'the stop to be saved');
  await s.tmux.freeze();
  const launched = await s.start([script('l')]);
  const launching = s.engine.tick();
  await until(async () => (await s.run(launched)).history[0]?.attempt?.lifecycle.kind === 'launching', 'the launch to be saved');
  const names = async (id: string) => toRunSummary(await s.run(id)).currentStepNames;
  assert.deepEqual([await names(launched), await names(running), await names(stopped)], [['l (launching)'], ['r'], ['st (stopping)']]);
  assert.deepEqual([s.writers('l'), s.writers('r'), s.writers('st')], [0, 1, 1]);
  stopping.open();
  await s.tmux.thaw();
  await Promise.all([cancel, launching]);
  assert.equal((await s.reach(stopped, over, 'the stop to end')).status, 'cancelled');
  await s.reach(launched, (x) => x.history[0]?.attempt?.lifecycle.kind === 'running', 'the launch to be claimed');
  const late = (await s.run(launched)).history[0];
  assert.deepEqual([await names(launched), late.startedAt, s.writers('l')], [['l'], late.attempt?.lifecycle.kind === 'running' ? late.attempt.lifecycle.claimedAt : '', 1], 'work time counts from the claim');
  s.go('r');
  s.go('l');
  assert.deepEqual([(await s.reach(running, over, 'r to end')).status, (await s.reach(launched, over, 'l to end')).status], ['done', 'done']);
});

/**
 * S1-R1. The launch waits in a frozen server, and the run's directory is moved away before it arrives: before Rails sends again, or after.
 * The work must not run in the window's fallback directory. Moving the directory back and Resume runs the step once, there.
 */
for (const [kind, resent, removed] of [['script', false, true], ['script', true, true], ['agent', false, true], ['agent', true, true], ['script', true, false], ['agent', true, false]] as const) {
  const title = removed ? 'runs nothing and fails to start, and Resume runs it once there' : 'is a control: it runs there once';
  journey(`S1-R1: a ${kind} whose launch waits in a frozen server ${resent ? 'past the time to send again' : 'for its first answer'} while the working directory ${removed ? 'is moved away' : 'stays'} ${title}`, async (s) => {
    const repo = s.file('repo'), real = realpathSync(repo);
    const step = kind === 'agent' ? agent('w') : script('w');
    // A server that is there, so that it can freeze.
    s.tmux.tmux('start-server', ';', 'set-option', '-g', 'exit-empty', 'off');
    await s.tmux.freeze();
    const id = await s.start([step]);
    await s.engine.tick();
    assert.equal((await s.run(id)).history[0].attempt?.lifecycle.kind, 'launching');
    if (resent) {
      s.skip(60_000);
      await s.engine.tick();
      const lifecycle = (await s.run(id)).history[0].attempt?.lifecycle;
      assert.ok(lifecycle?.kind === 'launching' && lifecycle.sends >= 2, JSON.stringify(lifecycle));
    }
    if (removed) renameSync(repo, `${repo}.away`);
    await s.tmux.thaw();
    s.engine = s.boot();
    if (!removed) {
      await s.reach(id, () => s.writers('w') === 1, 'the step to work');
      s.go('w');
      const r = await s.reach(id, over, 'the step to end');
      assert.deepEqual([r.status, s.pids('w').length, readFileSync(s.file('pwd.w'), 'utf8').trim()], ['done', 1, real]);
      return;
    }
    const r = await s.reach(id, (x) => over(x) || s.pids('w').length > 0, 'the start to fail');
    assert.deepEqual([s.pids('w').length, existsSync(s.file('pwd.w')) && readFileSync(s.file('pwd.w'), 'utf8').trim()], [0, false], 'no work ran, anywhere');
    const failure = `could not start step: working directory does not exist: ${repo}`;
    assert.deepEqual([r.status, r.error, r.history[0].error, r.history[0].exitCode, r.history[0].attempt?.lifecycle.kind], ['failed', failure, failure, undefined, 'ended']);
    renameSync(`${repo}.away`, repo);
    s.go('w');
    await s.engine.resume(id, { expectedUpdatedAt: r.updatedAt });
    const after = await s.reach(id, over, 'the resumed step to end');
    assert.deepEqual([after.status, s.pids('w').length, readFileSync(s.file('pwd.w'), 'utf8').trim()], ['done', 1, real]);
  }, kind === 'agent' ? { driver: 'batch' } : {});
}
