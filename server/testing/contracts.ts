// What every TerminalHost and every WorkloadPort must do, so that a test that uses a fake is a test of the real thing as well.
// The fakes run these in fakes.test.ts, the real adapters next to their own tests.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Attempt, EndingSoFar, Observation } from '../../shared/attempt';
import { attestEnded, authorizeAttempt, dueEffects, launchAnswered, mayReplay, observeAttempt, requestStop } from '../domain/attempt';
import type { AttemptRef, SessionRequest, TerminalHost, TerminalPlan, TerminalSession, TerminalWindow, WorkloadPort } from '../interfaces';

export async function until(check: () => unknown, what: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

/** Opens a window for a run, as a launch does. */
export async function openFor(host: Pick<TerminalHost, 'ensureSession' | 'open'>, { label, argv, ...run }: Omit<SessionRequest, 'repairRefusal'> & { label: string; argv: string[] }): ReturnType<TerminalHost['open']> {
  const session = await host.ensureSession({ ...run, repairRefusal: () => undefined });
  return session.kind === 'ready' ? host.open({ terminal: session.terminal, label, argv, cwd: run.cwd }) : session;
}

export type Elsewhere = 'alias' | 'moved';

/** A terminal host with a socket of its own, and what can happen to the server there. */
export interface TerminalStage {
  host: TerminalHost;
  socket: string;
  /** Opens a window whose process notes every line that it reads. */
  show(runId: string, label: string): Promise<TerminalWindow>;
  /** The lines that the window's process read. */
  typed(window: TerminalWindow): Promise<string[]>;
  labels(terminal: TerminalSession): Promise<string[]>;
  nameOf(terminal: TerminalSession): Promise<string | undefined>;
  /** Names of all sessions of the server that listens now. */
  names(): Promise<string[]>;
  lose(): Promise<void>;
  freeze(): Promise<void>;
  thaw(): Promise<void>;
  end(): Promise<void>;
  /**
   * Another server takes the path, with the same session, window and pane ids. Its first session gets this name. It says that
   * its socket is there, or, with `made`, elsewhere: it was made under another spelling of the path, or at another one and moved.
   */
  replace(name?: string, made?: Elsewhere): Promise<void>;
  /** Ends the server whose path was taken. */
  endReplaced(): Promise<void>;
  /** Adds a pane to the window that notes what it reads. */
  split(window: TerminalWindow): Promise<{ typed(): Promise<string[]> } | undefined>;
  synchronize(window: TerminalWindow, on: boolean): Promise<void>;
  isSynchronized(window: TerminalWindow): Promise<boolean>;
  /** What was typed into the panes of that other server. */
  strayKeys(): Promise<string[]>;
  close(): Promise<void>;
}

export function terminalHostContract(name: string, stage: () => Promise<TerminalStage>): void {
  const check = (what: string, run: (s: TerminalStage) => Promise<void>) => void test(`${name}: ${what}`, { timeout: 60_000 }, async (t) => {
    const s = await stage();
    t.after(() => s.close()); // also when it timed out
    await run(s);
  });

  check('windows of a run share its session. A repeated label is another window', async (s) => {
    const first = await s.show('a', '0-plan'), again = await s.show('a', '0-plan'), other = await s.show('b', '0-plan');
    assert.deepEqual([again.server, again.session], [first.server, first.session]);
    assert.notEqual(other.session, first.session);
    assert.equal(new Set([first, again, other].map((w) => w.pane)).size, 3);
    assert.equal((await s.labels(first)).filter((l) => l === '0-plan').length, 2);
    assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'a' }), { kind: 'found', terminal: { server: first.server, session: first.session } });
    assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'c' }), { kind: 'missing' });
    assert.deepEqual(await s.host.probe(first.server), { kind: 'connected' });
  });

  check('the latest name wins, whatever arrives after it, and the run is still found', async (s) => {
    const a = await s.show('a', '0-x'), b = await s.show('b', '0-x');
    assert.deepEqual(await s.host.rename(a, { text: 'Fix v1.2: login', revision: 2 }), { kind: 'applied' });
    assert.equal(await s.nameOf(a), 'Fix v1.2: login');
    assert.deepEqual(await s.host.rename(a, { text: 'old', revision: 1 }), { kind: 'superseded' });
    assert.equal(await s.nameOf(a), 'Fix v1.2: login');
    assert.deepEqual(await s.host.rename(a, { text: 'Fix v1.2: login', revision: 2 }), { kind: 'applied' });
    assert.deepEqual(await s.host.rename(b, { text: 'Fix v1.2: login', revision: 1 }), { kind: 'applied' }, 'two runs may have the same name');
    assert.equal(await s.nameOf(b), `Fix v1.2: login ${b.session}`);
    assert.deepEqual(await s.host.rename(a, { text: 'تسجيل الدخول ✅', revision: 10 }), { kind: 'applied' });
    assert.equal(await s.nameOf(a), 'تسجيل الدخول ✅');
    assert.equal((await s.show('a', '1-y')).session, a.session);
    assert.deepEqual(await s.host.rename({ ...a, session: '$99' }, { text: 'x', revision: 11 }), { kind: 'gone' });
  });

  check('/exit goes to exactly one pane with exactly its process', async (s) => {
    const first = await s.show('a', '0-x'), twin = await s.show('a', '0-x');
    for (const wrong of [{ ...first, panePid: twin.panePid }, { ...first, pane: twin.pane }, { ...first, window: twin.window }, { ...first, session: '$99' }, { ...first, pane: '%99' }, { ...first, server: { ...first.server, startedAt: 1 } }]) {
      assert.equal((await s.host.sendExit(wrong)).kind, 'not-sent', JSON.stringify(wrong));
    }
    assert.deepEqual(await s.host.sendExit(first), { kind: 'sent' });
    await until(async () => (await s.typed(first)).length > 0, 'the keys');
    assert.deepEqual(await s.typed(first), ['/exit']);
    assert.deepEqual(await s.typed(twin), []);
  });

  check('a pane is located by its supervisor, and not without proof', async (s) => {
    const first = await s.show('a', '0-x'), twin = await s.show('a', '0-x');
    assert.deepEqual(await s.host.locate(first.server, { id: twin.pane, pid: twin.panePid }), { kind: 'found', window: twin });
    assert.deepEqual(await s.host.locate(first.server, { id: twin.pane, pid: first.panePid }), { kind: 'missing' });
  });

  check('a lost socket is repaired on the same server, also for the next window', async (s) => {
    const a = await s.show('a', '0-x');
    for (const again of [async () => s.host.repair(a.server), async () => { assert.deepEqual((await s.show('b', '0-x')).server, a.server); return s.host.probe(a.server); }]) {
      await s.lose();
      const lost = await s.host.probe(a.server);
      assert.ok(lost.kind === 'disconnected' && lost.repairable && lost.why, JSON.stringify(lost));
      for (const bound of [a.server, undefined]) {
        const asked: unknown[] = [];
        const blocked = await s.host.ensureSession({ socket: s.socket, runId: 'a', cwd: '/tmp', bound, repairRefusal: (server) => { asked.push(server); return 'not for this run'; } });
        assert.deepEqual([blocked, asked], [{ kind: 'unknown', why: 'not for this run' }, [a.server]], 'also the server that Rails used last there');
      }
      assert.equal((await s.host.probe(a.server)).kind, 'disconnected');
      assert.equal((await s.host.rename(a, { text: 'new', revision: 5 })).kind, 'failed');
      assert.equal((await s.host.sendExit(a)).kind, 'not-sent');
      assert.equal((await s.host.find({ socket: s.socket, runId: 'a' })).kind, 'unknown', 'what cannot be reached is not missing');
      assert.equal((await s.host.locate(a.server, { id: a.pane, pid: a.panePid })).kind, 'unknown');
      assert.deepEqual(await again(), { kind: 'connected' });
    }
    assert.deepEqual(await s.typed(a), []);
    assert.equal(await s.nameOf(a), 'wf-a');
  });

  check('a server that took the place of another one is left alone', async (s) => {
    const a = await s.show('a', '0-x');
    await s.replace();
    const before = await s.names();
    assert.equal((await s.host.probe(a.server)).kind, 'replaced');
    assert.equal((await s.host.repair(a.server)).kind, 'replaced');
    assert.equal((await s.host.rename(a, { text: 'stolen', revision: 1 })).kind, 'replaced');
    const previousBoot = { ...a, server: { ...a.server, boot: 'previous' } };
    assert.equal((await s.host.rename(previousBoot, { text: 'stolen', revision: 1 })).kind, 'failed', 'a local boot check says nothing about the listener');
    assert.equal((await s.host.sendExit(a)).kind, 'not-sent');
    assert.equal((await s.host.locate(a.server, { id: a.pane, pid: a.panePid })).kind, 'replaced', 'a different server answered the lookup');
    assert.equal((await s.host.find({ socket: s.socket, runId: 'a' })).kind, 'unknown');
    assert.deepEqual(await s.names(), before);
    assert.deepEqual(await s.strayKeys(), []);
  });

  check('a replacement is not taken for the original, whatever it looks like, until that one has ended', async (s) => {
    const a = await s.show('a', '0-x'), bound = a.server, plan = { socket: s.socket, label: '1-y', cwd: '/tmp', argv: ['/usr/bin/true'] };
    await s.replace('wf-a');
    const before = await s.names();
    // Also what another run looks for does not make it the server of this socket.
    for (const runId of ['b', 'a']) for (const run of [{ runId }, { runId, bound }]) {
      const label = JSON.stringify(run);
      const found = await s.host.find({ socket: s.socket, runId, bound: run.bound });
      assert.ok(found.kind === 'unknown' && found.why, `${label}: ${JSON.stringify(found)}`);
      const opened = await openFor(s.host, { ...plan, ...run });
      assert.ok(opened.kind === (run.bound ? 'replaced' : 'unknown') && opened.why, `${label}: ${JSON.stringify(opened)}`);
    }
    assert.equal((await s.host.open({ ...plan, terminal: a })).kind, 'replaced');
    assert.deepEqual(await s.names(), before);
    assert.ok(!(await s.labels(a)).includes('1-y'));
    assert.deepEqual(await s.strayKeys(), []);

    await s.endReplaced();
    assert.equal((await s.host.probe(a.server)).kind, 'ended');
    assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'a', bound }), { kind: 'missing' });
    assert.deepEqual(await s.host.locate(a.server, { id: a.pane, pid: a.panePid }), { kind: 'missing' });
    const next = await openFor(s.host, { ...plan, runId: 'a', bound });
    assert.ok(next.kind === 'opened', JSON.stringify(next));
    assert.notDeepEqual(next.window.server, a.server);
    assert.deepEqual((await s.names()).sort(), [...before, `wf-a ${next.window.session}`].sort(), 'a run that was shown elsewhere has no session here from before');
  });

  for (const made of ['alias', 'moved'] as const) check(`a server at this path that was made elsewhere is never used, also when no other one is left (${made})`, async (s) => {
    const a = await s.show('a', '0-x'), bound = a.server, plan = { socket: s.socket, label: '1-y', cwd: '/tmp', argv: ['/usr/bin/true'] };
    await s.replace('wf-b', made);
    const before = await s.names();
    const refused = async () => {
      for (const run of [{ runId: 'b' }, { runId: 'a' }, { runId: 'a', bound }]) {
        const opened = await openFor(s.host, { ...plan, ...run });
        assert.ok((opened.kind === 'unknown' || opened.kind === 'replaced') && /another/.test(opened.why), `${JSON.stringify(run)}: ${JSON.stringify(opened)}`);
      }
      for (const runId of ['b', 'a']) assert.equal((await s.host.find({ socket: s.socket, runId })).kind, 'unknown');
      assert.deepEqual(await s.names(), before);
    };
    assert.equal((await s.host.probe(a.server)).kind, 'replaced');
    await refused();
    await s.endReplaced();
    assert.equal((await s.host.probe(a.server)).kind, 'ended');
    await refused();
    assert.deepEqual(await s.strayKeys(), []);
    await s.end();
    assert.equal((await openFor(s.host, { ...plan, runId: 'a', bound })).kind, 'opened');
  });

  check('a name that another run has does not keep a run from its own session', async (s) => {
    const a = await s.show('a', '0-x');
    assert.deepEqual(await s.host.rename(a, { text: 'wf-b', revision: 1 }), { kind: 'applied' });
    const [b, again] = await Promise.all([s.show('b', '0-x'), s.show('b', '1-y')]);
    assert.equal(b.session, again.session);
    assert.notEqual(b.session, a.session);
    assert.deepEqual((await s.names()).sort(), ['wf-b', `wf-b ${b.session}`]);
    assert.equal(await s.nameOf(a), 'wf-b');
    for (const [runId, { server, session }] of Object.entries({ a, b })) assert.deepEqual(await s.host.find({ socket: s.socket, runId }), { kind: 'found', terminal: { server, session } });
    assert.ok(!(await s.labels(a)).includes('1-y'));
  });

  check('/exit stays out of the other panes of its window, also when it arrives late', async (s) => {
    const a = await s.show('a', '0-x'), beside = await s.split(a);
    assert.deepEqual(await s.host.sendExit(a), { kind: 'sent' });
    await until(async () => (await s.typed(a)).length === 1, 'the keys');
    await s.synchronize(a, true);
    const withheld = await s.host.sendExit(a);
    assert.ok(withheld.kind === 'not-sent' && /synchronized/.test(withheld.why), JSON.stringify(withheld));
    assert.equal(await s.isSynchronized(a), true, 'the user\'s setting stays');
    await s.freeze();
    assert.equal((await s.host.sendExit(a)).kind, 'unknown');
    await s.thaw();
    await sleep(300);
    assert.deepEqual([await s.typed(a), await beside?.typed() ?? []], [['/exit'], []]);
    await s.synchronize(a, false);
    await s.freeze();
    assert.equal((await s.host.sendExit(a)).kind, 'unknown');
    await s.thaw();
    await until(async () => (await s.typed(a)).length === 2, 'the late keys, which do arrive without the option');
    assert.deepEqual(await beside?.typed() ?? [], []);
  });

  check('a window that was not answered for opens in its session or nowhere', async (s) => {
    const a = await s.show('a', '0-x');
    await s.freeze();
    assert.equal((await s.host.open({ terminal: a, label: 'late', cwd: '/tmp', argv: ['/usr/bin/true'] })).kind, 'unknown');
    await s.thaw();
    await until(async () => (await s.labels(a)).includes('late'), 'the window');
    assert.equal((await s.host.open({ terminal: { ...a, session: '$99' }, label: 'x', cwd: '/tmp', argv: ['/usr/bin/true'] })).kind, 'unknown');
    assert.deepEqual(await s.names(), ['wf-a']);
  });

  check('a frozen server is out of reach, not gone, and gets no other one in its place', async (s) => {
    const a = await s.show('a', '0-x');
    await s.freeze();
    const frozen = await s.host.probe(a.server);
    assert.ok(frozen.kind === 'disconnected' && !frozen.repairable && frozen.why, JSON.stringify(frozen));
    assert.deepEqual(await s.host.repair(a.server), frozen);
    assert.equal((await openFor(s.host, { socket: s.socket, runId: 'b', label: '0-x', cwd: '/tmp', argv: ['/usr/bin/true'] })).kind, 'unknown');
    assert.equal((await s.host.rename(a, { text: 'first', revision: 1 })).kind, 'failed');
    assert.equal((await s.host.rename(a, { text: 'second', revision: 2 })).kind, 'failed');
    assert.equal((await s.host.sendExit(a)).kind, 'unknown', 'the keys can still arrive');
    await s.thaw();
    await until(async () => (await s.host.probe(a.server)).kind === 'connected', 'the server to answer');
    assert.equal((await s.host.rename(a, { text: 'second', revision: 2 })).kind, 'applied');
    await sleep(300);
    assert.equal(await s.nameOf(a), 'second', 'a late rename changes nothing any more');
    assert.ok((await s.typed(a)).every((line) => line === '/exit'));
  });

  check('a server that ended is followed by a new one', async (s) => {
    const a = await s.show('a', '0-x');
    await s.end();
    assert.equal((await s.host.probe(a.server)).kind, 'ended');
    assert.equal((await s.host.repair(a.server)).kind, 'ended');
    const b = await s.show('a', '1-y');
    assert.notDeepEqual(b.server, a.server);
    assert.equal((await s.host.sendExit(a)).kind, 'not-sent');
  });
}

/** A workload port, with a command that runs until it is told to end. */
export interface WorkloadStage {
  workload: WorkloadPort;
  /** A port that remembers nothing, as after a restart of Rails. */
  restarted(): WorkloadPort;
  attempt(): Promise<AttemptRef>;
  /** Like attempt(), with its work in `cwd`. */
  attemptIn(cwd: string): Promise<AttemptRef>;
  /** Like attempt(), but nothing was ever prepared. */
  unprepared(): AttemptRef;
  plan: TerminalPlan;
  finish(ref: AttemptRef, code: number): Promise<void>;
  /** How often the command was started. */
  starts(ref: AttemptRef): number;
  /** Launches are not answered until `thaw`, and arrive then. */
  freeze(): Promise<void>;
  thaw(): Promise<void>;
  /** From now on launches are sent and not answered, and their supervisors do not start before `release`. */
  hold(): Promise<void>;
  release(): Promise<void>;
  /** Takes away what Rails needs to withdraw the attempt, or to see that it is withdrawn. `allow` puts it back as it was. */
  deny(ref: AttemptRef, what: 'access' | 'a file'): Promise<void>;
  allow(ref: AttemptRef): Promise<void>;
  /** How many of the started commands still run, going by the commands themselves. */
  writers(refs: AttemptRef[]): number;
  close(): Promise<void>;
}

export function workloadContract(name: string, stage: () => Promise<WorkloadStage>): void {
  const check = (what: string, run: (s: WorkloadStage) => Promise<void>) => void test(`${name}: ${what}`, { timeout: 60_000 }, async (t) => {
    const s = await stage();
    t.after(() => s.close()); // also when it timed out
    await run(s);
  });
  async function settled(s: WorkloadStage, ref: AttemptRef): Promise<Observation> {
    let found!: Observation;
    await until(async () => !['alive', 'unclaimed'].includes((found = await s.workload.observe(ref)).kind), 'the attempt to end');
    return found;
  }
  const started = async (s: WorkloadStage, ref: AttemptRef) => until(async () => s.starts(ref) > 0 && (await s.workload.observe(ref)).kind === 'alive', 'the work to start');
  const endingOf = (o: Observation): Partial<EndingSoFar> => (o.kind === 'completed' ? { code: o.code, stopped: o.stopped } : assert.fail(JSON.stringify(o)));

  check('unclaimed, alive, then its real exit, however often it is launched', async (s) => {
    const ref = await s.attempt();
    assert.deepEqual(await s.workload.observe(ref), { kind: 'unclaimed' });
    assert.deepEqual(await s.workload.terminalOf(ref), { kind: 'none' });
    assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
    assert.equal((await s.workload.terminalOf(ref)).kind, 'known');
    // `unknown` while the supervisor of the first one is about to claim the attempt.
    for (let n = 0; n < 3; n++) assert.notEqual((await s.workload.launch(ref, s.plan)).kind, 'refused');
    await started(s, ref);
    const alive = await s.workload.observe(ref);
    assert.ok(alive.kind === 'alive' && !alive.orphaned && alive.pane && alive.reason === undefined, JSON.stringify(alive));
    await s.finish(ref, 7);
    const over = await settled(s, ref);
    assert.deepEqual(endingOf(over), { code: 7, stopped: false });
    assert.ok(over.kind === 'completed' && over.claimedAt === alive.claimedAt && over.at >= over.claimedAt);
    assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
    for (const again of [await s.workload.observe(ref), await s.workload.revoke(ref, 'late'), await s.workload.stop(ref), await s.workload.forceStop(ref)]) assert.deepEqual(again, over);
    assert.equal(s.starts(ref), 1);
  });

  check('work never runs outside its directory: gone when the launch arrives, it does not start, and says why', async (s) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rails-workdir-'));
    try {
      const gone = path.join(dir, 'gone');
      mkdirSync(gone);
      const ref = await s.attemptIn(gone);
      rmSync(gone, { recursive: true });
      await s.workload.launch(ref, s.plan);
      let found!: Observation;
      // `unknown` while its supervisor holds the locks and has not decided yet.
      await until(async () => !['alive', 'unclaimed', 'unknown'].includes((found = await s.workload.observe(ref)).kind), 'the attempt to be decided');
      assert.deepEqual(found, { kind: 'never-started', why: `working directory does not exist: ${gone}` });
      assert.equal(s.starts(ref), 0);
      const kept = await s.attemptIn(dir);
      await s.workload.launch(kept, s.plan);
      await started(s, kept);
      await s.finish(kept, 0);
      assert.deepEqual([endingOf(await settled(s, kept)), s.starts(kept)], [{ code: 0, stopped: false }, 1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  check('a withdrawn attempt never starts, and the first reason stands', async (s) => {
    const ref = await s.attempt();
    assert.deepEqual(await s.workload.revoke(ref, 'the run was cancelled'), { kind: 'never-started', why: 'the run was cancelled' });
    assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
    assert.deepEqual(await s.workload.revoke(ref, 'again'), { kind: 'never-started', why: 'the run was cancelled' });
    assert.equal(s.starts(ref), 0);
  });

  check('started work cannot be withdrawn, but stopped', async (s) => {
    const ref = await s.attempt();
    await s.workload.launch(ref, s.plan);
    await started(s, ref);
    assert.equal((await s.workload.revoke(ref, 'too late')).kind, 'alive');
    await s.workload.stop(ref);
    await s.workload.stop(ref);
    const over = await settled(s, ref);
    assert.equal(endingOf(over).stopped, true);
  });

  check('an attempt without its files is in doubt, and a launch does not make it anew', async (s) => {
    const ref = s.unprepared();
    for (const found of [await s.workload.observe(ref), await s.workload.revoke(ref, 'x'), await s.workload.stop(ref)]) assert.equal(found.kind, 'unknown');
    assert.equal((await s.workload.launch(ref, s.plan)).kind, 'unknown');
    assert.equal((await s.workload.observe(ref)).kind, 'unknown');
    assert.equal((await s.workload.terminalOf(ref)).kind, 'unknown');
    assert.equal(s.starts(ref), 0);
  });

  for (const [order, what] of [['before', 'access'], ['after', 'access'], ['before', 'a file'], ['after', 'a file']] as const) {
    check(`after a withdrawal that failed for want of ${what} nothing replaces the attempt. Its launch arrives ${order} the next try`, async (s) => {
      const ref = await s.attempt(), next = await s.attempt(), refs = [ref, next];
      let a = authorizeAttempt({ id: 'a', replaces: [] }, 0) as Attempt, now = 0;
      /** Does what is due, as the engine will, and keeps the attempt as a restart would. */
      const act = async () => {
        now = Math.max(now + 10, a.knowledge.kind === 'unknown' ? Date.parse(a.knowledge.nextCheckAt) : 0);
        const [effect] = dueEffects(a, now);
        if (!effect) return undefined;
        const changed = effect.kind === 'launch' ? launchAnswered(a, { ...effect, answer: await s.workload.launch(ref, s.plan) }, now)
          : observeAttempt(a, { ...effect, by: effect.kind, seen: effect.kind === 'revoke' ? await s.restarted().revoke(ref, effect.why) : await s.restarted()[effect.kind](ref) }, now);
        a = JSON.parse(JSON.stringify(changed.attempt)) as Attempt;
        assert.ok(s.writers(refs) <= 1);
        return effect.kind;
      };
      const replay = () => authorizeAttempt({ id: 'b', replaces: [a] }, now);

      await s.hold();
      assert.equal(await act(), 'launch');
      assert.equal((await s.workload.terminalOf(ref)).kind, 'known', 'where it was sent is known without an answer');
      a = requestStop(a, 'cancelled', now).attempt;
      await s.deny(ref, what);
      for (let n = 0; n < 3; n++) {
        assert.equal(await act(), 'revoke');
        assert.ok(a.knowledge.kind === 'unknown');
        const { reason } = a.knowledge;
        // What the owner is told to do must be safe whenever the launch arrives.
        for (const part of [/tries again by itself/, /access in place/, /keep every original file/, /launch may still arrive, even if nothing of this step runs now/, /lost, keep this run blocked until/]) assert.match(reason, part);
        assert.doesNotMatch(reason, /empty|create|replace|delete|remove|make sure that nothing/);
        assert.equal(s.writers(refs), 0, 'what the owner sees: nothing runs');
        const confirmed = attestEnded(a, { attemptId: a.id, revision: a.revision }, now, await s.workload.observe(ref)), replayed = replay();
        assert.ok('refused' in confirmed && confirmed.refused.includes(reason), JSON.stringify(confirmed));
        assert.ok('refused' in replayed && replayed.refused.includes(reason), JSON.stringify(replayed));
      }
      // As it says: the files come back as they were, and Rails tries again.
      await s.allow(ref);
      if (order === 'before') {
        await s.release();
        await until(() => s.writers(refs) === 1, 'the late launch');
        assert.equal(mayReplay([a]).ok, false);
      }
      assert.equal(await act(), 'revoke');
      if (order === 'before') {
        assert.ok(a.lifecycle.kind === 'running' && a.intent.kind === 'stop', JSON.stringify(a));
        assert.ok(s.writers(refs) === 1 && 'refused' in replay(), 'it is seen again and keeps its place');
      }
      await until(async () => a.lifecycle.kind === 'ended' || (await act(), false), 'the end');
      assert.equal(s.writers(refs), 0);
      assert.equal(a.lifecycle.kind === 'ended' && a.lifecycle.end.kind, order === 'before' ? 'exited' : 'never-started');
      assert.ok(!('refused' in replay()));
      if (order === 'after') await s.release();
      await s.workload.launch(next, s.plan);
      await until(() => s.writers(refs) === 1, 'the replay');
      await sleep(500);
      assert.deepEqual([s.writers(refs), s.starts(ref), s.starts(next)], [1, order === 'before' ? 1 : 0, 1]);
      await s.finish(next, 0);
      await until(() => s.writers(refs) === 0, 'the end of the replay');
    });
  }

  check('launches that arrive late start the work once, and a withdrawn one never', async (s) => {
    const kept = await s.attempt(), withdrawn = await s.attempt();
    await s.freeze();
    for (const ref of [kept, kept, withdrawn]) assert.equal((await s.workload.launch(ref, s.plan)).kind, 'unknown');
    assert.deepEqual(await s.workload.observe(kept), { kind: 'unclaimed' });
    assert.equal((await s.workload.revoke(withdrawn, 'cancelled')).kind, 'never-started');
    await s.thaw();
    for (let n = 0; n < 2; n++) await s.workload.launch(kept, s.plan);
    await started(s, kept);
    assert.equal(s.starts(kept), 1);
    assert.equal(s.starts(withdrawn), 0);
    await s.finish(kept, 0);
    assert.deepEqual(endingOf(await settled(s, kept)), { code: 0, stopped: false });
  });
}
