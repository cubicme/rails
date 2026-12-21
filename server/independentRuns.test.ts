// Runs progress independently: what one run waits for outside (the broker, its catalog, a terminal that does not answer) never
// holds up another run, nor the owner's decision on that same run. And what comes back late finds the run as it is then.

import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Assignment, RunnerRequest } from '../shared/broker';
import type { Context, Edge, Run, Step, Workflow } from '../shared/types';
import { createEngine } from './engine';
import { createLocks, type Lock } from './locks';
import { FakeBrokerClient, FakeFsm, FakeHarnessAdapters, FakeScriptRunner, FakeWorkload, MemoryStore } from './testing/fakes';

const agent = (id: string, extra: Partial<Step> = {}): Step => ({ id, name: id, kind: 'agent', model: 'opus', dispatch: `do ${id}`, script: '', position: { x: 0, y: 0 }, ...extra });
const script = (id: string): Step => ({ id, name: id, kind: 'script', model: '', dispatch: '', script: 'true', position: { x: 0, y: 0 } });
const split: Step = { id: 'split', name: 'split', kind: 'split', model: '', dispatch: '', script: '', position: { x: 0, y: 0 } };
const edge = (from: string, to: string, kind: 'always' | 'error' = 'always'): Edge => ({ id: `${from}->${to}`, from, to, rule: { kind } });

/** Holds every call that matches until it is let go. */
function holdCalls<A extends unknown[], R>(call: (...args: A) => Promise<R>, matches: (...args: A) => boolean = () => true) {
  const waiting: (() => void)[] = [];
  let arrived!: () => void;
  let open = false;
  const held = new Promise<void>((resolve) => { arrived = resolve; });
  const through = async (...args: A): Promise<R> => {
    if (!open && matches(...args)) {
      arrived();
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    return call(...args);
  };
  return { through, held, release() { open = true; for (const go of waiting.splice(0)) go(); } };
}

/** The engine's locks, and which runs are inside a decision at this instant. */
function watchedLocks() {
  const locks = createLocks();
  const inside = new Set<string>();
  const watched: Lock = Object.assign(
    <T>(key: string, fn: () => Promise<T>) => locks(key, async () => {
      inside.add(key);
      try { return await fn(); } finally { inside.delete(key); }
    }),
    { afterRelease: locks.afterRelease },
  );
  return { locks: watched, inside };
}

async function setup(t: TestContext) {
  const store = new MemoryStore();
  t.after(() => store.dispose());
  const broker = new FakeBrokerClient();
  const workload = new FakeWorkload();
  const { locks, inside } = watchedLocks();
  const deps = {
    store, broker, workload, terminalSocket: 'rails-test', legacy: createLegacyWorkload(), fsm: new FakeFsm(), harnesses: new FakeHarnessAdapters(), scripts: new FakeScriptRunner(),
    config: { port: 0, broker: { url: 'http://127.0.0.1:3002/broker' }, tickMs: 1000, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 },
    locks,
  };
  // Every report and hand-back, in every test here: whether the decision on its run still held the run when the broker was called.
  const runOf = new Map<string, string>();
  const requestRunner = broker.requestRunner.bind(broker);
  broker.requestRunner = async (request) => {
    const assignment = await requestRunner(request);
    if (assignment.kind === 'runner') runOf.set(assignment.runner.assignmentId, request.key.split('/')[0]);
    return assignment;
  };
  const report = broker.report.bind(broker);
  const calls: { assignmentId: string; status: string; inside: boolean }[] = [];
  broker.report = (assignmentId, given) => {
    calls.push({ assignmentId, status: given.status, inside: inside.has(runOf.get(assignmentId) ?? '') });
    return report(assignmentId, given);
  };
  t.after(() => {
    assert.deepEqual(calls.filter((call) => call.inside), [], 'the broker is called only once the decision has let go of the run');
  });
  const engine = createEngine(deps);
  const at = new Date().toISOString();
  const context: Context = { id: 'ctx', name: 'ctx', cwd: store.root, text: '', createdAt: at, updatedAt: at };
  await store.contexts.put(context);
  let made = 0;
  async function start(steps: Step[], edges: Edge[] = [], extra: Partial<Workflow> = {}): Promise<string> {
    const id = `wf-${++made}`;
    await store.workflows.put({ id, name: id, version: 1, initialStepId: steps[0].id, variables: [], steps, edges, createdAt: at, updatedAt: at, ...extra });
    return (await engine.start({ workflowId: id, contextId: 'ctx', request: '' })).id;
  }
  async function run(id: string): Promise<Run> {
    const found = await store.runs.get(id);
    assert.ok(found);
    return found;
  }
  async function finish(id: string, index: number, code = 0, output = ''): Promise<void> {
    const rec = (await run(id)).history[index];
    assert.equal(rec?.status, 'running', `step ${index} runs`);
    const dir = store.stepDir(id, index);
    await writeFile(path.join(dir, rec.kind === 'script' ? 'log.txt' : 'last.md'), output);
    workload.finishStep(dir, code);
  }
  /** Holds the broker's answers to the requests of run `id`. */
  function holdLookups(id: string) {
    const hold = holdCalls(broker.requestRunner.bind(broker), (request: RunnerRequest) => request.key.startsWith(`${id}/`));
    broker.requestRunner = hold.through;
    return hold;
  }
  function holdCatalog() {
    const hold = holdCalls(broker.catalog.bind(broker));
    broker.catalog = hold.through;
    return hold;
  }
  const launched = (id: string) => workload.steps.filter((s) => s.runId === id).map((s) => s.stepIndex);
  return { store, broker, workload, deps, engine, start, run, finish, holdLookups, holdCatalog, launched, reportCalls: calls };
}

/** Fails instead of waiting for ever. */
async function soon<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} waits for another run or for the broker`)), 2000); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Until then an earlier tick is still at it: a tick waits only for what it started itself. */
async function until(what: string, met: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await met()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${what} never happened`);
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

test('while the broker holds its answer for one run, another run finishes, Cancel returns at once, and the late runner is handed back', async (t) => {
  const h = await setup(t);
  const a = await h.start([agent('a')]);
  const b = await h.start([agent('b'), script('then')], [edge('b', 'then')]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  await until('the start of the other run', () => h.launched(b).length === 1);

  await h.finish(b, 0);
  await soon('a tick', h.engine.tick());
  await h.finish(b, 1);
  await soon('a tick', h.engine.tick());
  assert.equal((await h.run(b)).status, 'done');

  const cancelled = await soon('Cancel', h.engine.cancel(a));
  assert.equal(cancelled.status, 'cancelled');
  const before = await h.run(a);
  hold.release();
  await held;
  assert.deepEqual(await h.run(a), before, 'the late answer changes nothing');
  assert.deepEqual(h.launched(a), []);
  const key = `${a}/0`;
  assert.deepEqual(h.broker.requests.filter((r) => r.key === key).length, 1, 'asked once, whatever ticked meanwhile');
  const assignment = await h.broker.requestRunner({ key, model: 'opus' });
  assert.ok(assignment.kind === 'runner');
  assert.deepEqual(h.broker.reports.filter((r) => r.assignmentId === assignment.runner.assignmentId).map((r) => r.report.status), ['cancelled']);
});

test('a catalog that does not answer holds up neither another run nor Cancel, also when it is read for a tool that a step called', async (t) => {
  const h = await setup(t);
  const a = await h.start([agent('a')]);
  const b = await h.start([script('b')]);
  const c = await h.start([script('c')]);
  await h.store.workflows.put({ ...(await h.store.workflows.get('wf-1'))!, id: 'tool', name: 'tool' });
  const caller = await h.run(c);
  // A call that a step made, whose child has not started.
  caller.context.tools = [{ name: 'tool', workflowId: 'tool', fixed: {} }] as unknown as Context['tools'];
  caller.pending = [];
  caller.history = [{ index: 0, stepId: 'c', stepName: 'c', kind: 'script', context: caller.current, protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '' }, startedAt: caller.createdAt, finishedAt: caller.createdAt, exitCode: 0, status: 'succeeded', report: { vars: {} }, artifactsOut: [], called: 'child' }];
  caller.calls = [{ id: 'child', tool: 'tool', workflowId: 'tool', input: {}, stepIndex: 0, stepName: 'c', status: 'working', waiter: 0, answers: [], createdAt: caller.createdAt }];
  await h.store.runs.put(caller);

  const hold = h.holdCatalog();
  const held = h.engine.tick();
  await soon('the read', hold.held);
  await until('the start of the other run', () => h.launched(b).length === 1);
  await h.finish(b, 0);
  await soon('a tick', h.engine.tick());
  assert.equal((await h.run(b)).status, 'done');
  assert.equal((await soon('Cancel', h.engine.cancel(a))).status, 'cancelled');
  assert.equal((await soon('Pause of the caller', h.engine.pause(c))).pauseRequested, true);
  await h.engine.resume(c);
  hold.release();
  await held;
  await h.engine.tick();
  assert.deepEqual([h.launched(a), h.broker.requests.filter((r) => r.key.startsWith(a))], [[], []]);
  assert.deepEqual([(await h.run(c)).calls?.[0].childRunId, (await h.run('child')).parent?.runId], ['child', c], 'the tool started once the catalog was there');
});

test('a terminal that does not answer for one run holds up no other run, and the ticks that go by do not queue for it', async (t) => {
  const h = await setup(t);
  const a = await h.start([script('a')]);
  const b = await h.start([script('b')]);
  await h.engine.tick();
  let probes = 0;
  const hold = holdCalls(h.workload.observe, ({ stepDir }) => stepDir === h.store.stepDir(a, 0) && ++probes > 0);
  h.workload.observe = hold.through;
  const held = h.engine.tick();
  await soon('the probe', hold.held);
  await h.finish(b, 0);
  for (let i = 0; i < 5; i++) await soon('a tick', h.engine.tick());
  assert.equal((await h.run(b)).status, 'done');
  hold.release();
  await held;
  assert.equal(probes, 1);
  await h.finish(a, 0);
  await h.engine.tick();
  assert.equal((await h.run(a)).status, 'done', 'the run goes on once its terminal answers');
});

test('a run goes on while its own lookup is out: siblings finish, but nothing takes the index that the lookup reserved', async (t) => {
  const h = await setup(t);
  const a = await h.start([split, script('one'), agent('two', { bindings: { model: 'm' } }), agent('after')], [edge('split', 'one'), edge('split', 'two'), edge('one', 'after')],
    { variables: [{ name: 'm', type: 'model', default: 'opus' }] });
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  const asked = (await h.run(a)).pending.find((e) => e.stepId === 'two')!;
  await h.finish(a, 1, 0, 'VARS: {"m":"gpt-6-astra","seen":"late"}');
  await soon('a tick', h.engine.tick());
  await soon('a tick', h.engine.tick());
  let r = await h.run(a);
  assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['split', 'succeeded'], ['one', 'succeeded']]);
  assert.deepEqual(r.pending, [asked, { stepId: 'after', from: 1 }], 'the next step waits behind the lookup, which is as it was sent');
  hold.release();
  await held;
  r = await h.run(a);
  assert.deepEqual(r.history.map((x) => [x.index, x.stepId]), [[0, 'split'], [1, 'one'], [2, 'two'], [3, 'after']]);
  assert.deepEqual(h.broker.requests.map((q) => q.key), [`${a}/2`, `${a}/3`], 'one key for each');
  assert.deepEqual([r.history[2].runner?.model, r.history[2].context.vars.seen, r.history[3].context.vars.seen], ['opus', undefined, 'late'], 'the lookup runs with what it was decided with');
  assert.equal(r.current.vars.seen, 'late', 'what the sibling reported meanwhile is kept');
  assert.deepEqual(h.launched(a), [1, 2, 3]);
});

test('a catalog that cannot be read while a lookup is out does not fail the run: the answer still starts the step', async (t) => {
  const h = await setup(t);
  const a = await h.start([agent('a')]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  h.broker.catalog = async () => { throw new Error('broker: catalog read failed'); };
  await soon('a tick', quiet(() => h.engine.tick()));
  hold.release();
  await held;
  const r = await h.run(a);
  assert.deepEqual([r.status, r.error, r.history.map((x) => x.status), h.launched(a)], ['running', undefined, ['running'], [0]]);
});

test('a runner that arrives after a sibling failed the run is handed back; Resume asks with the same key and starts the step once', async (t) => {
  const h = await setup(t);
  const a = await h.start([split, script('one'), agent('two')], [edge('split', 'one'), edge('split', 'two')]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  await h.finish(a, 1, 3);
  await soon('a tick', quiet(() => h.engine.tick()));
  const failed = await h.run(a);
  assert.equal(failed.status, 'failed');
  const kept = failed.resumePoint?.pending.find((e) => e.stepId === 'two')?.selection;
  assert.equal(kept?.kind === 'asking' && kept.request.key, `${a}/2`);
  hold.release();
  await held;
  assert.deepEqual(await h.run(a), failed);
  assert.deepEqual([h.launched(a), h.broker.reports.map((r) => r.report.status)], [[1], ['cancelled']]);

  await h.engine.resume(a, { expectedUpdatedAt: failed.updatedAt });
  await h.engine.tick();
  const r = await h.run(a);
  assert.deepEqual(r.history.filter((x) => x.stepId === 'two').map((x) => [x.index, x.status, x.runner?.assignmentId]), [[2, 'running', 'asg-1']]);
  assert.deepEqual(h.broker.requests.map((q) => q.key), [`${a}/2`, `${a}/2`]);
  assert.deepEqual(h.launched(a).filter((i) => i === 2), [2]);
});

test('Resume before the answer is there does not ask again: the answer that is on its way starts the step, once', async (t) => {
  const h = await setup(t);
  const a = await h.start([split, script('one'), agent('two')], [edge('split', 'one'), edge('split', 'two')]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  await h.finish(a, 1, 3);
  await soon('a tick', quiet(() => h.engine.tick()));
  await soon('Resume', h.engine.resume(a, { expectedUpdatedAt: (await h.run(a)).updatedAt }));
  await soon('a tick', h.engine.tick());
  hold.release();
  await held;
  await h.engine.tick();
  assert.deepEqual(h.broker.requests.map((q) => q.key), [`${a}/2`]);
  assert.deepEqual((await h.run(a)).history.slice(2).map((x) => [x.stepId, x.status]), [['two', 'running'], ['one', 'running']]);
  assert.deepEqual(h.broker.reports, []);
});

for (const [answer, set] of [
  ['a runner', () => {}],
  ['a refusal', (h: { broker: FakeBrokerClient }, key: string) => h.broker.answers.set(key, { kind: 'none', reason: 'out' } as Assignment)],
  ['an error', (h: { broker: FakeBrokerClient }) => { h.broker.afterDecide = () => { h.broker.afterDecide = undefined; throw new Error('connection reset'); }; }],
] as const) {
  test(`Pause during a lookup returns at once, and ${answer} that comes back then starts and ends nothing; Resume sends the same request`, async (t) => {
    const h = await setup(t);
    const a = await h.start([agent('a')]);
    set(h, `${a}/0`);
    const hold = h.holdLookups(a);
    const held = h.engine.tick();
    await soon('the lookup', hold.held);
    const [asked] = (await h.run(a)).pending;
    assert.equal((await soon('Pause', h.engine.pause(a))).pauseRequested, true);
    hold.release();
    await held;
    await h.engine.tick();
    let r = await h.run(a);
    const kept = answer === 'a runner' ? { ...asked, selection: { ...asked.selection, assignmentId: 'asg-1' } } : asked;
    assert.deepEqual([r.status, r.history, r.pending, h.launched(a), h.broker.reports], ['paused', [], [kept], [], []]);
    await h.engine.resume(a);
    await quiet(() => h.engine.tick());
    r = await h.run(a);
    assert.deepEqual(h.broker.requests.map((q) => q.key), [`${a}/0`, `${a}/0`]);
    assert.deepEqual([r.history.length, r.history[0].status, h.launched(a).length], answer === 'a refusal' ? [1, 'failed', 0] : [1, 'running', 1]);
  });
}

test('an answer that arrives after another one for the same key was used changes nothing and does not close the runner in use', async (t) => {
  const h = await setup(t);
  const a = await h.start([agent('a')]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  // Rails restarts: the new engine sends the saved request again. The answer to the first one is still on its way.
  h.broker.requestRunner = FakeBrokerClient.prototype.requestRunner.bind(h.broker);
  await createEngine(h.deps).tick();
  const started = await h.run(a);
  assert.deepEqual([started.history.length, started.history[0].status], [1, 'running']);
  hold.release();
  await held;
  assert.deepEqual(await h.run(a), started);
  assert.deepEqual([h.launched(a), h.broker.reports], [[0], []]);
});

test('ticks that overlap start each step of each run once', async (t) => {
  const h = await setup(t);
  const runs = await Promise.all([1, 2, 3].map(() => h.start([split, agent('one'), script('two'), agent('three')], [edge('split', 'one'), edge('split', 'two'), edge('split', 'three')])));
  const ask = h.broker.requestRunner.bind(h.broker);
  h.broker.requestRunner = async (request) => { await new Promise((resolve) => setTimeout(resolve, 5)); return ask(request); };
  const ticks: Promise<void>[] = [];
  for (let i = 0; i < 12; i++) {
    ticks.push(h.engine.tick());
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await Promise.all(ticks);
  for (const id of runs) {
    assert.deepEqual(h.launched(id), [1, 2, 3]);
    assert.deepEqual((await h.run(id)).history.map((x) => x.stepId), ['split', 'one', 'two', 'three']);
  }
  assert.equal(new Set(h.broker.requests.map((q) => q.key)).size, h.broker.requests.length);
});

test('two branches that the broker refuses until a time that has passed each ask once in a tick', async (t) => {
  const h = await setup(t);
  const a = await h.start([split, agent('one'), agent('two')], [edge('split', 'one'), edge('split', 'two')]);
  const decide = h.broker.decide.bind(h.broker);
  h.broker.decide = () => ({ kind: 'none', reason: 'out', retryAt: new Date(Date.now() - 60_000).toISOString() });
  await soon('a tick', h.engine.tick());
  assert.equal(h.broker.requests.length, 2);
  await soon('a tick', h.engine.tick());
  assert.equal(h.broker.requests.length, 4);
  h.broker.decide = decide;
  await h.engine.tick();
  assert.deepEqual((await h.run(a)).history.map((x) => [x.stepId, x.status]), [['split', 'succeeded'], ['one', 'running'], ['two', 'running']]);
});

/** A runner that was assigned while the run was paused: its branch waits for Resume, next to a script that runs. */
/** `beside`: the scripts that run while the agent step waits for its runner. */
async function pausedWithRunner(t: TestContext, beside = ['one']) {
  const h = await setup(t);
  const a = await h.start([split, ...beside.map(script), agent('two')], [...beside, 'two'].map((id) => edge('split', id)));
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  await h.engine.pause(a);
  hold.release();
  await held;
  await h.engine.tick();
  assert.deepEqual([h.launched(a), h.broker.reports], [beside.map((_, i) => i + 1), []], 'nothing starts and nothing is handed back while the run is paused');
  const statuses = () => h.broker.reports.map((r) => [r.assignmentId, r.report.status]);
  return { ...h, a, statuses };
}

for (const reader of ['the same engine', 'a fresh engine'] as const) {
  test(`Cancel hands back the runner that came while the run was paused, once, with ${reader}`, async (t) => {
    const h = await pausedWithRunner(t);
    const engine = reader === 'a fresh engine' ? createEngine(h.deps) : h.engine;
    assert.equal((await engine.cancel(h.a)).status, 'cancelled');
    await engine.tick();
    assert.deepEqual(h.statuses(), [['asg-1', 'cancelled']]);
    assert.deepEqual([h.broker.requests.length, h.launched(h.a)], [1, [1]], 'no runner is asked for to hand one back');
  });

  test(`a sibling's failure hands back the runner that came while the run was paused, once, with ${reader}; Resume still uses its key`, async (t) => {
    const h = await pausedWithRunner(t);
    const engine = reader === 'a fresh engine' ? createEngine(h.deps) : h.engine;
    await h.finish(h.a, 1, 3);
    await quiet(() => engine.tick());
    const failed = await h.run(h.a);
    assert.equal(failed.status, 'failed');
    assert.deepEqual(h.statuses(), [['asg-1', 'cancelled']]);
    await engine.resume(h.a, { expectedUpdatedAt: failed.updatedAt });
    await engine.tick();
    assert.deepEqual(h.broker.requests.map((q) => q.key), [`${h.a}/2`, `${h.a}/2`]);
    assert.deepEqual(h.launched(h.a).filter((i) => i === 2), [2]);
    await h.finish(h.a, 2);
    await engine.tick();
    assert.deepEqual(h.statuses(), [['asg-1', 'cancelled'], ['asg-1', 'succeeded']]);
  });
}

test('Cancel right after Resume of a failed run does not hand the same runner back again', async (t) => {
  const h = await pausedWithRunner(t);
  await h.finish(h.a, 1, 3);
  await quiet(() => h.engine.tick());
  await h.engine.resume(h.a, { expectedUpdatedAt: (await h.run(h.a)).updatedAt });
  await h.engine.cancel(h.a);
  assert.deepEqual([h.statuses(), h.broker.requests.length], [[['asg-1', 'cancelled']], 1]);
});

test('a failure saved just before a crash still hands back the runner that came while the run was paused', async (t) => {
  const h = await pausedWithRunner(t, ['one', 'other']);
  const { stop } = h.workload;
  const put = h.store.runs.put.bind(h.store.runs);
  let dead = false;
  h.workload.stop = async (ref) => { dead = true; return stop(ref); };
  h.store.runs.put = async (run) => { if (dead) throw new Error('Rails is dead'); await put(run); };
  await h.finish(h.a, 1, 3);
  await quiet(() => h.engine.tick());
  const decided = await h.run(h.a);
  assert.deepEqual([decided.status, decided.error, h.statuses()], ['running', 'step exited 3', []], 'the failure is saved, its end is not, and nothing is reported before that');
  dead = false;
  h.workload.stop = stop;
  h.store.runs.put = put;
  await quiet(() => createEngine(h.deps).tick());
  assert.deepEqual([(await h.run(h.a)).status, h.statuses()], ['failed', [['asg-1', 'cancelled']]]);
});

for (const rejected of [0, 1, 2, 3, 4]) {
  test(`after ${rejected} rejected write(s) of a run's failure, the write that succeeds hands back the unused runner once, and none before it does`, async (t) => {
    const h = await pausedWithRunner(t);
    const put = h.store.runs.put.bind(h.store.runs);
    const writes: string[] = [];
    h.store.runs.put = async (run) => {
      if (run.status === 'failed') {
        assert.deepEqual(h.statuses(), [], 'nothing is reported before the failure is saved');
        writes.push(writes.length < rejected ? 'rejected' : 'saved');
        if (writes.at(-1) === 'rejected') throw new Error('EACCES');
      }
      await put(run);
    };
    await h.finish(h.a, 1, 3);
    await quiet(() => h.engine.tick());
    // Later ticks come from an engine that knows only what was saved.
    const fresh = createEngine(h.deps);
    for (let i = 0; i < 3; i++) await quiet(() => fresh.tick());
    assert.deepEqual(writes, [...Array<string>(rejected).fill('rejected'), 'saved']);
    const r = await h.run(h.a);
    assert.deepEqual([r.status, r.error, h.statuses()], ['failed', 'step exited 3', [['asg-1', 'cancelled']]]);
    assert.ok(!JSON.stringify(r).includes('asg-1'), 'the recovery point does not name the returned runner');
    assert.deepEqual([h.broker.requests.length, h.launched(h.a)], [1, [1]]);
  });
}

test('Cancel again after its write was rejected hands back the unused runner once', async (t) => {
  const h = await pausedWithRunner(t);
  const put = h.store.runs.put.bind(h.store.runs);
  h.store.runs.put = async () => { throw new Error('EACCES'); };
  await assert.rejects(h.engine.cancel(h.a), /EACCES/);
  assert.deepEqual(h.statuses(), []);
  h.store.runs.put = put;
  assert.equal((await h.engine.cancel(h.a)).status, 'cancelled');
  await h.engine.tick();
  assert.deepEqual([h.statuses(), h.broker.requests.length, h.launched(h.a)], [[['asg-1', 'cancelled']], 1, [1]]);
});

test('Cancel while the runner that is known already is asked for again hands it back once', async (t) => {
  const h = await pausedWithRunner(t);
  const again = h.holdLookups(h.a);
  await h.engine.resume(h.a);
  const held = h.engine.tick();
  await soon('the second lookup', again.held);
  assert.equal((await soon('Cancel', h.engine.cancel(h.a))).status, 'cancelled');
  assert.deepEqual(h.statuses(), [['asg-1', 'cancelled']], 'it does not depend on the second answer');
  again.release();
  await held;
  assert.deepEqual([h.statuses(), h.launched(h.a)], [[['asg-1', 'cancelled']], [1]]);
});

test('a runner that is known already is handed back when asking for it again fails the run', async (t) => {
  const h = await pausedWithRunner(t);
  await h.engine.resume(h.a);
  h.broker.requestRunner = async () => { throw new Error('connection reset'); };
  await quiet(() => h.engine.tick());
  const r = await h.run(h.a);
  assert.deepEqual([r.status, r.error, h.statuses()], ['failed', 'connection reset', [['asg-1', 'cancelled']]]);
});

test('a runner whose step cannot be prepared any more is handed back', async (t) => {
  const h = await setup(t);
  const cwd = path.join(h.store.root, 'work');
  await mkdir(cwd);
  const a = await h.start([agent('a', { cwd })]);
  const hold = h.holdLookups(a);
  const held = h.engine.tick();
  await soon('the lookup', hold.held);
  await rm(cwd, { recursive: true });
  hold.release();
  await quiet(() => held);
  assert.deepEqual([(await h.run(a)).status, h.launched(a), h.broker.reports.map((r) => r.report.status)], ['failed', [], ['cancelled']]);
});

test('a hand-back that is slow on its way does not replace what the resumed attempt reports, and holds up nothing', async (t) => {
  const h = await setup(t);
  const a = await h.start([split, script('one'), agent('two')], [edge('split', 'one'), edge('split', 'two')]);
  const lookup = h.holdLookups(a);
  const asking = h.engine.tick();
  await soon('the lookup', lookup.held);
  const post = holdCalls(h.broker.report.bind(h.broker), (_id, report) => report.status === 'cancelled');
  h.broker.report = post.through;
  await h.finish(a, 1, 3);
  await quiet(() => h.engine.tick());
  lookup.release();
  await soon('the answer', asking);
  await soon('the hand-back', post.held);

  await soon('Resume', h.engine.resume(a, { expectedUpdatedAt: (await h.run(a)).updatedAt }));
  await soon('a tick', h.engine.tick());
  const b = await h.start([agent('b')]);
  await soon('a tick', h.engine.tick());
  await h.finish(b, 0);
  await h.finish(a, 2);
  await h.finish(a, 3);
  await soon('a tick', h.engine.tick());
  assert.deepEqual([(await h.run(a)).status, (await h.run(b)).status], ['done', 'done']);
  assert.deepEqual(h.broker.reports.map((r) => [r.assignmentId, r.report.status]), [['asg-2', 'succeeded']], 'another assignment does not wait');
  post.release();
  await until('the report of the attempt', () => h.broker.reports.length === 3);
  // The broker keeps the report that arrives last.
  const last = h.broker.reports.filter((r) => r.assignmentId === 'asg-1').at(-1)!.report;
  assert.deepEqual([last.status, last.exitCode], ['succeeded', 0]);
});

/**
 * S1-R3. A decision keeps the run's lock while it saves; what it tells the broker starts only once it lets go, also the first report
 * of an assignment. Watched at the instant the broker is called (setup), for an attempt that ends, a Cancel, a command that cannot be
 * rendered, and an assignment that the end of a run lets go.
 */
for (const how of ['an attempt that ends', 'Cancel', 'a command that cannot be rendered', 'a runner that the end of a run lets go'] as const) {
  test(`S1-R3: the report of ${how} is sent after the decision lets go of the run`, async (t) => {
    const h = await setup(t);
    let id: string;
    let expected: string[];
    if (how === 'a runner that the end of a run lets go') {
      id = await h.start([split, script('one'), agent('two')], [edge('split', 'one'), edge('split', 'two')]);
      const lookup = h.holdLookups(id);
      const asking = h.engine.tick();
      await soon('the lookup', lookup.held);
      await h.engine.pause(id);
      lookup.release();
      await asking;
      await h.finish(id, 1, 3);
      await quiet(() => h.engine.tick());
      expected = ['cancelled'];
    } else {
      if (how === 'a command that cannot be rendered') h.deps.harnesses.get('claude').commandError = 'no {model_args} placeholder';
      id = await h.start([agent('a')]);
      await quiet(() => h.engine.tick());
      if (how === 'an attempt that ends') {
        await h.finish(id, 0);
        await h.engine.tick();
        expected = ['succeeded'];
      } else if (how === 'Cancel') {
        await h.engine.cancel(id);
        expected = ['cancelled'];
      } else expected = ['failed'];
    }
    await until('the report', () => h.reportCalls.length === expected.length);
    assert.deepEqual(h.reportCalls, expected.map((status) => ({ assignmentId: 'asg-1', status, inside: false })));
    assert.deepEqual(h.broker.reports.map((r) => r.report.status), expected);
  });
}
