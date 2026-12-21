import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createBrokerClient } from './brokerClient';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import { FakeBrokerClient, FakeHarnessAdapters, FakeScriptRunner, FakeWorkload, MemoryStore } from './testing/fakes';

// Use the HTTP client's real cache with a broker that can change between Start and dispatch.
async function start(t: TestContext) {
  const store = new MemoryStore();
  t.after(() => store.dispose());
  const remote = new FakeBrokerClient();
  const workload = new FakeWorkload();
  const url = 'http://127.0.0.1:3002/broker';
  const time = new Date('2026-12-14T15:00:00Z');
  const reads = { count: 0, unavailable: false };
  const reports: string[] = [];
  const broker = createBrokerClient(url, {
    now: () => time,
    fetch: async (input, options) => {
      const path = String(input).slice(url.length);
      if (path === '/catalog') {
        reads.count++;
        if (reads.unavailable) return new Response(null, { status: 503 });
        return Response.json(await remote.catalog());
      }
      if (path === '/runners') return Response.json(await remote.requestRunner(JSON.parse(String(options?.body))));
      assert.match(path, /^\/runners\/.+\/report$/);
      reports.push(path);
      return new Response(null, { status: 204 });
    },
  });
  const engine = createEngine({
    store, broker, workload, terminalSocket: 'rails-test', legacy: createLegacyWorkload(), fsm: createFsm(), harnesses: new FakeHarnessAdapters(), scripts: new FakeScriptRunner(),
    config: { port: 0, broker: { url }, tickMs: 1000, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 },
  });
  const dates = { createdAt: time.toISOString(), updatedAt: time.toISOString() };
  await store.contexts.put({ ...dates, id: 'ctx', name: 'ctx', personal: true, cwd: store.root, text: '' });
  await store.workflows.put({
    ...dates, id: 'wf', name: 'wf', version: 1, initialStepId: 'review', variables: [], edges: [],
    steps: [{ id: 'review', name: 'Review', kind: 'agent', model: 'opus', dispatch: 'review', script: '', position: { x: 0, y: 0 } }],
  });
  const { id } = await engine.start({ workflowId: 'wf', contextId: 'ctx', request: '' });
  const personal = remote.catalogValue.accounts.find(account => account.id === 'claude-personal');
  assert.ok(personal);
  personal.id = 'replacement';
  async function tick() {
    await engine.tick();
    const run = await store.runs.get(id);
    assert.ok(run);
    return run;
  }
  return { id, engine, remote, workload, reads, reports, time, tick };
}

for (const age of [10_000, 61_000]) {
  test(`dispatch accepts a new personal login with a ${age}ms old catalog and one assignment`, async t => {
    const h = await start(t);
    h.time.setTime(h.time.getTime() + age);
    const run = await h.tick();
    assert.equal(run.status, 'running', run.error);
    assert.equal(run.history[0].runner?.account, 'replacement');
    assert.equal(h.reads.count, 2);
    assert.equal(h.remote.requests.length, 1);
    assert.equal(h.workload.steps.length, 1);
    assert.deepEqual(h.reports, []);
  });
}

test('a failed catalog refresh hands the runner back, keeps the reservation for Resume and never launches an unverified runner', async t => {
  const h = await start(t);
  h.reads.unavailable = true;
  const failed = await h.tick();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /catalog read failed: HTTP 503/);
  const saved = failed.resumePoint?.pending[0].selection;
  assert.ok(saved?.kind === 'asking');
  assert.deepEqual(saved.request, h.remote.requests[0]);
  assert.equal(h.workload.steps.length, 0);
  assert.deepEqual(h.reports, ['/runners/asg-1/report'], 'the run may never be resumed');
  h.reads.unavailable = false;
  await h.engine.resume(h.id, { expectedUpdatedAt: failed.updatedAt });
  const resumed = await h.tick();
  assert.equal(resumed.history[0].runner?.account, 'replacement');
  assert.deepEqual(h.remote.requests, [saved.request, saved.request]);
  assert.equal(h.workload.steps.length, 1);
  assert.equal(h.reports.length, 1);
});

test('a fresh catalog that still excludes the assigned login closes it once without launching', async t => {
  const h = await start(t);
  h.remote.afterDecide = () => { h.remote.catalogValue.accounts = []; };
  const failed = await h.tick();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /replacement does not serve personal steps/);
  assert.equal(failed.resumePoint, null);
  assert.equal(h.reads.count, 2);
  assert.equal(h.remote.requests.length, 1);
  assert.equal(h.reports.length, 1);
  assert.equal(h.workload.steps.length, 0);
});
