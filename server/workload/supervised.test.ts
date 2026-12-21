// The workload port with the real supervisor in real, private tmux servers. Whether work runs is asked of the work
// itself (the PIDs it wrote and signal 0), never of the code under test.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Observation } from '../../shared/attempt';
import type { AttemptRef, TerminalHost, TerminalSession, TerminalWindow, WorkloadPort, WorkloadSpec } from '../interfaces';
import { until, workloadContract, type WorkloadStage } from '../testing/contracts';
import { createTerminalRecords } from '../terminal/records';
import { linesOf, privateTmux, type PrivateTmux } from '../testing/privateTmux';
import { attemptDir, createAttemptFiles } from './attemptFiles';
import { createSupervisedWorkload } from './supervised';

const recordsFor = ({ dir }: PrivateTmux) => createTerminalRecords({ store: { runDir: (id) => path.join(dir, 'runs', id) } });
/** As an earlier launch of this run left it. */
const boundTo = async (tmux: PrivateTmux, runId: string, terminal: TerminalSession) => { const records = recordsFor(tmux); assert.ok(await records.bindLaunch(runId, terminal, await records.launchPlace(runId, undefined))); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The rest of the host, also after a freeze changed which one answers. */
const reachOf = (tmux: PrivateTmux): Pick<TerminalHost, 'probe' | 'locate' | 'sendExit'> => ({
  probe: (server) => tmux.host.probe(server), locate: (server, pane) => tmux.host.locate(server, pane), sendExit: (window) => tmux.host.sendExit(window),
});

interface RealStage extends WorkloadStage { tmux: PrivateTmux; pids(ref: AttemptRef): number[]; writers(refs: AttemptRef | AttemptRef[]): number; make(command: string, env?: WorkloadSpec['env'], cwd?: string): Promise<AttemptRef>; attemptIn(cwd: string | undefined): Promise<AttemptRef> }

async function realStage(): Promise<RealStage> {
  const tmux = await privateTmux();
  let n = 0;
  const go = path.join(tmux.dir, 'go');
  let held = false;
  const workload: WorkloadPort = createSupervisedWorkload({ replacements: recordsFor(tmux), host: {
    ...reachOf(tmux),
    ensureSession: (run) => tmux.host.ensureSession(run),
    async open(window) {
      if (!held) return tmux.host.open(window);
      // It waits in its window, as it can in a busy server. Ends by itself if this test is killed.
      const sent = await tmux.host.open({ ...window, argv: ['/bin/bash', '-c', 'for ((n = 0; n < 1200; n++)); do [ -e "$0" ] && exec "$@"; sleep .05; done', go, ...window.argv] });
      return sent.kind === 'opened' ? { kind: 'unknown', why: 'no answer' } : sent;
    },
  } });
  const fresh = () => { const stepDir = path.join(tmux.dir, 'steps', String(n++)); mkdirSync(stepDir, { recursive: true }); return { stepDir, attemptId: 'a1' }; };
  const pids = (ref: AttemptRef) => linesOf(path.join(ref.stepDir, 'starts')).map(Number);
  const stage: RealStage = {
    tmux, workload, pids,
    restarted: () => createSupervisedWorkload({ replacements: recordsFor(tmux), host: tmux.another() }),
    writers: (refs) => [refs].flat().flatMap(pids).filter(alive).length,
    hold: async () => { held = true; },
    release: async () => { held = false; writeFileSync(go, ''); },
    async deny(ref, what) {
      const dir = attemptDir(ref), lock = (name: string) => path.join(dir, `${name}.lock`);
      if (what === 'access') return chmodSync(dir, 0);
      // A supervisor that ended before its claim leaves both. The second one alone shows that a file is missing.
      writeFileSync(lock('tree'), '');
      writeFileSync(lock('supervisor'), '');
      renameSync(lock('tree'), lock('away'));
    },
    async allow(ref) {
      const dir = attemptDir(ref), away = path.join(dir, 'away.lock');
      chmodSync(dir, 0o700);
      if (existsSync(away)) renameSync(away, path.join(dir, 'tree.lock'));
    },
    plan: { socket: tmux.socket, runId: 'r', label: '0-x', cwd: tmux.dir },
    async make(command, env, cwd) {
      const ref = fresh();
      await workload.prepare(ref, { cwd: cwd ?? ref.stepDir, command, env: { WF_STEP_DIR: ref.stepDir, ...env } });
      return ref;
    },
    // Ends by itself after a minute, even if this test is killed.
    attempt: () => stage.attemptIn(undefined),
    attemptIn: (cwd) => stage.make('cd "$WF_STEP_DIR" || exit 99; echo $$ >> starts; for ((n = 0; n < 1200; n++)); do [ -e end ] && exit "$(cat end)"; sleep .05; done; exit 98', undefined, cwd),
    unprepared: fresh,
    async finish(ref, code) { writeFileSync(path.join(ref.stepDir, 'end.new'), String(code)); renameSync(path.join(ref.stepDir, 'end.new'), path.join(ref.stepDir, 'end')); },
    starts: (ref) => pids(ref).length,
    freeze: () => tmux.freeze(),
    thaw: () => tmux.thaw(),
    close: () => tmux.close(),
  };
  return stage;
}

/** A server must exist before it can be frozen. */
workloadContract('supervised', async () => { const s = await realStage(); await s.tmux.show('r', 'first'); return s; });

const inTerminal = (what: string, run: (s: RealStage) => Promise<void>) => void test(what, { timeout: 60_000 }, async (t) => {
  const s = await realStage();
  t.after(() => s.close()); // also when it timed out
  await run(s);
});
async function settled(s: RealStage, ref: AttemptRef): Promise<Observation> {
  let found!: Observation;
  await until(async () => (found = await s.workload.observe(ref)).kind !== 'alive', 'the attempt to end');
  return found;
}
async function paneOf(s: RealStage, ref: AttemptRef) {
  let found!: Observation;
  await until(async () => (found = await s.workload.observe(ref)).kind === 'alive', 'the attempt to start');
  assert.ok(found.kind === 'alive' && found.pane, JSON.stringify(found));
  return found.pane;
}
async function located(s: RealStage, ref: AttemptRef): Promise<TerminalWindow> {
  const pane = await paneOf(s, ref), bound = await s.workload.terminalOf(ref);
  assert.ok(bound.kind === 'known', JSON.stringify(bound));
  const found = await s.tmux.host.locate(bound.terminal.server, pane);
  assert.ok(found.kind === 'found', JSON.stringify(found));
  return found.window;
}

inTerminal('without its terminal an attempt is seen, not launched again, and stopped (S1-F2)', async (s) => {
  const ref = await s.attempt();
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
  await until(() => s.writers(ref) === 1, 'the writer');
  renameSync(s.tmux.socketPath, `${s.tmux.socketPath}.moved`);
  assert.equal((await s.workload.observe(ref)).kind, 'alive');
  for (let n = 0; n < 3; n++) await s.workload.launch(ref, s.plan);
  await sleep(500);
  assert.equal(s.starts(ref), 1);
  assert.equal(s.writers(ref), 1);
  assert.equal(existsSync(s.tmux.socketPath), false, 'and no server was started for it');
  await s.workload.stop(ref);
  const over = await settled(s, ref);
  assert.ok(over.kind === 'completed' && over.stopped, JSON.stringify(over));
  assert.equal(s.writers(ref), 0);
});

inTerminal('the command gets its directory and environment, and owns the terminal. Its exit code is the attempt\'s', async (s) => {
  const ref = await s.make('tty -s || exit 99; printf "%s|%s" "$PWD" "$TEXT" > seen; read -r line; [ "$line" = /exit ] && exit 5', { TEXT: `it's $HOME "x"` });
  await s.workload.launch(ref, s.plan);
  await until(() => existsSync(path.join(ref.stepDir, 'seen')), 'the command');
  assert.equal(readFileSync(path.join(ref.stepDir, 'seen'), 'utf8'), `${ref.stepDir}|it's $HOME "x"`);
  const window = await located(s, ref);
  assert.deepEqual(await s.workload.terminalOf(ref), { kind: 'known', terminal: { server: window.server, session: window.session } });
  assert.deepEqual(await s.tmux.host.sendExit(window), { kind: 'sent' });
  const over = await settled(s, ref);
  assert.ok(over.kind === 'completed' && over.code === 5 && !over.stopped, JSON.stringify(over));
});

inTerminal('a tmux that cannot be run refuses the launch and leaves the attempt unclaimed', async (s) => {
  const ref = await s.attempt();
  const broken = createSupervisedWorkload({ replacements: recordsFor(s.tmux), host: s.tmux.another({ tmux: { bin: '/no/such/tmux' } }) });
  assert.equal((await broken.launch(ref, s.plan)).kind, 'refused');
  assert.deepEqual(await s.workload.observe(ref), { kind: 'unclaimed' });
});

inTerminal('a launch does not write the attempt\'s files again once they are gone', async (s) => {
  const ref = await s.attempt();
  rmSync(attemptDir(ref), { recursive: true });
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'unknown');
  assert.equal(existsSync(attemptDir(ref)), false);
});

inTerminal('a stop that cannot be asked for says so, and the forced one still works', async (s) => {
  const ref = await s.attempt();
  await s.workload.launch(ref, s.plan);
  await until(() => s.writers(ref) === 1, 'the writer');
  chmodSync(attemptDir(ref), 0o500);
  try {
    const found = await s.workload.stop(ref);
    assert.ok(found.kind === 'alive' && /could not ask this step to stop/.test(found.reason ?? ''), JSON.stringify(found));
    const over = await s.workload.forceStop(ref);
    assert.ok(over.kind === 'completed' && over.code === 137 && over.stopped, JSON.stringify(over));
  } finally { chmodSync(attemptDir(ref), 0o700); }
  assert.equal(s.writers(ref), 0);
});

// ---------------------------------------------------------------------------
// Closing an interactive agent (C1): the turn is over, the process waits for `/exit` on its terminal.
// ---------------------------------------------------------------------------

/** Waits for /exit, as an interactive agent does after its turn. Everything else that it reads is noted. */
const AGENT = 'echo $$ >> starts; for ((n = 0; n < 60; n++)); do if read -r -t 1 line; then [ "$line" = /exit ] && exit 0; echo "$line" >> other; fi; done; exit 9';
async function agent(s: RealStage): Promise<AttemptRef> {
  const ref = await s.make(AGENT);
  await s.workload.launch(ref, s.plan);
  await until(() => s.writers(ref) === 1, 'the agent');
  return ref;
}

inTerminal('an agent whose terminal was lost is closed after the repair, with its own exit', async (s) => {
  const ref = await agent(s);
  const window = await located(s, ref);
  await s.tmux.lose();
  assert.equal((await s.tmux.host.sendExit(window)).kind, 'not-sent');
  assert.equal((await s.workload.observe(ref)).kind, 'alive');
  assert.deepEqual(await s.tmux.another().repair(window.server), { kind: 'connected' });
  assert.deepEqual(await s.tmux.host.sendExit(window), { kind: 'sent' });
  const over = await settled(s, ref);
  assert.ok(over.kind === 'completed' && over.code === 0 && !over.stopped, JSON.stringify(over));
});

inTerminal('keys that were sent to a frozen terminal reach this agent or nobody', async (s) => {
  const ref = await agent(s), neighbour = await agent(s);
  const window = await located(s, ref);
  await s.freeze();
  assert.equal((await s.tmux.host.sendExit(window)).kind, 'unknown');
  await s.thaw();
  await sleep(500);
  if ((await s.workload.observe(ref)).kind === 'alive') await s.tmux.host.sendExit(window);
  const over = await settled(s, ref);
  assert.ok(over.kind === 'completed' && over.code === 0, JSON.stringify(over));
  assert.equal((await s.tmux.host.sendExit(window)).kind, 'not-sent', 'its process has ended');
  assert.equal(s.writers(neighbour), 1);
  assert.deepEqual(linesOf(path.join(neighbour.stepDir, 'other')), []);
});

inTerminal('after a lost answer and a restart the attempt stays with its server, also when a look-alike has its place', async (s) => {
  const ref = await s.attempt();
  await s.hold();
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'unknown');
  const bound = await s.workload.terminalOf(ref);
  assert.ok(bound.kind === 'known', JSON.stringify(bound));
  await s.tmux.replace('wf-r');
  const look = () => s.tmux.tmux('list-panes', '-a', '-F', '#{session_name} [#{@rails_run}] #{window_name} #{pane_id}');
  const before = look();
  for (const list of ['kept', 'lost']) {
    if (list === 'lost') {
      // Then another run makes the look-alike the server of the socket.
      rmSync(s.tmux.file);
      assert.deepEqual(await s.tmux.another().find({ socket: s.tmux.socket, runId: 'another' }), { kind: 'missing' });
    }
    const fresh = createSupervisedWorkload({ replacements: recordsFor(s.tmux), host: s.tmux.another() });
    const again = await fresh.launch(ref, s.plan);
    assert.ok(again.kind === 'unknown' && /another terminal server/.test(again.why), JSON.stringify(again));
    assert.deepEqual(await fresh.terminalOf(ref), bound, list);
    assert.equal(look(), before, list);
    assert.equal(s.starts(ref), 0);
  }
  await s.release();
  await until(() => s.writers(ref) === 1, 'the first launch, in the original server');
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
  await s.workload.stop(ref);
  assert.equal((await settled(s, ref)).kind, 'completed');
  assert.deepEqual([s.starts(ref), look()], [1, before]);
});

for (const made of ['alias', 'moved'] as const) {
  inTerminal(`another run starts no work in a server that was made elsewhere, while the original and its work live (${made})`, async (s) => {
    const first = await s.attempt(), ref = await s.attempt(), plan = { ...s.plan, runId: 'next' }, shown = { ...s.plan, runId: 'shown-there' };
    await s.workload.launch(first, s.plan);
    await until(() => s.writers(first) === 1, 'the work in the original');
    const bound = await s.workload.terminalOf(first);
    assert.ok(bound.kind === 'known');
    const list = readFileSync(s.tmux.file, 'utf8');
    await s.tmux.replace('wf-next', made);
    const look = () => s.tmux.tmux('list-panes', '-a', '-F', '#{pid} #{session_name} [#{@rails_run}] #{window_name} #{pane_id}');
    const before = look();
    await boundTo(s.tmux, shown.runId, bound.terminal);
    for (const to of [plan, shown, s.plan]) {
      assert.equal((await s.restarted().launch(ref, to)).kind, 'unknown');
      assert.deepEqual(await s.restarted().terminalOf(ref), { kind: 'none' });
    }
    await sleep(500);
    assert.deepEqual([look(), readFileSync(s.tmux.file, 'utf8')], [before, list]);
    assert.deepEqual([s.starts(ref), s.starts(first), s.writers(first)], [0, 1, 1]);
    assert.deepEqual(await s.restarted().observe(ref), { kind: 'unclaimed' });

    await s.tmux.end();
    rmSync(s.tmux.socketPath, { force: true });
    // A run that saw its terminal replaced does not bring the original back, also when nothing names that terminal any more.
    assert.equal((await s.restarted().launch(ref, shown)).kind, 'unknown');
    assert.deepEqual([existsSync(s.tmux.socketPath), await s.restarted().terminalOf(ref)], [false, { kind: 'none' }]);
    assert.equal((await s.restarted().launch(ref, plan)).kind, 'sent', 'another run does');
    await until(() => s.writers(ref) === 1, 'the work');
    const now = await s.workload.terminalOf(ref);
    assert.ok(now.kind === 'known');
    assert.deepEqual(now.terminal.server, bound.terminal.server, 'in the original');
    assert.deepEqual([s.starts(ref), s.writers(first)], [1, 1]);
  });
}

for (const made of ['alias', 'moved', undefined] as const) {
  inTerminal(`a server that comes to listen just before Rails starts its own is left as it is (${made ?? 'control: none comes'})`, async (s) => {
    const { dir, env, file, socketPath } = s.tmux;
    const first = await s.tmux.show('old', '0-x'), list = readFileSync(file, 'utf8');
    await s.tmux.end();
    rmSync(socketPath);
    // Rails has looked twice by the time that it runs the one client without -N. The other server starts right before that one.
    const at = made === 'moved' ? `${socketPath}-elsewhere` : socketPath.replace(/^\/private/, ''), format = '#{pid} #{socket_path} #{session_name} [#{@rails_run}] #{window_id} #{pane_id} #{pane_pid}';
    const bin = path.join(dir, 'client'), seen = path.join(dir, 'before'), starts = path.join(dir, 'server-starts');
    writeFileSync(bin, `#!/bin/bash
if [[ " $* " != *" -N "* ]]; then
  echo start >> ${starts}
  ${made ? `if [ ! -e ${seen} ]; then
    tmux -f /dev/null -S ${at} new-session -d -s outside /bin/sleep 60 || exit 66
    ${made === 'moved' ? `mv ${at} ${socketPath}` : ''}
    tmux -f /dev/null -N -L ${s.tmux.socket} list-panes -a -F '${format}' > ${seen}
  fi` : ''}
fi
exec tmux "$@"
`, { mode: 0o755 });
    const ref = await s.attempt(), plan = { ...s.plan, runId: 'next' };
    const racing = createSupervisedWorkload({ replacements: recordsFor(s.tmux), host: s.tmux.another({ tmux: { bin, flags: ['-f', '/dev/null'], env } }) });
    const answer = await racing.launch(ref, plan);
    assert.equal(linesOf(starts).length, 1, 'control: the start itself ran');
    if (made) {
      const look = () => s.tmux.tmux('-N', 'list-panes', '-a', '-F', format), before = linesOf(seen).join('\n'), other = s.tmux.serverPid();
      assert.match(before, new RegExp(`^${other} ${at} outside \\[\\] \\S+ \\S+ \\d+$`), 'control: only its own session');
      assert.ok(answer.kind === 'unknown' && answer.why.includes(`process ${other}`) && answer.why.includes(at) && answer.why.includes('leave it alone') && !/kill|delete|remove/.test(answer.why), JSON.stringify(answer));
      for (const again of [racing, s.restarted(), s.restarted()]) {
        assert.equal(look(), before);
        assert.equal((await again.launch(ref, plan)).kind, 'unknown');
      }
      await sleep(300);
      assert.deepEqual([look(), readFileSync(file, 'utf8'), s.starts(ref)], [before, list, 0]);
      assert.deepEqual(await s.restarted().terminalOf(ref), { kind: 'none' });
      assert.deepEqual(await s.restarted().observe(ref), { kind: 'unclaimed' });
      await s.tmux.end();
      rmSync(socketPath);
      assert.equal((await s.restarted().launch(ref, plan)).kind, 'sent', 'once that one has ended');
    } else assert.equal(answer.kind, 'sent', JSON.stringify(answer));
    await until(() => s.writers(ref) === 1, 'the work');
    const bound = await s.restarted().terminalOf(ref);
    assert.ok(bound.kind === 'known' && bound.terminal.server.path === socketPath && bound.terminal.server.pid !== first.server.pid);
    await s.finish(ref, 7);
    const done = await settled(s, ref);
    assert.ok(done.kind === 'completed' && done.code === 7, JSON.stringify(done));
    assert.equal(s.starts(ref), 1);
  });
}

inTerminal('once the server of an unanswered launch has ended, the next one is used and saved', async (s) => {
  const ref = await s.attempt();
  await s.hold();
  await s.workload.launch(ref, s.plan);
  const before = await s.workload.terminalOf(ref);
  await s.tmux.end();
  await s.release();
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
  const window = await located(s, ref);
  assert.ok(before.kind === 'known' && window.server.pid !== before.terminal.server.pid);
  await sleep(500);
  assert.deepEqual([s.starts(ref), s.writers(ref)], [1, 1]);
});

inTerminal('a launch that found a server which ended meanwhile opens nothing, and leaves the run in the terminal of the launch that overtook it', async (s) => {
  const { tmux, plan } = s, records = recordsFor(tmux);
  await tmux.show('old', '0-x');
  const slow = await s.attempt(), quick = await s.attempt();
  let opened = 0;
  const overtaken = createSupervisedWorkload({ replacements: records, host: {
    ...tmux.host,
    async ensureSession(run) {
      const found = await tmux.host.ensureSession(run);
      assert.equal(found.kind, 'ready');
      await tmux.end();
      assert.equal((await s.workload.launch(quick, plan)).kind, 'sent');
      return found;
    },
    open: (window) => { opened++; return tmux.host.open(window); },
  } });
  const answer = await overtaken.launch(slow, plan);
  assert.ok(answer.kind === 'unknown' && /newer terminal/.test(answer.why), JSON.stringify(answer));
  await until(() => s.writers(quick) === 1, 'the quick one');
  const where = await s.workload.terminalOf(quick);
  assert.ok(where.kind === 'known' && where.terminal.server.pid === tmux.serverPid());
  assert.deepEqual([(await records.load(plan.runId)).binding, opened, await s.workload.terminalOf(slow)], [where.terminal, 0, { kind: 'none' }]);
  assert.equal((await s.restarted().launch(slow, plan)).kind, 'sent', 'the next try goes where the run is now');
  await until(() => s.writers(slow) === 1, 'the slow one');
  assert.deepEqual([await s.workload.terminalOf(slow), s.starts(slow), s.starts(quick)], [where, 1, 1]);
});

for (const lost of ['for the run', 'with the attempt'] as const) {
  inTerminal(`a launch whose session cannot be saved ${lost} opens nothing, and the next one does`, async (s) => {
    const { tmux, plan } = s, ref = await s.attempt(), records = recordsFor(tmux);
    const runDir = path.join(tmux.dir, 'runs', plan.runId);
    mkdirSync(runDir, { recursive: true });
    const broken = createSupervisedWorkload({
      replacements: records, host: { ...tmux.host, open: async () => assert.fail('opened') },
      files: { ...createAttemptFiles(), ...(lost === 'with the attempt' ? { bindTerminal: async () => { throw new Error('ENOSPC'); } } : {}) },
    });
    if (lost === 'for the run') chmodSync(runDir, 0o500);
    assert.equal((await broken.launch(ref, plan)).kind, 'unknown');
    chmodSync(runDir, 0o700);
    assert.deepEqual(await s.workload.terminalOf(ref), { kind: 'none' });
    assert.equal((await records.load(plan.runId)).binding !== undefined, lost === 'with the attempt');
    assert.equal((await s.restarted().launch(ref, plan)).kind, 'sent');
    await until(() => s.writers(ref) === 1, 'the work');
    const where = await s.workload.terminalOf(ref);
    assert.ok(where.kind === 'known');
    assert.deepEqual([(await records.load(plan.runId)).binding, s.starts(ref)], [where.terminal, 1]);
  });
}

inTerminal('a launch waits while it cannot be told where the attempt was launched before', async (s) => {
  const ref = await s.attempt();
  writeFileSync(path.join(attemptDir(ref), 'terminal.json'), '{"half');
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'unknown');
  assert.equal((await s.workload.terminalOf(ref)).kind, 'unknown');
  assert.equal(existsSync(s.tmux.socketPath), false, 'nothing was opened');
  rmSync(path.join(attemptDir(ref), 'terminal.json'));
  assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
});

inTerminal('a replacement with the same ids gets no keys, and the agent stays open', async (s) => {
  const ref = await agent(s);
  const pane = await paneOf(s, ref), window = await located(s, ref);
  await s.tmux.replace();
  assert.equal((await s.tmux.host.sendExit(window)).kind, 'not-sent');
  assert.equal((await s.tmux.host.locate(window.server, pane)).kind, 'replaced');
  await sleep(500);
  assert.deepEqual(await s.tmux.strayKeys(), []);
  assert.equal((await s.workload.observe(ref)).kind, 'alive');
  assert.equal(s.writers(ref), 1);
  await s.workload.stop(ref);
  assert.equal((await settled(s, ref)).kind, 'completed', 'it can still be stopped');
});

inTerminal('of two windows for one launch only the one that runs the agent is located, also when no launch was answered', async (s) => {
  const ref = await s.make(AGENT);
  // Both were sent before either could claim the attempt.
  let opened = 0;
  const unanswered = createSupervisedWorkload({ replacements: recordsFor(s.tmux), host: { ...reachOf(s.tmux), ensureSession: s.tmux.host.ensureSession, open: async (plan) => {
    const argv = ['/bin/bash', '-c', 'while [ ! -e "$0" ]; do sleep .02; done; exec "$@"', path.join(ref.stepDir, 'go'), ...plan.argv];
    const { kind } = await s.tmux.host.open({ ...plan, argv });
    if (kind === 'opened') opened++;
    return { kind: 'unknown', why: 'no answer' };
  } } });
  for (let n = 0; n < 2; n++) assert.deepEqual(await unanswered.launch(ref, s.plan), { kind: 'unknown', why: 'no answer' });
  assert.equal(opened, 2);
  writeFileSync(path.join(ref.stepDir, 'go'), '');
  await until(() => s.writers(ref) === 1, 'the agent');
  const window = await located(s, ref);
  const labelled = s.tmux.tmux('list-panes', '-s', '-t', window.session, '-F', '#{window_name} #{window_id} #{pane_id} #{pane_pid}').split('\n').filter((l) => l.startsWith('0-x ')).map((l) => l.split(' '));
  assert.equal(labelled.length, 2);
  const [, twinWindow, twinPane] = labelled.find(([, , pane]) => pane !== window.pane)!;
  assert.equal((await s.tmux.host.sendExit({ ...window, window: twinWindow, pane: twinPane })).kind, 'not-sent');
  assert.equal(s.writers(ref), 1);
  assert.deepEqual(await s.tmux.host.sendExit(window), { kind: 'sent' });
  const over = await settled(s, ref);
  assert.ok(over.kind === 'completed' && over.code === 0, JSON.stringify(over));
  assert.equal(s.starts(ref), 1);
});

inTerminal('replacement at window open blocks repair for the saved attempt, even with a different prior session', async (s) => {
  const { tmux, plan } = s;
  const ref = await s.attempt();
  const { server, session } = await tmux.show('other', 'independent');
  const prior = { server, session };
  const records = recordsFor(tmux);
  for (const runId of [plan.runId, 'other']) await boundTo(tmux, runId, prior);
  const swapped = createSupervisedWorkload({ replacements: records, host: {
    ...tmux.host,
    async open(window) {
      await tmux.replace('foreign');
      return tmux.host.open(window);
    },
  } });
  assert.equal((await swapped.launch(ref, plan)).kind, 'unknown');
  const saved = await s.restarted().terminalOf(ref);
  assert.ok(saved.kind === 'known');
  assert.notEqual(saved.terminal.session, session);
  assert.ok(await records.replacementReason(plan.runId, saved.terminal));
  assert.equal(await records.replacementReason(plan.runId, prior), undefined);
  assert.deepEqual(await tmux.names(), ['foreign']);
  renameSync(tmux.socketPath, `${tmux.socketPath}.foreign`);
  const retry = await s.restarted().launch(ref, plan);
  assert.ok(retry.kind === 'unknown' && retry.why);
  assert.deepEqual([existsSync(tmux.socketPath), s.starts(ref)], [false, 0]);

  const other = await s.attempt();
  assert.equal((await s.restarted().launch(other, { ...plan, runId: 'other' })).kind, 'sent');
  await until(() => s.writers(other) === 1, 'the independent session can still repair');
  assert.deepEqual([tmux.serverPid(), s.starts(ref), s.starts(other)], [server.pid, 0, 1]);
});
