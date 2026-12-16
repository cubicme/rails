// What every TerminalHost and every WorkloadPort must do, so that a test that uses a fake is a test of the real thing as well.
// The fakes run these in fakes.test.ts, the real adapters next to their own tests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EndingSoFar, Observation } from '../../shared/attempt';
import type { AttemptRef, TerminalHost, TerminalPlan, TerminalSession, TerminalWindow, WorkloadPort } from '../interfaces';

export async function until(check: () => unknown, what: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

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
  /** Another server takes the path, with the same session, window and pane ids. */
  replace(): Promise<void>;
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
    assert.deepEqual(await s.host.find(s.socket, 'a'), { kind: 'found', terminal: { server: first.server, session: first.session } });
    assert.deepEqual(await s.host.find(s.socket, 'c'), { kind: 'missing' });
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
    assert.deepEqual(await s.host.locate(s.socket, { id: twin.pane, pid: twin.panePid }), { kind: 'found', window: twin });
    assert.deepEqual(await s.host.locate(s.socket, { id: twin.pane, pid: first.panePid }), { kind: 'missing' });
  });

  check('a lost socket is repaired on the same server, also for the next window', async (s) => {
    const a = await s.show('a', '0-x');
    for (const again of [async () => s.host.repair(a.server), async () => { assert.deepEqual((await s.show('b', '0-x')).server, a.server); return s.host.probe(a.server); }]) {
      await s.lose();
      const lost = await s.host.probe(a.server);
      assert.ok(lost.kind === 'disconnected' && lost.repairable && lost.why, JSON.stringify(lost));
      assert.equal((await s.host.rename(a, { text: 'new', revision: 5 })).kind, 'failed');
      assert.equal((await s.host.sendExit(a)).kind, 'not-sent');
      assert.equal((await s.host.find(s.socket, 'a')).kind, 'unknown', 'what cannot be reached is not missing');
      assert.equal((await s.host.locate(s.socket, { id: a.pane, pid: a.panePid })).kind, 'unknown');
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
    assert.equal((await s.host.rename(a, { text: 'stolen', revision: 1 })).kind, 'failed');
    assert.equal((await s.host.sendExit(a)).kind, 'not-sent');
    assert.deepEqual(await s.host.locate(s.socket, { id: a.pane, pid: a.panePid }), { kind: 'missing' });
    assert.deepEqual(await s.host.find(s.socket, 'a'), { kind: 'missing' });
    assert.deepEqual(await s.names(), before);
    assert.deepEqual(await s.strayKeys(), []);
  });

  check('a frozen server is out of reach, not gone, and gets no other one in its place', async (s) => {
    const a = await s.show('a', '0-x');
    await s.freeze();
    const frozen = await s.host.probe(a.server);
    assert.ok(frozen.kind === 'disconnected' && !frozen.repairable && frozen.why, JSON.stringify(frozen));
    assert.deepEqual(await s.host.repair(a.server), frozen);
    assert.equal((await s.host.open({ socket: s.socket, runId: 'b', label: '0-x', cwd: '/tmp', argv: ['/usr/bin/true'] })).kind, 'unknown');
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
  attempt(): Promise<AttemptRef>;
  /** Like attempt(), but nothing was ever prepared. */
  unprepared(): AttemptRef;
  plan: TerminalPlan;
  finish(ref: AttemptRef, code: number): Promise<void>;
  /** How often the command was started. */
  starts(ref: AttemptRef): number;
  /** Launches are not answered until `thaw`, and arrive then. */
  freeze(): Promise<void>;
  thaw(): Promise<void>;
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
    assert.equal((await s.workload.launch(ref, s.plan)).kind, 'sent');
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
    assert.equal(s.starts(ref), 0);
  });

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
