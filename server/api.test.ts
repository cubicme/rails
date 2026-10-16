import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { RunSummary, StepLog } from '../shared/api';
import type { AgentId, AgentUsage, Context, Run, StepRecord, Workflow } from '../shared/types';
import { apiErrorHandler, createApi } from './api';
import type { AgentAllocator, Collection, RunService, StartRunOptions, Store } from './interfaces';

// ---------------------------------------------------------------------------
// In-memory fakes
// ---------------------------------------------------------------------------

class MemCollection<T extends { id: string }> implements Collection<T> {
  items = new Map<string, T>();
  failList?: Error;
  async list(): Promise<T[]> {
    if (this.failList) throw this.failList;
    return [...this.items.values()].map((v) => structuredClone(v));
  }
  async get(id: string): Promise<T | undefined> {
    const item = this.items.get(id);
    return item && structuredClone(item);
  }
  async put(item: T): Promise<void> {
    this.items.set(item.id, structuredClone(item));
  }
  async remove(id: string): Promise<void> {
    this.items.delete(id);
  }
}

class FakeStore implements Store {
  contexts = new MemCollection<Context>();
  workflows = new MemCollection<Workflow>();
  runs = new MemCollection<Run>();
  runDir(runId: string): string {
    return `/fake/runs/${runId}`;
  }
  stepDir(runId: string, index: number): string {
    return `/fake/runs/${runId}/steps/${index}`;
  }
}

const USAGE: Record<AgentId, AgentUsage> = {
  claude: { used: 3, quota: 1000, weekStart: '2026-10-12' },
  codex: { used: 7, quota: 500, weekStart: '2026-10-12' },
};

class FakeAllocator implements AgentAllocator {
  async allocate() {
    return { agent: 'claude' as AgentId, preferred: 'claude' as AgentId, isFallback: false, reason: 'preferred' };
  }
  async recordUsage(): Promise<void> {}
  async usage() {
    return structuredClone(USAGE);
  }
}

type Action = 'pause' | 'resume' | 'cancel';

class FakeRuns implements RunService {
  calls: Array<{ method: string; args: unknown[] }> = [];
  /** Error to throw from the next call of the given method. */
  failNext: Partial<Record<Action | 'start', unknown>> = {};
  constructor(private store: FakeStore) {}

  private takeFailure(method: Action | 'start'): void {
    const err = this.failNext[method];
    if (err !== undefined) {
      delete this.failNext[method];
      throw err;
    }
  }

  async start(opts: StartRunOptions): Promise<Run> {
    this.calls.push({ method: 'start', args: [opts] });
    this.takeFailure('start');
    const workflow = (await this.store.workflows.get(opts.workflowId))!;
    const context = (await this.store.contexts.get(opts.contextId))!;
    const run = makeRun({
      id: 'run-started',
      workflowId: workflow.id,
      workflow,
      contextId: context.id,
      context,
      initialDispatch: opts.initialDispatch,
      pendingStepId: workflow.initialStepId,
    });
    await this.store.runs.put(run);
    return run;
  }
  private async act(method: Action, runId: string, patch: Partial<Run>): Promise<Run> {
    this.calls.push({ method, args: [runId] });
    this.takeFailure(method);
    const run = { ...(await this.store.runs.get(runId))!, ...patch };
    await this.store.runs.put(run);
    return run;
  }
  pause(runId: string) {
    return this.act('pause', runId, { pauseRequested: true });
  }
  resume(runId: string) {
    return this.act('resume', runId, { pauseRequested: false, status: 'running' });
  }
  cancel(runId: string) {
    return this.act('cancel', runId, { status: 'cancelled' });
  }
  async tick(): Promise<void> {}
  async stepLog(runId: string, index: number, tailBytes?: number): Promise<string> {
    this.calls.push({ method: 'stepLog', args: [runId, index, tailBytes] });
    return `log of ${runId}/${index}`;
  }
  attachCommand(runId: string): string {
    return `tmux attach -t wf-${runId}`;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const T0 = '2026-10-01T10:00:00.000Z';

function makeWorkflow(over: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-1',
    name: 'Implement and review',
    version: 3,
    initialStepId: 'implement',
    steps: [
      { id: 'implement', name: 'Implement', kind: 'agent', agent: 'claude', dispatch: 'Do it', script: '', position: { x: 0, y: 0 } },
      { id: 'review', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'Check it', script: '', position: { x: 200, y: 0 } },
    ],
    edges: [{ id: 'e1', from: 'implement', to: 'review', outcome: '' }],
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function makeContext(over: Partial<Context> = {}): Context {
  return { id: 'ctx-1', name: 'Rails repo', cwd: '/tmp/repo', text: '', createdAt: T0, updatedAt: T0, ...over };
}

function makeRecord(over: Partial<StepRecord>): StepRecord {
  return {
    index: 0,
    stepId: 'implement',
    stepName: 'Implement',
    preferredAgent: 'claude',
    agent: 'claude',
    allocationReason: 'preferred',
    startedAt: T0,
    status: 'succeeded',
    ...over,
  };
}

function makeRun(over: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    workflowId: 'wf-1',
    workflow: makeWorkflow(),
    contextId: 'ctx-1',
    context: makeContext(),
    initialDispatch: '',
    status: 'running',
    vars: {},
    pendingStepId: null,
    pauseRequested: false,
    history: [],
    tmuxSession: 'wf-run-1',
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function validWorkflowInput() {
  const { name, initialStepId, steps, edges } = makeWorkflow();
  return { name, initialStepId, steps, edges };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Reply<T = any> {
  status: number;
  body: T;
}

async function setup(t: TestContext) {
  const store = new FakeStore();
  const allocator = new FakeAllocator();
  const runs = new FakeRuns(store);
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api', createApi({ store, allocator, runs }));
  app.use(apiErrorHandler);

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  async function call<T = any>(method: string, path: string, body?: unknown, rawBody?: string): Promise<Reply<T>> {
    const res = await fetch(base + path, {
      method,
      headers: body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  return { store, runs, call };
}

function assertError(reply: Reply, status: number, pattern?: RegExp): void {
  assert.equal(reply.status, status, `expected ${status}, got ${reply.status}: ${JSON.stringify(reply.body)}`);
  assert.equal(typeof reply.body?.error, 'string');
  if (pattern) assert.match(reply.body.error, pattern);
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

test('contexts: rejects invalid input with 400', async (t) => {
  const { call, store } = await setup(t);
  assertError(await call('POST', '/contexts', {}), 400, /name must be a non-empty string.*cwd must be a non-empty string/);
  assertError(await call('POST', '/contexts', { name: 'x', cwd: '   ' }), 400, /cwd/);
  assertError(await call('POST', '/contexts', { name: '', cwd: '/tmp' }), 400, /name/);
  assertError(await call('POST', '/contexts', { name: 'x', cwd: '/tmp', text: 5 }), 400, /text must be a string/);
  assertError(await call('POST', '/contexts', [{ name: 'x', cwd: '/tmp' }]), 400, /JSON object/);
  assert.equal(store.contexts.items.size, 0);
});

test('contexts: create, list, update and delete', async (t) => {
  const { call } = await setup(t);
  const created = await call<Context>('POST', '/contexts', { name: ' Repo ', cwd: '/tmp/repo', text: 'notes' });
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Repo');
  assert.equal(created.body.text, 'notes');
  assert.ok(created.body.id && created.body.createdAt && created.body.updatedAt);

  const listed = await call<Context[]>('GET', '/contexts');
  assert.deepEqual(listed.body, [created.body]);

  const updated = await call<Context>('PUT', `/contexts/${created.body.id}`, { name: 'Repo 2', cwd: '/tmp/other', text: '' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.id, created.body.id);
  assert.equal(updated.body.createdAt, created.body.createdAt);
  assert.equal(updated.body.cwd, '/tmp/other');

  assertError(await call('PUT', '/contexts/nope', { name: 'a', cwd: '/b' }), 404);
  assert.equal((await call('DELETE', `/contexts/${created.body.id}`)).status, 204);
  assertError(await call('DELETE', `/contexts/${created.body.id}`), 404);
});

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

test('workflows: rejects invalid definitions with 400', async (t) => {
  const { call, store } = await setup(t);
  const base = validWorkflowInput();
  const step0 = base.steps[0];
  const cases: Array<[string, unknown, RegExp]> = [
    ['empty name', { ...base, name: ' ' }, /name must be a non-empty string/],
    ['steps not array', { ...base, steps: {} }, /steps must be an array/],
    ['edges not array', { ...base, edges: undefined }, /edges must be an array/],
    ['bad kind', { ...base, steps: [{ ...step0, kind: 'human' }, base.steps[1]] }, /steps\[0\]\.kind/],
    ['bad agent', { ...base, steps: [{ ...step0, agent: 'gpt' }, base.steps[1]] }, /steps\[0\]\.agent must be one of: claude, codex/],
    ['missing dispatch', { ...base, steps: [{ ...step0, dispatch: undefined }, base.steps[1]] }, /steps\[0\]\.dispatch/],
    ['missing script', { ...base, steps: [{ ...step0, script: null }, base.steps[1]] }, /steps\[0\]\.script/],
    ['bad position', { ...base, steps: [{ ...step0, position: { x: '1', y: 2 } }, base.steps[1]] }, /steps\[0\]\.position/],
    ['missing step id', { ...base, steps: [{ ...step0, id: '' }, base.steps[1]] }, /steps\[0\]\.id/],
    ['duplicate step id', { ...base, steps: [step0, { ...base.steps[1], id: step0.id }] }, /used by more than one step/],
    ['edge to unknown step', { ...base, edges: [{ id: 'e1', from: 'implement', to: 'ghost', outcome: '' }] }, /edges\[0\]\.to references unknown step "ghost"/],
    ['edge missing outcome', { ...base, edges: [{ id: 'e1', from: 'implement', to: 'review' }] }, /edges\[0\]\.outcome/],
    ['model not a string', { ...base, steps: [{ ...step0, model: 5 }, base.steps[1]] }, /steps\[0\]\.model must be a model name/],
    ['model with shell syntax', { ...base, steps: [{ ...step0, model: 'opus; rm -rf ~' }, base.steps[1]] }, /steps\[0\]\.model must be a model name/],
    ['unknown effort', { ...base, steps: [{ ...step0, effort: 'extreme' }, base.steps[1]] }, /steps\[0\]\.effort must be one of: low, medium, high, xhigh, max/],
    ['unknown initial step', { ...base, initialStepId: 'ghost' }, /initialStepId references unknown step "ghost"/],
    ['initial step wrong type', { ...base, initialStepId: 4 }, /initialStepId must be null or a step id/],
  ];
  for (const [label, body, pattern] of cases) {
    const reply = await call('POST', '/workflows', body);
    assert.equal(reply.status, 400, `${label}: expected 400, got ${reply.status}`);
    assert.match(reply.body.error, pattern, label);
  }
  assert.equal(store.workflows.items.size, 0);
});

test('workflows: POST starts at version 1, PUT bumps version and preserves createdAt', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const created = await call<Workflow>('POST', '/workflows', { ...input, extra: 'dropped' });
  assert.equal(created.status, 201);
  assert.equal(created.body.version, 1);
  assert.equal(created.body.initialStepId, 'implement');
  assert.deepEqual(created.body.steps, input.steps);
  assert.equal('extra' in created.body, false);

  await new Promise((r) => setTimeout(r, 5));
  const empty = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { name: 'Renamed', initialStepId: null, steps: [], edges: [] });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.version, 2);
  assert.equal(empty.body.id, created.body.id);
  assert.equal(empty.body.createdAt, created.body.createdAt);
  assert.notEqual(empty.body.updatedAt, created.body.updatedAt);

  const again = await call<Workflow>('PUT', `/workflows/${created.body.id}`, input);
  assert.equal(again.body.version, 3);
  assert.deepEqual((await call<Workflow>('GET', `/workflows/${created.body.id}`)).body, again.body);

  assertError(await call('GET', '/workflows/missing'), 404, /Workflow missing not found/);
  assertError(await call('PUT', '/workflows/missing', input), 404);
  assert.equal((await call('DELETE', `/workflows/${created.body.id}`)).status, 204);
  assert.deepEqual((await call('GET', '/workflows')).body, []);
});

test('workflows: keeps a step model and effort, and treats blank ones as the agent default', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', {
    ...input,
    steps: [{ ...implement, model: ' opus ', effort: 'max' }, { ...review, model: '', effort: '' }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.steps[0].model, 'opus');
  assert.equal(created.body.steps[0].effort, 'max');
  assert.ok(!('model' in created.body.steps[1]) && !('effort' in created.body.steps[1]));
});

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

test('runs: GET /runs returns summaries newest first', async (t) => {
  const { call, store } = await setup(t);
  await store.runs.put(
    makeRun({
      id: 'old-done',
      status: 'done',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T01:00:00.000Z',
      history: [makeRecord({ index: 0 }), makeRecord({ index: 1, stepId: 'review', stepName: 'Review', status: 'failed' })],
    }),
  );
  await store.runs.put(
    makeRun({
      id: 'newest-running',
      createdAt: '2026-10-03T00:00:00.000Z',
      updatedAt: '2026-10-03T00:05:00.000Z',
      history: [makeRecord({ index: 0 }), makeRecord({ index: 1, stepId: 'review', stepName: 'Review (as run)', status: 'running' })],
    }),
  );
  await store.runs.put(
    makeRun({
      id: 'middle-pending',
      status: 'paused',
      pendingStepId: 'review',
      pauseRequested: true,
      createdAt: '2026-10-02T00:00:00.000Z',
      updatedAt: '2026-10-02T00:00:00.000Z',
      history: [makeRecord({ index: 0 })],
    }),
  );

  const reply = await call<RunSummary[]>('GET', '/runs');
  assert.equal(reply.status, 200);
  const expected: RunSummary[] = [
    {
      id: 'newest-running',
      workflowId: 'wf-1',
      workflowName: 'Implement and review',
      workflowVersion: 3,
      contextName: 'Rails repo',
      status: 'running',
      currentStepName: 'Review (as run)',
      stepsCompleted: 1,
      createdAt: '2026-10-03T00:00:00.000Z',
      updatedAt: '2026-10-03T00:05:00.000Z',
    },
    {
      id: 'middle-pending',
      workflowId: 'wf-1',
      workflowName: 'Implement and review',
      workflowVersion: 3,
      contextName: 'Rails repo',
      status: 'paused',
      currentStepName: 'Review',
      stepsCompleted: 1,
      createdAt: '2026-10-02T00:00:00.000Z',
      updatedAt: '2026-10-02T00:00:00.000Z',
    },
    {
      id: 'old-done',
      workflowId: 'wf-1',
      workflowName: 'Implement and review',
      workflowVersion: 3,
      contextName: 'Rails repo',
      status: 'done',
      currentStepName: null,
      stepsCompleted: 2,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T01:00:00.000Z',
    },
  ];
  assert.deepEqual(reply.body, expected);

  const one = await call<Run>('GET', '/runs/old-done');
  assert.equal(one.status, 200);
  assert.equal(one.body.history.length, 2);
  assertError(await call('GET', '/runs/nope'), 404);
});

test('runs: POST /runs validates input and calls runs.start', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.workflows.put(makeWorkflow());
  await store.workflows.put(makeWorkflow({ id: 'wf-empty', name: 'Empty', initialStepId: null, steps: [], edges: [] }));
  await store.contexts.put(makeContext());

  assertError(await call('POST', '/runs', {}), 400, /workflowId.*contextId/);
  assertError(await call('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1', initialDispatch: 3 }), 400, /initialDispatch/);
  assertError(await call('POST', '/runs', { workflowId: 'ghost', contextId: 'ctx-1', initialDispatch: '' }), 404, /Workflow ghost/);
  assertError(await call('POST', '/runs', { workflowId: 'wf-1', contextId: 'ghost', initialDispatch: '' }), 404, /Context ghost/);
  assertError(await call('POST', '/runs', { workflowId: 'wf-empty', contextId: 'ctx-1', initialDispatch: '' }), 409, /no initial step/);
  assert.equal(runs.calls.length, 0);

  const started = await call<Run>('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1', initialDispatch: 'Fix #12' });
  assert.equal(started.status, 201);
  assert.equal(started.body.id, 'run-started');
  assert.equal(started.body.pendingStepId, 'implement');
  assert.deepEqual(runs.calls, [{ method: 'start', args: [{ workflowId: 'wf-1', contextId: 'ctx-1', initialDispatch: 'Fix #12' }] }]);
});

test('runs: pause, resume and cancel delegate to the service', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun());

  const paused = await call<Run>('POST', '/runs/run-1/pause');
  assert.equal(paused.status, 200);
  assert.equal(paused.body.pauseRequested, true);
  const resumed = await call<Run>('POST', '/runs/run-1/resume');
  assert.equal(resumed.body.pauseRequested, false);
  const cancelled = await call<Run>('POST', '/runs/run-1/cancel');
  assert.equal(cancelled.body.status, 'cancelled');
  assert.deepEqual(runs.calls.map((c) => c.method), ['pause', 'resume', 'cancel']);

  assertError(await call('POST', '/runs/missing/pause'), 404, /Run missing not found/);
  assert.equal(runs.calls.length, 3);
});

test('errors: service status maps to HTTP status, anything else is 500', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun());
  await store.workflows.put(makeWorkflow());
  await store.contexts.put(makeContext());

  runs.failNext.pause = Object.assign(new Error('Run run-1 is not running'), { status: 409 });
  assertError(await call('POST', '/runs/run-1/pause'), 409, /^Run run-1 is not running$/);

  runs.failNext.resume = { status: 404, message: 'gone' };
  assertError(await call('POST', '/runs/run-1/resume'), 404, /^gone$/);

  runs.failNext.cancel = new Error('tmux exploded');
  assertError(await call('POST', '/runs/run-1/cancel'), 500, /^tmux exploded$/);

  runs.failNext.start = Object.assign(new Error('odd status'), { status: 'teapot' });
  assertError(await call('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1', initialDispatch: '' }), 500, /odd status/);

  store.runs.failList = new Error('disk on fire');
  assertError(await call('GET', '/runs'), 500, /disk on fire/);
});

test('runs: step log returns StepLog and validates params', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun({ history: [makeRecord({ index: 0, status: 'running' })] }));

  const reply = await call<StepLog>('GET', '/runs/run-1/steps/0/log?tail=4096');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { runId: 'run-1', index: 0, log: 'log of run-1/0', attachCommand: 'tmux attach -t wf-run-1' });
  assert.deepEqual(runs.calls.at(-1), { method: 'stepLog', args: ['run-1', 0, 4096] });

  await call('GET', '/runs/run-1/steps/0/log');
  assert.deepEqual(runs.calls.at(-1), { method: 'stepLog', args: ['run-1', 0, undefined] });

  assertError(await call('GET', '/runs/run-1/steps/x/log'), 400, /index/);
  assertError(await call('GET', '/runs/run-1/steps/-1/log'), 400, /index/);
  assertError(await call('GET', '/runs/run-1/steps/0/log?tail=0'), 400, /tail/);
  assertError(await call('GET', '/runs/run-1/steps/0/log?tail=abc'), 400, /tail/);
  assertError(await call('GET', '/runs/run-1/steps/5/log'), 404, /no step 5/);
  assertError(await call('GET', '/runs/ghost/steps/0/log'), 404, /Run ghost/);
});

// ---------------------------------------------------------------------------
// Agents and plumbing
// ---------------------------------------------------------------------------

test('agents: GET /agents/usage returns allocator usage', async (t) => {
  const { call } = await setup(t);
  const reply = await call('GET', '/agents/usage');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, USAGE);
});

test('plumbing: malformed JSON and unknown routes return JSON errors', async (t) => {
  const { call } = await setup(t);
  assertError(await call('POST', '/contexts', undefined, '{"name": '), 400);
  assertError(await call('GET', '/nope'), 404, /No route for GET \/api\/nope/);
});
