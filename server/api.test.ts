import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { AnswerInput, ConfirmEndedInput, PromptText, RequestStatusFilter, RequestSummary, RunSummary, RunView, StepLog } from '../shared/api';
import type { Attempt, LaunchAnswer, Observation } from '../shared/attempt';
import { authorizeAttempt, launchAnswered, observeAttempt, requestStop } from './domain/attempt';
import type { Artifact, Context, Request, Run, RunContext, StepRecord, Workflow } from '../shared/types';
import { apiErrorHandler, createApi } from './api';
import type { Collection, RunService, StartRunOptions, Store } from './interfaces';
import { FAKE_CATALOG, FakeBrokerClient } from './testing/fakes';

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
  artifactsDir(runId: string): string {
    return `/fake/runs/${runId}/artifacts`;
  }
}

type Action = 'pause' | 'resume' | 'cancel';
type RequestAction = 'answer' | 'decline' | 'requests';

class FakeRuns implements RunService {
  calls: Array<{ method: string; args: unknown[] }> = [];
  /** Error to throw from the next call of the given method. */
  failNext: Partial<Record<Action | RequestAction | 'start', unknown>> = {};
  /** What requests() returns, whatever the filter. */
  summaries: RequestSummary[] = [];
  constructor(private store: FakeStore) {}

  private takeFailure(method: Action | RequestAction | 'start'): void {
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
      request: opts.request,
      current: { vars: { cwd: context.cwd }, artifacts: [] },
      pending: workflow.initialStepId ? [{ stepId: workflow.initialStepId }] : [],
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
  async resume(runId: string, opts?: { expectedUpdatedAt?: string }) {
    const run = await this.act('resume', runId, { pauseRequested: false, status: 'running' });
    this.calls.at(-1)!.args.push(opts);
    return run;
  }
  async confirmEnded(runId: string, index: number, input: ConfirmEndedInput) {
    this.calls.push({ method: 'confirmEnded', args: [runId, index, input] });
    return (await this.store.runs.get(runId))!;
  }
  cancel(runId: string) {
    return this.act('cancel', runId, { status: 'cancelled' });
  }
  async answer(requestId: string, input: AnswerInput): Promise<Run> {
    this.calls.push({ method: 'answer', args: [requestId, input] });
    this.takeFailure('answer');
    return makeRun({ pending: [{ stepId: 'implement', from: 0, answer: requestId }] });
  }
  async decline(requestId: string): Promise<Run> {
    this.calls.push({ method: 'decline', args: [requestId] });
    this.takeFailure('decline');
    return makeRun({ status: 'failed', error: `request declined: ${requestId}` });
  }
  async requests(status: RequestStatusFilter): Promise<RequestSummary[]> {
    this.calls.push({ method: 'requests', args: [status] });
    this.takeFailure('requests');
    return structuredClone(this.summaries);
  }
  async tick(): Promise<void> {}
  async stepLog(runId: string, index: number, tailBytes?: number): Promise<string> {
    this.calls.push({ method: 'stepLog', args: [runId, index, tailBytes] });
    return `log of ${runId}/${index}`;
  }
  async stepPrompt(runId: string, index: number): Promise<string> {
    this.calls.push({ method: 'stepPrompt', args: [runId, index] });
    return `# Task\n\nprompt of ${runId}/${index}`;
  }
  async artifact(runId: string, name: string, tailBytes?: number): Promise<string> {
    this.calls.push({ method: 'artifact', args: [runId, name, tailBytes] });
    return `contents of ${name}`;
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
    variables: [],
    steps: [
      { id: 'implement', name: 'Implement', kind: 'agent', model: 'opus', dispatch: 'Do it', script: '', position: { x: 0, y: 0 } },
      { id: 'review', name: 'Review', kind: 'agent', model: 'gpt-6-astra', dispatch: 'Check it', script: '', position: { x: 200, y: 0 } },
    ],
    edges: [{ id: 'e1', from: 'implement', to: 'review', rule: { kind: 'always' } }],
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function makeContext(over: Partial<Context> = {}): Context {
  return { id: 'ctx-1', name: 'Rails repo', cwd: '/tmp/repo', text: '', createdAt: T0, updatedAt: T0, ...over };
}

function makeCurrent(over: Partial<RunContext> = {}): RunContext {
  return { vars: { cwd: '/tmp/repo' }, artifacts: [], ...over };
}

function makeArtifact(name: string): Artifact {
  return { name, producedBy: { stepIndex: 0, stepName: 'Implement' }, createdAt: T0, bytes: 12 };
}

function makeRecord(over: Partial<StepRecord>): StepRecord {
  return {
    index: 0,
    stepId: 'implement',
    stepName: 'Implement',
    kind: 'agent',
    runner: {
      assignmentId: 'asg-1',
      harness: 'claude',
      kind: 'claude',
      account: 'claude-work',
      model: 'opus',
      harnessModel: 'claude-opus-5-5',
      driver: 'batch',
      reason: 'preferred: claude on claude-work',
    },
    context: makeCurrent(),
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/fake/runs/run-1/artifacts' },
    startedAt: T0,
    status: 'succeeded',
    artifactsOut: [],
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
    request: '',
    variables: {},
    current: makeCurrent(),
    status: 'running',
    pending: [],
    joins: {},
    pauseRequested: false,
    history: [],
    requests: [],
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function makeRequest(over: Partial<Request> = {}): Request {
  return {
    id: 'req-1',
    runId: 'run-1',
    stepIndex: 0,
    stepName: 'Implement',
    to: 'user',
    title: 'Does it work on the device?',
    options: ['works', 'broken'],
    status: 'open',
    createdAt: T0,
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
  /** Parsed JSON body, when the response is JSON. */
  body: T;
  text: string;
  type: string;
  headers: Headers;
}

async function setup(t: TestContext, opts: { onRequest?: (req: express.Request) => void } = {}) {
  const store = new FakeStore();
  const broker = new FakeBrokerClient();
  const runs = new FakeRuns(store);
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const { onRequest } = opts;
  if (onRequest) {
    app.use((req, _res, next) => {
      onRequest(req);
      next();
    });
  }
  app.use('/api', createApi({ store, broker, runs }));
  app.use(apiErrorHandler);

  const server = app.listen(0, '127.0.0.1');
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
    const type = res.headers.get('content-type') ?? '';
    const parsed = text && type.startsWith('application/json') ? JSON.parse(text) : undefined;
    return { status: res.status, body: parsed, text, type, headers: res.headers };
  }

  return { store, runs, broker, call };
}

function assertError(reply: Reply, status: number, pattern?: RegExp): void {
  assert.equal(reply.status, status, `expected ${status}, got ${reply.status}: ${reply.text}`);
  assert.equal(typeof reply.body?.error, 'string');
  if (pattern) assert.match(reply.body.error, pattern);
}

/** A shape error: 400 with `{ error }` and no `problems`. */
function assertMalformed(reply: Reply, pattern: RegExp, label = ''): void {
  assert.equal(reply.status, 400, `${label}: expected 400, got ${reply.status}: ${reply.text}`);
  assert.match(reply.body?.error ?? '', pattern, label);
  assert.equal(reply.body.problems, undefined, `${label}: shape errors carry no problems`);
}

/** A rule violation from shared/validate.ts: `{ error, problems }` with at least one problem. */
function assertInvalid(reply: Reply, status = 400, label = ''): string[] {
  assert.equal(reply.status, status, `${label}: expected ${status}, got ${reply.status}: ${reply.text}`);
  assert.equal(typeof reply.body?.error, 'string', label);
  const problems: unknown = reply.body.problems;
  assert.ok(Array.isArray(problems) && problems.length > 0, `${label}: expected problems, got ${reply.text}`);
  assert.ok(problems.every((p) => typeof p === 'string' && p.trim() !== ''), label);
  return problems as string[];
}

// ---------------------------------------------------------------------------
// The broker
// ---------------------------------------------------------------------------

test('the agent routes are gone: models, harnesses, accounts and usage are the broker\'s', async (t) => {
  const { call } = await setup(t);
  assertError(await call('GET', '/agents'), 404, /No route for GET \/api\/agents/);
  assertError(await call('GET', '/agents/usage'), 404, /No route for GET \/api\/agents\/usage/);
});

test("the API validates a workflow against the broker's catalog and answers 503 when the broker cannot be read", async (t) => {
  const { call, store, broker } = await setup(t);
  await store.contexts.put(makeContext());
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const onFable = { ...input, steps: [{ ...implement, model: 'fable' }, review] };

  // A model the catalog has is accepted; once the broker drops it, the same workflow is refused, naming it.
  const created = await call<Workflow>('POST', '/workflows', onFable);
  assert.equal(created.status, 201, created.text);
  broker.catalogValue = { ...structuredClone(FAKE_CATALOG), models: FAKE_CATALOG.models.filter((m) => m.id !== 'fable') };
  const refused = await call('POST', '/workflows', onFable);
  const problems = assertInvalid(refused, 400, 'fable gone');
  assert.ok(problems.some((p) => p.includes('Implement') && p.includes('fable')), String(problems));
  const stale = await call('POST', '/runs', { workflowId: created.body.id, contextId: 'ctx-1', request: '' });
  assertInvalid(stale, 409, 'a saved workflow on a model the broker dropped');

  // A broker that cannot be read: every route that checks against the catalog answers 503.
  const quiet = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = quiet;
  });
  broker.catalogValue = structuredClone(FAKE_CATALOG);
  broker.down = new Error('broker: catalog read failed: fetch failed (ECONNREFUSED)');
  for (const [method, route, body] of [
    ['POST', '/workflows', input],
    ['PUT', `/workflows/${created.body.id}`, input],
    ['POST', '/runs', { workflowId: created.body.id, contextId: 'ctx-1', request: '' }],
  ] as const) {
    const reply = await call(method, route, body);
    assertError(reply, 503, /^broker unavailable: broker: catalog read failed: fetch failed \(ECONNREFUSED\)$/);
    assert.equal(reply.body.problems, undefined);
  }
  // A malformed body is refused before the broker is asked; reads never need it.
  assertMalformed(await call('POST', '/workflows', { name: 3 }), /name must be a string/);
  assert.equal((await call('GET', `/workflows/${created.body.id}`)).status, 200);
  assert.equal((await call('GET', '/workflows')).body.length, 1, 'nothing was saved while the broker was down');
});

test('a script-only workflow saves and starts while the broker is down', async (t) => {
  const { call, store, broker, runs } = await setup(t);
  await store.contexts.put(makeContext());
  broker.down = new Error('broker: catalog read failed: fetch failed (ECONNREFUSED)');
  const check = { id: 'check', name: 'Check', kind: 'script', dispatch: '', script: 'npm test', position: { x: 0, y: 0 } };
  const scripts = { name: 'Checks', initialStepId: 'check', steps: [check], edges: [], variables: [{ name: 'ticket', type: 'string', default: 'T-1' }] };

  const created = await call<Workflow>('POST', '/workflows', scripts);
  assert.equal(created.status, 201, created.text);
  assert.equal((await call('PUT', `/workflows/${created.body.id}`, scripts)).status, 200);
  const started = await call<Run>('POST', '/runs', { workflowId: created.body.id, contextId: 'ctx-1', request: '' });
  assert.equal(started.status, 201, started.text);
  assert.equal(runs.calls.at(-1)?.method, 'start');
  // Still checked by the rules: a blank script is refused without the broker.
  assertInvalid(await call('POST', '/workflows', { ...scripts, steps: [{ ...check, script: ' ' }] }), 400, 'blank script');

  // A model or effort variable needs the catalog, even with script steps only.
  const quiet = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = quiet;
  });
  const withEffort = { ...scripts, variables: [{ name: 'how', type: 'effort', default: 'high' }] };
  assertError(await call('POST', '/workflows', withEffort), 503, /^broker unavailable: /);
});

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

test('contexts: malformed bodies get 400 with an error and no problems', async (t) => {
  const { call, store } = await setup(t);
  assertMalformed(await call('POST', '/contexts', {}), /name must be a string; cwd must be a string/);
  assertMalformed(await call('POST', '/contexts', { name: 5, cwd: '/tmp' }), /name must be a string/);
  assertMalformed(await call('POST', '/contexts', { name: 'x', cwd: '/tmp', text: 5 }), /text must be a string/);
  assertMalformed(await call('POST', '/contexts', [{ name: 'x', cwd: '/tmp' }]), /JSON object/);
  assertMalformed(await call('POST', '/contexts', { name: 'x', cwd: '/tmp', personal: 'yes' }), /^personal must be true or false$/);
  assert.equal(store.contexts.items.size, 0);
});

test('contexts: inputs that break the rules get 400 with problems', async (t) => {
  const { call, store } = await setup(t);
  for (const [label, body] of [
    ['blank name', { name: ' ', cwd: '/tmp' }],
    ['blank cwd', { name: 'x', cwd: '   ' }],
  ] as const) {
    const reply = await call('POST', '/contexts', body);
    assertInvalid(reply, 400, label);
    assert.match(reply.body.error, /^Context is invalid: /, label);
  }
  assert.equal(store.contexts.items.size, 0);

  const created = await call<Context>('POST', '/contexts', { name: 'Repo', cwd: '/tmp/repo' });
  assertInvalid(await call('PUT', `/contexts/${created.body.id}`, { name: '', cwd: '/tmp/repo' }), 400, 'PUT');
  assert.equal((await call<Context[]>('GET', '/contexts')).body[0].name, 'Repo');
});

test('contexts: tools are stored with their fixed inputs; [] or no key stores none; a bad tool is refused with problems', async (t) => {
  const { call, store } = await setup(t);
  await store.workflows.put(makeWorkflow({ id: 'wf-echo', name: 'Echo', variables: [{ name: 'word', type: 'string', default: '' }, { name: 'mode', type: 'enum', default: 'a', options: ['a', 'b'] }] }));
  const created = await call<Context>('POST', '/contexts', {
    name: 'Repo',
    cwd: '/tmp/repo',
    tools: [{ name: ' echo ', workflowId: 'wf-echo', fixed: { mode: 'b' } }, { name: 'echo2', workflowId: 'wf-echo' }],
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.body.tools, [
    { name: 'echo', workflowId: 'wf-echo', fixed: { mode: 'b' } },
    { name: 'echo2', workflowId: 'wf-echo', fixed: {} },
  ]);
  const cleared = await call<Context>('PUT', `/contexts/${created.body.id}`, { name: 'Repo', cwd: '/tmp/repo', tools: [] });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal('tools' in cleared.body, false);

  assertMalformed(await call('POST', '/contexts', { name: 'x', cwd: '/tmp', tools: {} }), /^tools must be an array$/);
  assertMalformed(await call('POST', '/contexts', { name: 'x', cwd: '/tmp', tools: [{ name: 'a', workflowId: 'wf-echo', fixed: { word: 1 } }] }), /tools\[0\]\.fixed must be an object of strings/);
  const problems = assertInvalid(
    await call('POST', '/contexts', {
      name: 'x',
      cwd: '/tmp',
      tools: [
        { name: 'Echo', workflowId: 'wf-echo', fixed: { nope: '1', mode: 'c' } },
        { name: 'echo ', workflowId: 'wf-gone' },
        { name: ' ', workflowId: '' },
      ],
    }),
  );
  assert.deepEqual(problems, [
    'Tool "Echo" fixes "nope", which workflow "Echo" does not declare.',
    problems[1],
    'Tool "echo" repeats the name "Echo" (ignoring case); tool names must be unique.',
    'Tool "echo" names workflow wf-gone, which does not exist.',
    'Tool 3 has no name.',
    'Tool 3 has no workflow.',
  ]);
  assert.match(problems[1], /^Tool "Echo": .*mode/);
  assert.equal(store.contexts.items.size, 1);
});

test('contexts: a fixed effort that is no effort level is refused at save; a valid one saves without asking the broker', async (t) => {
  const { call, store, broker } = await setup(t);
  await store.workflows.put(makeWorkflow({ id: 'wf-echo', name: 'Echo', variables: [{ name: 'level', type: 'effort', default: '' }] }));
  const body = (level: string) => ({ name: 'Repo', cwd: '/tmp/repo', tools: [{ name: 'echo', workflowId: 'wf-echo', fixed: { level } }] });
  assert.deepEqual(assertInvalid(await call('POST', '/contexts', body('turbo'))), [
    'Tool "echo": Variable "level" must be an effort level, not "turbo" (available: low, medium, high, xhigh, max).',
  ]);

  const marker = new Error('the broker was asked');
  broker.failNext = marker;
  const saved = await call<Context>('POST', '/contexts', body(''));
  assert.equal(saved.status, 201, saved.text);
  assert.equal(broker.failNext, marker, 'the save did not read the catalog');
  assert.equal(store.contexts.items.size, 1);
});

test('a save that leaves the tool fields out keeps them; given empty, they are cleared', async (t) => {
  const { call, store } = await setup(t);
  await store.workflows.put(makeWorkflow({ id: 'wf-echo', name: 'Echo' }));
  const ctx = await call<Context>('POST', '/contexts', { name: 'Repo', cwd: '/tmp/repo', tools: [{ name: 'echo', workflowId: 'wf-echo' }] });
  const legacyContext = await call<Context>('PUT', `/contexts/${ctx.body.id}`, { name: 'Repo 2', cwd: '/tmp/repo', text: 'notes' });
  assert.equal(legacyContext.status, 200, legacyContext.text);
  assert.deepEqual([legacyContext.body.name, legacyContext.body.tools], ['Repo 2', [{ name: 'echo', workflowId: 'wf-echo', fixed: {} }]]);
  const clearedContext = await call<Context>('PUT', `/contexts/${ctx.body.id}`, { name: 'Repo 2', cwd: '/tmp/repo', tools: [] });
  assert.equal('tools' in clearedContext.body, false);

  const fields = { description: 'Runs the app.', outputs: [{ name: 'url' }], release: 'stop' };
  const wf = await call<Workflow>('POST', '/workflows', { ...validWorkflowInput(), ...fields });
  const legacyWorkflow = await call<Workflow>('PUT', `/workflows/${wf.body.id}`, { ...validWorkflowInput(), name: 'renamed' });
  assert.equal(legacyWorkflow.status, 200, legacyWorkflow.text);
  assert.deepEqual([legacyWorkflow.body.name, legacyWorkflow.body.description, legacyWorkflow.body.outputs, legacyWorkflow.body.release], ['renamed', ...Object.values(fields)]);
  const clearedWorkflow = await call<Workflow>('PUT', `/workflows/${wf.body.id}`, { ...validWorkflowInput(), description: '', outputs: [], release: '' });
  assert.deepEqual(['description' in clearedWorkflow.body, 'outputs' in clearedWorkflow.body, 'release' in clearedWorkflow.body], [false, false, false]);
});

test('workflows: description, outputs and release are stored trimmed, dropped when blank, checked, and kept by duplicate', async (t) => {
  const { call } = await setup(t);
  const created = await call<Workflow>('POST', '/workflows', {
    ...validWorkflowInput(),
    description: '  Runs the app.  ',
    outputs: [{ name: 'url', description: ' where it listens ' }, { name: 'pid' }],
    release: ' stop ',
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual([created.body.description, created.body.outputs, created.body.release], ['Runs the app.', [{ name: 'url', description: 'where it listens' }, { name: 'pid' }], 'stop']);
  const copy = await call<Workflow>('POST', `/workflows/${created.body.id}/duplicate`);
  assert.deepEqual([copy.body.description, copy.body.outputs, copy.body.release], [created.body.description, created.body.outputs, created.body.release]);
  const blank = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { ...validWorkflowInput(), description: ' ', outputs: [], release: '' });
  assert.equal(blank.status, 200, blank.text);
  assert.deepEqual(['description' in blank.body, 'outputs' in blank.body, 'release' in blank.body], [false, false, false]);

  assertMalformed(await call('POST', '/workflows', { ...validWorkflowInput(), outputs: 'url' }), /^outputs must be an array$/);
  assertMalformed(await call('POST', '/workflows', { ...validWorkflowInput(), release: 1 }), /^release must be a string$/);
  assert.deepEqual(assertInvalid(await call('POST', '/workflows', { ...validWorkflowInput(), outputs: [{ name: 'cwd' }, { name: 'a b' }, { name: 'X' }, { name: 'x' }] })), [
    'Output "cwd" uses a reserved name.',
    'Output "a b" has an invalid name; use letters, digits and _, starting with a letter or _.',
    'Output "x" repeats the name "X" (ignoring case); output names must be unique.',
  ]);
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

test('contexts: only personal: true is stored; false, null or no key is a work context, and a PUT without it makes the context work again', async (t) => {
  const { call } = await setup(t);
  const personal = await call<Context>('POST', '/contexts', { name: 'Home', cwd: '/tmp/home', personal: true });
  assert.equal(personal.status, 201, personal.text);
  assert.equal(personal.body.personal, true);
  assert.equal((await call<Context[]>('GET', '/contexts')).body[0].personal, true);

  for (const value of [false, null, undefined]) {
    const work = await call<Context>('POST', '/contexts', { name: `Work ${value}`, cwd: '/tmp/work', personal: value });
    assert.equal(work.status, 201, work.text);
    assert.ok(!('personal' in work.body), `${value}: ${work.text}`);
  }

  const updated = await call<Context>('PUT', `/contexts/${personal.body.id}`, { name: 'Home', cwd: '/tmp/home' });
  assert.equal(updated.status, 200, updated.text);
  assert.ok(!('personal' in updated.body), updated.text);
  const listed = (await call<Context[]>('GET', '/contexts')).body.find((c) => c.id === personal.body.id)!;
  assert.ok(!('personal' in listed), JSON.stringify(listed));
});

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

test('workflows: malformed bodies get 400 with an error and no problems', async (t) => {
  const { call, store } = await setup(t);
  const base = validWorkflowInput();
  const [step0, step1] = base.steps;
  const edge0 = base.edges[0];
  const cases: Array<[string, unknown, RegExp]> = [
    ['not an object', [base], /JSON object/],
    ['nothing', {}, /name must be a string; steps must be an array; edges must be an array/],
    ['name not a string', { ...base, name: 5 }, /^name must be a string$/],
    ['steps not array', { ...base, steps: {} }, /steps must be an array/],
    ['edges not array', { ...base, edges: undefined }, /edges must be an array/],
    ['step not an object', { ...base, steps: ['implement', step1] }, /steps\[0\] must be an object/],
    ['missing step id', { ...base, steps: [{ ...step0, id: '' }, step1] }, /steps\[0\]\.id must be a non-empty string/],
    ['kind not a string', { ...base, steps: [{ ...step0, kind: 1 }, step1] }, /steps\[0\]\.kind must be a string/],
    ['missing dispatch', { ...base, steps: [{ ...step0, dispatch: undefined }, step1] }, /steps\[0\]\.dispatch must be a string/],
    ['missing script', { ...base, steps: [{ ...step0, script: null }, step1] }, /steps\[0\]\.script must be a string/],
    ['bad position', { ...base, steps: [{ ...step0, position: { x: '1', y: 2 } }, step1] }, /steps\[0\]\.position/],
    ['model not a string', { ...base, steps: [{ ...step0, model: 5 }, step1] }, /steps\[0\]\.model must be a string/],
    ['effort not a string', { ...base, steps: [step0, { ...step1, effort: ['high'] }] }, /steps\[1\]\.effort must be a string/],
    ['ask not a boolean', { ...base, steps: [{ ...step0, ask: 'no' }, step1] }, /steps\[0\]\.ask must be true or false/],
    ['needs not a list', { ...base, steps: [step0, { ...step1, needs: 'interactive' }] }, /steps\[1\]\.needs must be a list of strings/],
    ['need not a string', { ...base, steps: [step0, { ...step1, needs: ['resume', 3] }] }, /steps\[1\]\.needs\[1\] must be a string/],
    ['edge not an object', { ...base, edges: [null] }, /edges\[0\] must be an object/],
    ['edge from not a string', { ...base, edges: [{ ...edge0, from: 3 }] }, /edges\[0\]\.from must be a step id/],
    ['v1 edge with outcome', { ...base, edges: [{ id: 'e1', from: 'implement', to: 'review', outcome: '' }] }, /edges\[0\]\.rule must be an object whose kind is one of: always, outcome, fallback, error/],
    ['unknown rule kind', { ...base, edges: [{ ...edge0, rule: { kind: 'sometimes' } }] }, /edges\[0\]\.rule must be an object whose kind/],
    ['outcome rule without label', { ...base, edges: [{ ...edge0, rule: { kind: 'outcome' } }] }, /edges\[0\]\.rule\.label must be a string/],
    ['initial step wrong type', { ...base, initialStepId: 4 }, /initialStepId must be null or a step id/],
    ['variables not an array', { ...base, variables: {} }, /^variables must be an array$/],
    ['variable not an object', { ...base, variables: ['x'] }, /variables\[0\] must be an object/],
    ['variable name not a string', { ...base, variables: [{ name: 1, type: 'string', default: '' }] }, /variables\[0\]\.name must be a string/],
    ['variable type not a string', { ...base, variables: [{ name: 'x', default: '' }] }, /variables\[0\]\.type must be a string/],
    ['variable default not a string', { ...base, variables: [{ name: 'x', type: 'string', default: 3 }] }, /variables\[0\]\.default must be a string/],
    ['variable description not a string', { ...base, variables: [{ name: 'x', type: 'string', default: '', description: [] }] }, /variables\[0\]\.description must be a string/],
    ['bindings not an object', { ...base, steps: [{ ...step0, bindings: ['effort'] }, step1] }, /steps\[0\]\.bindings must be an object/],
    ['binding not a string', { ...base, steps: [step0, { ...step1, bindings: { effort: 2 } }] }, /steps\[1\]\.bindings\.effort must be a string/],
    ['cwd not a string', { ...base, steps: [{ ...step0, cwd: ['/work'] }, step1] }, /steps\[0\]\.cwd must be a string/],
  ];
  for (const [label, body, pattern] of cases) {
    assertMalformed(await call('POST', '/workflows', body), pattern, label);
  }
  assert.equal(store.workflows.items.size, 0);
});

test('workflows: definitions that break the rules get 400 with problems from validateWorkflow', async (t) => {
  const { call, store } = await setup(t);
  const base = validWorkflowInput();
  const [implement, review] = base.steps;
  const edge0 = base.edges[0];
  // [label, body, a step name the problems must mention (if any)]
  const cases: Array<[string, unknown, string?]> = [
    ['blank name', { ...base, name: '  ' }],
    ['unknown kind', { ...base, steps: [{ ...implement, kind: 'human' }, review] }, 'Implement'],
    ['model the broker does not know', { ...base, steps: [{ ...implement, model: 'gpt-5.5' }, review] }, 'Implement'],
    ['model with shell syntax', { ...base, steps: [{ ...implement, model: '$(curl evil)' }, review] }, 'Implement'],
    ['agent step without a model', { ...base, steps: [{ ...implement, model: '' }, review] }, 'Implement'],
    ['effort the model does not have', { ...base, steps: [implement, { ...review, effort: 'max' }] }, 'Review'],
    ['unknown effort', { ...base, steps: [{ ...implement, effort: 'extreme' }, review] }, 'Implement'],
    ['a need no harness of the model offers', { ...base, steps: [implement, { ...review, needs: ['interactive'] }] }, 'Review'],
    ['agent step without dispatch', { ...base, steps: [{ ...implement, dispatch: '  ' }, review] }, 'Implement'],
    ['blank step name', { ...base, steps: [{ ...implement, name: ' ' }, review] }],
    ['duplicate step id', { ...base, steps: [implement, { ...review, id: implement.id }] }],
    ['edge to unknown step', { ...base, edges: [{ ...edge0, to: 'ghost' }] }],
    ['duplicate edge id', { ...base, edges: [edge0, { ...edge0, from: 'review', to: 'implement' }] }],
    [
      'duplicate outcome label',
      {
        ...base,
        edges: [
          { id: 'e1', from: 'implement', to: 'review', rule: { kind: 'outcome', label: 'done' } },
          { id: 'e2', from: 'implement', to: 'implement', rule: { kind: 'outcome', label: 'DONE' } },
        ],
      },
      'Implement',
    ],
    ['unknown initial step', { ...base, initialStepId: 'ghost' }],
    ['undeclared variable binding', { ...base, steps: [{ ...implement, bindings: { effort: 'ghost' } }, review] }, 'Implement'],
    ['invalid variable', { ...base, variables: [{ name: 'cwd', type: 'string', default: '' }] }],
    ['variable of an unknown type', { ...base, variables: [{ name: 'size', type: 'number', default: '3' }] }],
  ];
  for (const [label, body, stepName] of cases) {
    const reply = await call('POST', '/workflows', body);
    const problems = assertInvalid(reply, 400, label);
    assert.match(reply.body.error, /^Workflow is invalid: /, label);
    if (stepName) assert.ok(problems.some((p) => p.includes(stepName)), `${label}: no problem names ${stepName}: ${problems}`);
  }
  assert.equal(store.workflows.items.size, 0);

  const created = await call<Workflow>('POST', '/workflows', base);
  assert.equal(created.status, 201, created.text);
  const bad = await call('PUT', `/workflows/${created.body.id}`, { ...base, steps: [implement, { ...review, model: 'gpt-9' }] });
  assertInvalid(bad, 400, 'PUT');
  assert.equal((await call<Workflow>('GET', `/workflows/${created.body.id}`)).body.version, 1);
});

test('workflows: POST starts at version 1, PUT bumps version and preserves createdAt', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const created = await call<Workflow>('POST', '/workflows', { ...input, extra: 'dropped' });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.version, 1);
  assert.equal(created.body.initialStepId, 'implement');
  assert.deepEqual(created.body.steps, input.steps);
  assert.deepEqual(created.body.edges, input.edges);
  assert.equal('extra' in created.body, false);

  await new Promise((r) => setTimeout(r, 5));
  const empty = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { name: 'Renamed', initialStepId: null, steps: [], edges: [] });
  assert.equal(empty.status, 200, empty.text);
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

function toolBodies() {
  const target = { name: 'target', type: 'string' as const, default: 'dev' };
  const { initialStepId, steps, edges } = makeWorkflow();
  const agentBody = { name: 'tool', initialStepId, steps, edges, variables: [{ ...target, default: 'production' }] };
  const script = { id: 's', name: 'S', kind: 'script', model: '', dispatch: '', script: 'echo hi', position: { x: 0, y: 0 } };
  const scriptBody = { name: 'tool', initialStepId: 's', steps: [script], edges: [], variables: [{ ...target, default: 'staging' }] };
  return { stored: makeWorkflow({ id: 'wf-tool', version: 1, variables: [target] }), agentBody, scriptBody };
}

function holdCatalog(broker: FakeBrokerClient) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let asked!: () => void;
  const reached = new Promise<void>((resolve) => (asked = resolve));
  const read = broker.catalog.bind(broker);
  let held = false;
  broker.catalog = async () => {
    if (!held) {
      held = true;
      asked();
      await gate;
    }
    return read();
  };
  return { release, reached };
}

function nthPut(n: number) {
  let seen = 0;
  let received!: () => void;
  const nthHasRun = new Promise<void>((resolve) => (received = resolve)).then(() => new Promise((resolve) => setImmediate(resolve)));
  return {
    onRequest: (req: express.Request) => {
      if (req.method === 'PUT' && ++seen === n) received();
    },
    nthHasRun,
  };
}

function readIdsIgnoringCase(store: FakeStore) {
  const get = store.workflows.get.bind(store.workflows);
  store.workflows.get = (id) => get(id.toLowerCase());
}

async function overlappingSaves(t: TestContext, secondId: string, prepare: (store: FakeStore) => void = () => {}) {
  const { onRequest, nthHasRun: secondHasRun } = nthPut(2);
  const { call, store, broker } = await setup(t, { onRequest });
  const { stored, agentBody, scriptBody } = toolBodies();
  await store.workflows.put(stored);
  prepare(store);
  const { release, reached } = holdCatalog(broker);
  const first = call<Workflow>('PUT', '/workflows/wf-tool', agentBody);
  await reached;
  const second = call<Workflow>('PUT', `/workflows/${secondId}`, scriptBody);
  await secondHasRun;
  release();
  return { first: await first, second: await second, end: await call<Workflow>('GET', '/workflows/wf-tool') };
}

test('workflows: two saves of one workflow that overlap get the next versions in turn, and the later one is stored', async (t) => {
  const { first, second, end } = await overlappingSaves(t, 'wf-tool');
  assert.equal(first.status, 200, first.text);
  assert.equal(second.status, 200, second.text);
  assert.deepEqual([first.body.version, second.body.version], [2, 3]);
  assert.equal(first.body.variables[0].default, 'production');
  assert.deepEqual(end.body, second.body);
});

test('workflows: two overlapping saves that spell one stored id two ways get the next versions in turn', async (t) => {
  const { first, second, end } = await overlappingSaves(t, 'WF-TOOL', readIdsIgnoringCase);
  assert.equal(first.status, 200, first.text);
  assert.equal(second.status, 200, second.text);
  assert.deepEqual([first.body.version, second.body.version], [2, 3]);
  assert.equal(second.body.id, 'wf-tool');
  assert.deepEqual(end.body, second.body);
});

test('workflows: a save of another workflow does not wait for a save that waits on the broker', async (t) => {
  const { onRequest, nthHasRun: otherHasRun } = nthPut(2);
  const { call, store, broker } = await setup(t, { onRequest });
  const { stored, agentBody, scriptBody } = toolBodies();
  await store.workflows.put(stored);
  await store.workflows.put({ ...stored, id: 'wf-other' });
  const { release, reached } = holdCatalog(broker);
  const first = call<Workflow>('PUT', '/workflows/wf-tool', agentBody);
  await reached;
  const other = call<Workflow>('PUT', '/workflows/wf-other', scriptBody);
  await otherHasRun;
  const versionsBeforeTheBrokerAnswers = [(await store.workflows.get('wf-tool'))?.version, (await store.workflows.get('wf-other'))?.version];
  release();
  assert.deepEqual(versionsBeforeTheBrokerAnswers, [1, 2]);
  assert.equal((await other).body.version, 2);
  assert.equal((await first).body.version, 2);
});

test('workflows: a refused save does not hold back the next save of the same workflow', async (t) => {
  const { call, store } = await setup(t);
  const { stored, scriptBody } = toolBodies();
  await store.workflows.put(stored);
  assertInvalid(await call('PUT', '/workflows/wf-tool', { ...scriptBody, name: ' ' }), 400, 'blank name');
  const next = await call<Workflow>('PUT', '/workflows/wf-tool', scriptBody);
  assert.equal(next.status, 200, next.text);
  assert.equal(next.body.version, 2);
});

async function inTime<T>(reply: Promise<T>): Promise<T | 'no reply within 2 s'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'no reply within 2 s'>((resolve) => {
    timer = setTimeout(() => resolve('no reply within 2 s'), 2000);
  });
  try {
    return await Promise.race([reply, late]);
  } finally {
    clearTimeout(timer);
  }
}

test('workflows: reads of a workflow answer while a save of it waits on the broker', async (t) => {
  const { call, store, broker } = await setup(t);
  const { stored, agentBody } = toolBodies();
  await store.workflows.put(stored);
  const { release, reached } = holdCatalog(broker);
  const save = call<Workflow>('PUT', '/workflows/wf-tool', agentBody);
  await reached;
  const one = await inTime(call<Workflow>('GET', '/workflows/wf-tool').then((r) => ({ status: r.status, version: r.body?.version })));
  const all = await inTime(call<Workflow[]>('GET', '/workflows').then((r) => ({ status: r.status, versions: r.body?.map((w) => [w.id, w.version]) })));
  release();
  const saved = await save;
  assert.deepEqual(one, { status: 200, version: 1 });
  assert.deepEqual(all, { status: 200, versions: [['wf-tool', 1]] });
  assert.equal(saved.body.version, 2);
});

test('workflows: variables and bindings are saved trimmed, with blank bindings dropped', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', {
    ...input,
    variables: [
      { name: ' impl_effort ', type: 'effort', default: 'high', description: ' How hard to think ', extra: 1 },
      { name: 'ticket', type: 'string' },
    ],
    steps: [{ ...implement, bindings: { effort: ' impl_effort ', model: ' ' } }, { ...review, bindings: { dispatch: '' } }],
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.body.variables, [
    { name: 'impl_effort', type: 'effort', default: 'high', description: 'How hard to think' },
    { name: 'ticket', type: 'string', default: '' },
  ]);
  assert.deepEqual(created.body.steps[0].bindings, { effort: 'impl_effort' });
  assert.ok(!('bindings' in created.body.steps[1]));

  const withoutVariables = await call<Workflow>('PUT', `/workflows/${created.body.id}`, input);
  assert.deepEqual(withoutVariables.body.variables, []);
});

test('workflows: POST /workflows/:id/duplicate makes an independent copy at version 1', async (t) => {
  const { call } = await setup(t);
  const input = { ...validWorkflowInput(), variables: [{ name: 'ticket', type: 'string', default: 'T-1' }] };
  const created = await call<Workflow>('POST', '/workflows', input);
  await call('PUT', `/workflows/${created.body.id}`, input); // version 2, so the copy's version 1 is visible

  const copy = await call<Workflow>('POST', `/workflows/${created.body.id}/duplicate`);
  assert.equal(copy.status, 201, copy.text);
  assert.notEqual(copy.body.id, created.body.id);
  assert.equal(copy.body.name, `${input.name} (copy)`);
  assert.equal(copy.body.version, 1);
  assert.equal(copy.body.initialStepId, input.initialStepId);
  assert.deepEqual(copy.body.steps, input.steps);
  assert.deepEqual(copy.body.edges, input.edges);
  assert.deepEqual(copy.body.variables, input.variables);

  // Editing the copy leaves the original alone.
  const edited = await call<Workflow>('PUT', `/workflows/${copy.body.id}`, { ...input, name: 'Edited copy', steps: [], edges: [], initialStepId: null });
  assert.equal(edited.status, 200, edited.text);
  const original = await call<Workflow>('GET', `/workflows/${created.body.id}`);
  assert.equal(original.body.steps.length, input.steps.length);
  assert.equal(original.body.version, 2);

  assertError(await call('POST', '/workflows/missing/duplicate'), 404, /Workflow missing not found/);
});

test('workflows: edges keep only their rule, and outcome labels are trimmed', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const created = await call<Workflow>('POST', '/workflows', {
    ...input,
    edges: [
      { id: 'e1', from: 'implement', to: 'review', rule: { kind: 'outcome', label: ' approved ', extra: 1 }, outcome: 'old' },
      { id: 'e2', from: 'implement', to: 'implement', rule: { kind: 'fallback', label: 'ignored' } },
      { id: 'e3', from: 'review', to: 'implement', rule: { kind: 'error' } },
    ],
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.body.edges, [
    { id: 'e1', from: 'implement', to: 'review', rule: { kind: 'outcome', label: 'approved' } },
    { id: 'e2', from: 'implement', to: 'implement', rule: { kind: 'fallback' } },
    { id: 'e3', from: 'review', to: 'implement', rule: { kind: 'error' } },
  ]);
});

test('workflows: keeps the model, effort and needs trimmed; a blank effort is the harness default; a step personal flag is not stored', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', {
    ...input,
    steps: [
      { ...implement, model: ' opus ', effort: 'max', personal: true, needs: [' interactive ', ''] },
      { ...review, effort: null, personal: false, needs: [], agent: 'codex', driver: 'batch' },
    ],
  });
  assert.equal(created.status, 201, created.text);
  const [saved, plain] = created.body.steps;
  assert.deepEqual([saved.model, saved.effort, saved.needs], ['opus', 'max', ['interactive']]);
  assert.ok(!('personal' in saved), `whether a run is personal is its context's: ${JSON.stringify(saved)}`);
  assert.equal(plain.model, 'gpt-6-astra');
  for (const key of ['effort', 'personal', 'needs', 'agent', 'driver']) {
    assert.ok(!(key in plain), `${key}: ${JSON.stringify(plain)}`);
  }
});

test("workflows: a step's working directory and its binding are saved trimmed; a blank or null one means the run's directory", async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', {
    ...input,
    variables: [{ name: 'wt_1', type: 'string', default: '' }],
    steps: [{ ...implement, cwd: ' /work/wt-impl ' }, { ...review, cwd: ' ', bindings: { cwd: ' wt_1 ' } }],
  });
  assert.equal(created.status, 201, created.text);
  const [saved, bound] = created.body.steps;
  assert.equal(saved.cwd, '/work/wt-impl');
  assert.ok(!('cwd' in bound), JSON.stringify(bound));
  assert.deepEqual(bound.bindings, { cwd: 'wt_1' });

  const cleared = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { ...input, steps: [{ ...implement, cwd: null }, review] });
  assert.equal(cleared.status, 200, cleared.text);
  for (const step of cleared.body.steps) assert.ok(!('cwd' in step), JSON.stringify(step));
});

test('workflows: only ask: false is stored; true, null or no key means the step may ask', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', { ...input, steps: [{ ...implement, ask: false }, { ...review, ask: true }] });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.steps[0].ask, false);
  assert.ok(!('ask' in created.body.steps[1]));

  const updated = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { ...input, steps: [{ ...implement, ask: null }, review] });
  assert.equal(updated.status, 200, updated.text);
  for (const step of updated.body.steps) assert.ok(!('ask' in step), JSON.stringify(step));
  const read = await call<Workflow>('GET', `/workflows/${created.body.id}`);
  for (const step of read.body.steps) assert.ok(!('ask' in step), JSON.stringify(step));
});

test('workflows: a duplicate keeps a step that may not ask', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const [implement, review] = input.steps;
  const created = await call<Workflow>('POST', '/workflows', { ...input, steps: [{ ...implement, ask: false }, review] });
  const copy = await call<Workflow>('POST', `/workflows/${created.body.id}/duplicate`);
  assert.equal(copy.status, 201, copy.text);
  assert.equal(copy.body.steps[0].ask, false);
});

test('workflows: a script step needs no model', async (t) => {
  const { call } = await setup(t);
  const input = validWorkflowInput();
  const check = { id: 'check', name: 'Check', kind: 'script', dispatch: '', script: 'npm test', position: { x: 0, y: 0 } };
  const created = await call<Workflow>('POST', '/workflows', { ...input, steps: [...input.steps, check] });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.steps[2].model, '', 'a step always carries the key');
});

test('workflows: a workflow with a split and a join saves and reads back with its kinds; a split with an outcome edge is refused', async (t) => {
  const { call } = await setup(t);
  const step = (id: string, name: string, kind: string, extra: object = {}) => ({
    id, name, kind, model: '', dispatch: '', script: '', position: { x: 0, y: 0 }, ...extra,
  });
  const agent = (id: string, name: string) => step(id, name, 'agent', { model: 'opus', dispatch: `Do ${name}.` });
  const edge = (from: string, to: string, rule: object = { kind: 'always' }) => ({ id: `${from}-${to}`, from, to, rule });
  const input = {
    name: 'Team solve',
    initialStepId: 'plan',
    steps: [step('plan', 'Plan', 'script', { script: 'echo plan' }), step('split', 'Split', 'split'), agent('a', 'Ideate A'), agent('b', 'Ideate B'), step('join', 'Join', 'join'), agent('solve', 'Solve')],
    edges: [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'solve')],
  };
  const created = await call<Workflow>('POST', '/workflows', input);
  assert.equal(created.status, 201, created.text);
  const read = await call<Workflow>('GET', `/workflows/${created.body.id}`);
  assert.deepEqual(read.body.steps.map((s) => s.kind), ['script', 'split', 'agent', 'agent', 'join', 'agent']);

  const outcomeSplit = { ...input, edges: input.edges.map((e) => (e.id === 'split-b' ? { ...e, rule: { kind: 'outcome', label: 'b' } } : e)) };
  const refused = await call('POST', '/workflows', outcomeSplit);
  assert.equal(refused.status, 400);
  assert.ok(refused.body.problems.includes('"Split" is a split; every edge from it must be "always".'), refused.text);
});

test('workflows: POST and PUT store a gateway without execution fields, whatever the input held; a gateway that binds is refused', async (t) => {
  const { call } = await setup(t);
  const gatewayExtras = { model: 'ghost', effort: 'bogus', personal: true, needs: ['bogus'], dispatch: 'execute this', script: 'exit 9' };
  const step = (id: string, name: string, kind: string, extra: object = {}) => ({
    id, name, kind, model: '', dispatch: '', script: '', position: { x: 1, y: 2 }, ...extra,
  });
  const agent = (id: string) => step(id, id.toUpperCase(), 'agent', { model: 'opus', dispatch: `Do ${id}.` });
  const edge = (from: string, to: string) => ({ id: `${from}-${to}`, from, to, rule: { kind: 'always' } });
  const input = {
    name: 'Gateways',
    initialStepId: 'plan',
    steps: [agent('plan'), step('split', 'Split', 'split', gatewayExtras), agent('a'), agent('b'), step('join', 'Join', 'join', gatewayExtras), agent('solve')],
    edges: [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'solve')],
  };
  const created = await call<Workflow>('POST', '/workflows', input);
  assert.equal(created.status, 201, created.text);
  const stored = (await call<Workflow>('GET', `/workflows/${created.body.id}`)).body;
  assert.deepEqual([stored.steps[1], stored.steps[4]], [step('split', 'Split', 'split'), step('join', 'Join', 'join')]);

  const updated = await call<Workflow>('PUT', `/workflows/${created.body.id}`, { ...input, id: created.body.id });
  assert.equal(updated.status, 200, updated.text);
  const restored = (await call<Workflow>('GET', `/workflows/${created.body.id}`)).body;
  assert.deepEqual([restored.steps[1], restored.steps[4]], [step('split', 'Split', 'split'), step('join', 'Join', 'join')]);

  const binding = { ...input, steps: input.steps.map((s) => (s.id === 'split' ? { ...s, bindings: { model: 'm' } } : s)) };
  const refused = await call('POST', '/workflows', binding);
  assert.equal(refused.status, 400);
  assert.ok(refused.body.problems.includes('"Split" is a split and binds nothing; remove its bindings.'), refused.text);

  const directory = { ...input, steps: input.steps.map((s) => (s.id === 'join' ? { ...s, cwd: '/work/wt' } : s)) };
  const noDirectory = await call('POST', '/workflows', directory);
  assert.equal(noDirectory.status, 400);
  assert.deepEqual(noDirectory.body.problems, ['"Join" is a join and runs in no directory; remove its cwd.']);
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
      pending: [{ stepId: 'review', from: 0 }],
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
      currentStepNames: ['Review (as run)'],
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
      currentStepNames: ['Review'],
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
      currentStepNames: [],
      stepsCompleted: 2,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T01:00:00.000Z',
    },
  ];
  assert.deepEqual(reply.body, expected);

  const one = await call<Run>('GET', '/runs/old-done');
  assert.equal(one.status, 200);
  assert.equal(one.body.history.length, 2);
  assert.deepEqual(one.body.current, makeCurrent());
  assertError(await call('GET', '/runs/nope'), 404);
});

test('runs: GET /runs lists every running step in history order, then the pending ones', async (t) => {
  const { call, store } = await setup(t);
  const branch = (index: number, stepName: string, status: 'running' | 'succeeded') =>
    makeRecord({ index, stepId: stepName.toLowerCase(), stepName, status });
  await store.runs.put(makeRun({ id: 'both', history: [makeRecord({ index: 0 }), branch(1, 'A', 'running'), branch(2, 'B', 'running')] }));
  await store.runs.put(
    makeRun({
      id: 'one-left',
      createdAt: '2026-09-01T00:00:00.000Z',
      history: [makeRecord({ index: 0 }), branch(1, 'A', 'running'), branch(2, 'B', 'succeeded')],
      pending: [{ stepId: 'review', from: 2 }, { stepId: 'ghost', from: 2 }],
    }),
  );
  const reply = await call<RunSummary[]>('GET', '/runs');
  assert.deepEqual(reply.body.map((r) => [r.id, r.currentStepNames]), [
    ['both', ['A', 'B']],
    ['one-left', ['A', 'Review', 'ghost']],
  ]);
});

test('runs: GET /runs names the open request of a waiting run', async (t) => {
  const { call, store } = await setup(t);
  await store.runs.put(
    makeRun({
      id: 'waiting',
      status: 'waiting',
      history: [makeRecord({ index: 0, asked: 'req-2' })],
      requests: [
        makeRequest({ id: 'req-1', title: 'Old question', status: 'answered' }),
        makeRequest({ id: 'req-2', title: 'Does it work on the device?' }),
      ],
      createdAt: '2026-10-02T00:00:00.000Z',
    }),
  );
  await store.runs.put(
    makeRun({ id: 'answered', requests: [makeRequest({ id: 'req-3', status: 'answered' })], createdAt: '2026-10-01T00:00:00.000Z' }),
  );

  const reply = await call<RunSummary[]>('GET', '/runs');
  assert.equal(reply.status, 200);
  assert.deepEqual(
    reply.body.map((r) => [r.id, r.status, r.openRequest, r.currentStepNames]),
    [
      ['waiting', 'waiting', { id: 'req-2', title: 'Does it work on the device?' }, []],
      ['answered', 'running', undefined, []],
    ],
  );
  assert.ok(!('openRequest' in reply.body[1]), 'no key when the run waits on nothing');
});

test("runs: GET /runs carries each run's counted tokens per model: succeeded attempts only; a run with no counted attempt carries none", async (t) => {
  const { call, store } = await setup(t);
  await store.runs.put(
    makeRun({
      id: 'counted',
      createdAt: '2026-10-02T00:00:00.000Z',
      history: [
        makeRecord({ index: 0, tokens: { input: 1000, output: 100, cached: 800, cacheWrite: 50 } }),
        makeRecord({ index: 1, status: 'failed', tokens: { input: 9000, output: 900 } }),
        makeRecord({ index: 2, tokens: { input: 500, output: 10, cached: 400, cacheWrite: 0 } }),
      ],
    }),
  );
  await store.runs.put(
    makeRun({ id: 'uncounted', createdAt: '2026-10-01T00:00:00.000Z', history: [makeRecord({ index: 0, status: 'failed', tokens: { input: 5, output: 5 } })] }),
  );

  const reply = await call<RunSummary[]>('GET', '/runs');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.map((r) => [r.id, r.counted]), [
    ['counted', [{ model: 'opus', attempts: 2, tokens: { input: 1500, output: 110, cached: 1200, cacheWrite: 50 } }]],
    ['uncounted', undefined],
  ]);
  assert.ok(!('counted' in reply.body[1]), 'no key when no attempt counts');
});

test('runs: POST /runs checks the body and the stored workflow, then calls runs.start with the request', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.workflows.put(makeWorkflow());
  await store.workflows.put(makeWorkflow({ id: 'wf-empty', name: 'Empty', initialStepId: null, steps: [], edges: [] }));
  const stale = makeWorkflow({ id: 'wf-stale', name: 'Stale' });
  stale.steps[0].model = 'retired-model';
  await store.workflows.put(stale);
  await store.contexts.put(makeContext());

  assertMalformed(await call('POST', '/runs', {}), /workflowId.*contextId/);
  assertMalformed(await call('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1', request: 3 }), /request must be a string/);
  assertError(await call('POST', '/runs', { workflowId: 'ghost', contextId: 'ctx-1', request: '' }), 404, /Workflow ghost/);
  assertError(await call('POST', '/runs', { workflowId: 'wf-1', contextId: 'ghost', request: '' }), 404, /Context ghost/);
  assertError(await call('POST', '/runs', { workflowId: 'wf-empty', contextId: 'ctx-1', request: '' }), 409, /no initial step/);
  const invalid = await call('POST', '/runs', { workflowId: 'wf-stale', contextId: 'ctx-1', request: '' });
  const problems = assertInvalid(invalid, 409, 'stale workflow');
  assert.match(invalid.body.error, /^Workflow "Stale" is invalid: /);
  assert.ok(problems.some((p) => p.includes('Implement')), String(problems));
  assert.equal(runs.calls.length, 0);

  const started = await call<Run>('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1', request: 'Fix #12' });
  assert.equal(started.status, 201);
  assert.equal(started.body.id, 'run-started');
  assert.deepEqual(started.body.pending, [{ stepId: 'implement' }]);
  assert.equal(started.body.request, 'Fix #12');
  assert.deepEqual(runs.calls, [{ method: 'start', args: [{ workflowId: 'wf-1', contextId: 'ctx-1', request: 'Fix #12' }] }]);

  await call<Run>('POST', '/runs', { workflowId: 'wf-1', contextId: 'ctx-1' });
  assert.deepEqual(runs.calls.at(-1), { method: 'start', args: [{ workflowId: 'wf-1', contextId: 'ctx-1', request: '' }] });
});

test('runs: POST /runs passes variable values to runs.start and checks their shape', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.workflows.put(makeWorkflow());
  await store.contexts.put(makeContext());
  const start = { workflowId: 'wf-1', contextId: 'ctx-1', request: '' };

  assertMalformed(await call('POST', '/runs', { ...start, variables: ['high'] }), /^variables must be an object of strings$/);
  assertMalformed(await call('POST', '/runs', { ...start, variables: { effort: 3 } }), /^variables\.effort must be a string$/);
  assert.equal(runs.calls.length, 0);

  await call('POST', '/runs', { ...start, variables: { effort: 'xhigh' } });
  assert.deepEqual(runs.calls, [{ method: 'start', args: [{ ...start, variables: { effort: 'xhigh' } }] }]);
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

test('runs: Resume takes no body or { expectedUpdatedAt } and passes it on; a malformed body never reaches the service (F6.L)', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun());
  for (const body of [undefined, {}, { expectedUpdatedAt: T0 }]) assert.equal((await call('POST', '/runs/run-1/resume', body)).status, 200);
  assert.deepEqual(runs.calls.map((c) => c.args), [['run-1', {}], ['run-1', {}], ['run-1', { expectedUpdatedAt: T0 }]]);

  for (const body of [{ expectedUpdatedAt: 5 }, { expectedUpdatedAt: '' }, { expectedUpdatedAt: null }]) {
    assertMalformed(await call('POST', '/runs/run-1/resume', body), /^expectedUpdatedAt must be a non-empty string$/, JSON.stringify(body));
  }
  assertMalformed(await call('POST', '/runs/run-1/resume', [T0]), /^Request body must be a JSON object$/);
  assertError(await call('POST', '/runs/run-1/resume', undefined, '{"expectedUpdatedAt":'), 400);
  assert.equal(runs.calls.length, 3);

  assertError(await call('POST', '/runs/missing/resume', { expectedUpdatedAt: T0 }), 404, /Run missing not found/);
  runs.failNext.resume = Object.assign(new Error('run run-1 changed since the version you saw'), { status: 409 });
  assertError(await call('POST', '/runs/run-1/resume', { expectedUpdatedAt: T0 }), 409, /^run run-1 changed since the version you saw$/);
});

test('errors: service status maps to HTTP status, problems pass through, anything else is 500', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun());
  await store.workflows.put(makeWorkflow());
  await store.contexts.put(makeContext());
  const start = { workflowId: 'wf-1', contextId: 'ctx-1', request: '' };

  runs.failNext.pause = Object.assign(new Error('Run run-1 is not running'), { status: 409 });
  assertError(await call('POST', '/runs/run-1/pause'), 409, /^Run run-1 is not running$/);

  runs.failNext.resume = { status: 404, message: 'gone' };
  assertError(await call('POST', '/runs/run-1/resume'), 404, /^gone$/);

  runs.failNext.cancel = new Error('tmux exploded');
  const crashed = await call('POST', '/runs/run-1/cancel');
  assertError(crashed, 500, /^tmux exploded$/);
  assert.equal(crashed.body.problems, undefined);

  runs.failNext.start = Object.assign(new Error('Workflow is invalid'), { status: 409, problems: ['Step "Implement" has no dispatch'] });
  const refused = await call('POST', '/runs', start);
  assertError(refused, 409, /^Workflow is invalid$/);
  assert.deepEqual(refused.body.problems, ['Step "Implement" has no dispatch']);

  runs.failNext.start = Object.assign(new Error('odd status'), { status: 'teapot' });
  assertError(await call('POST', '/runs', start), 500, /odd status/);

  store.runs.failList = new Error('disk on fire');
  assertError(await call('GET', '/runs'), 500, /disk on fire/);
});

test('runs: step log returns StepLog and validates params', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun({ history: [makeRecord({ index: 0, status: 'running' })] }));

  const reply = await call<StepLog>('GET', '/runs/run-1/steps/0/log?tail=4096');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { runId: 'run-1', index: 0, log: 'log of run-1/0' }, 'how to attach is the terminal\'s: GET /runs/:id/terminal');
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

test('runs: step prompt returns PromptText for agent steps only', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(
    makeRun({
      history: [
        makeRecord({ index: 0 }),
        makeRecord({ index: 1, stepId: 'review', stepName: 'Check', kind: 'script', runner: undefined, status: 'running' }),
        makeRecord({ index: 2, stepId: 'split', stepName: 'Split', kind: 'split', runner: undefined }),
      ],
    }),
  );

  const reply = await call<PromptText>('GET', '/runs/run-1/steps/0/prompt');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { runId: 'run-1', index: 0, text: '# Task\n\nprompt of run-1/0' });
  assert.deepEqual(runs.calls, [{ method: 'stepPrompt', args: ['run-1', 0] }]);

  assertError(await call('GET', '/runs/run-1/steps/1/prompt'), 404, /script step/);
  assertError(await call('GET', '/runs/run-1/steps/2/prompt'), 404, /is a split step and has no prompt/);
  assertError(await call('GET', '/runs/run-1/steps/5/prompt'), 404, /no step 5/);
  assertError(await call('GET', '/runs/run-1/steps/x/prompt'), 400, /index/);
  assertError(await call('GET', '/runs/ghost/steps/0/prompt'), 404, /Run ghost/);
  assert.equal(runs.calls.length, 1);
});

test('runs: artifacts are served as text/plain, only when registered on the run', async (t) => {
  const { call, store, runs } = await setup(t);
  await store.runs.put(makeRun({ current: makeCurrent({ artifacts: [makeArtifact('plan.md'), makeArtifact('notes v2.md')] }) }));

  const plan = await call('GET', '/runs/run-1/artifacts/plan.md');
  assert.equal(plan.status, 200);
  assert.match(plan.type, /^text\/plain; charset=utf-8$/);
  assert.equal(plan.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(plan.text, 'contents of plan.md');
  assert.deepEqual(runs.calls.at(-1), { method: 'artifact', args: ['run-1', 'plan.md', undefined] });

  const notes = await call('GET', `/runs/run-1/artifacts/${encodeURIComponent('notes v2.md')}?tail=100`);
  assert.equal(notes.text, 'contents of notes v2.md');
  assert.deepEqual(runs.calls.at(-1), { method: 'artifact', args: ['run-1', 'notes v2.md', 100] });

  const callsBefore = runs.calls.length;
  assertError(await call('GET', '/runs/run-1/artifacts/missing.md'), 404, /no artifact "missing\.md"/);
  assertError(await call('GET', `/runs/run-1/artifacts/${encodeURIComponent('../plan.md')}`), 404, /no artifact/);
  assertError(await call('GET', '/runs/run-1/artifacts/plan.md?tail=0'), 400, /tail/);
  assertError(await call('GET', '/runs/ghost/artifacts/plan.md'), 404, /Run ghost/);
  assert.equal(runs.calls.length, callsBefore);
});

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

test('plumbing: malformed JSON and unknown routes return JSON errors', async (t) => {
  const { call } = await setup(t);
  assertError(await call('POST', '/contexts', undefined, '{"name": '), 400);
  assertError(await call('GET', '/nope'), 404, /No route for GET \/api\/nope/);
});

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

test('requests: GET /requests filters by status, open by default, and refuses other values', async (t) => {
  const { call, runs } = await setup(t);
  const summary: RequestSummary = {
    request: makeRequest(),
    workflowName: 'Implement and review',
    contextName: 'Rails repo',
    runStatus: 'waiting',
    messageArtifact: '0-implement.md',
  };
  runs.summaries = [summary];

  const open = await call<RequestSummary[]>('GET', '/requests');
  assert.equal(open.status, 200);
  assert.deepEqual(open.body, [summary]);
  await call('GET', '/requests?status=answered');
  await call('GET', '/requests?status=all');
  await call('GET', '/requests?status=open');
  assert.deepEqual(runs.calls.map((c) => c.args[0]), ['open', 'answered', 'all', 'open']);

  assertError(await call('GET', '/requests?status=cancelled'), 400, /status must be one of: open, answered, all/);
  assertError(await call('GET', '/requests?status=open&status=all'), 400, /status must be one of/);
  assertError(await call('GET', '/requests?status='), 400, /status must be one of/);
  assert.equal(runs.calls.length, 4);
});

test('requests: POST /requests/:id/answer checks the body shape, then delegates', async (t) => {
  const { call, runs } = await setup(t);

  for (const [label, body, pattern] of [
    ['no body', undefined, /^text must be a string$/],
    ['an array', ['works'], /^Request body must be a JSON object$/],
    ['no text', { option: 'works' }, /^text must be a string$/],
    ['text not a string', { text: 3 }, /^text must be a string$/],
    ['option not a string', { option: 1, text: '' }, /^option must be a string$/],
    ['option null', { option: null, text: 'x' }, /^option must be a string$/],
  ] as const) {
    assertMalformed(await call('POST', '/requests/req-1/answer', body), pattern, label);
  }
  assert.equal(runs.calls.length, 0);

  const answered = await call<Run>('POST', '/requests/req-1/answer', { option: 'broken', text: 'The button is grey.', extra: 1 });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.body.pending[0]?.answer, 'req-1');
  await call('POST', '/requests/req-2/answer', { text: '  free text  ' });
  assert.deepEqual(runs.calls, [
    { method: 'answer', args: ['req-1', { option: 'broken', text: 'The button is grey.' }] },
    { method: 'answer', args: ['req-2', { text: '  free text  ' }] },
  ]);

  // The service decides on options, blank text and state.
  runs.failNext.answer = Object.assign(new Error('answer to "Q" must choose one of: works, broken'), { status: 400 });
  assertError(await call('POST', '/requests/req-1/answer', { option: 'maybe', text: '' }), 400, /must choose one of/);
  runs.failNext.answer = Object.assign(new Error('request ghost not found'), { status: 404 });
  assertError(await call('POST', '/requests/ghost/answer', { text: 'x' }), 404, /not found/);
  runs.failNext.answer = Object.assign(new Error('request "Q" is answered'), { status: 409 });
  assertError(await call('POST', '/requests/req-1/answer', { text: 'x' }), 409, /is answered/);
});

test('requests: POST /requests/:id/decline delegates and passes service errors through', async (t) => {
  const { call, runs } = await setup(t);
  const declined = await call<Run>('POST', '/requests/req-1/decline');
  assert.equal(declined.status, 200, declined.text);
  assert.equal(declined.body.status, 'failed');
  assert.deepEqual(runs.calls, [{ method: 'decline', args: ['req-1'] }]);

  runs.failNext.decline = Object.assign(new Error('run run-1 is running, not waiting'), { status: 409 });
  assertError(await call('POST', '/requests/req-1/decline'), 409, /not waiting/);
  assertError(await call('GET', '/requests/req-1'), 404, /No route for GET/);
});

// ---------------------------------------------------------------------------
// What the owner must know of each attempt (domain/standing.ts), in the run and in the list
// ---------------------------------------------------------------------------

const ms = (s: number) => Date.parse(T0) + s * 1000;
function attemptOf(steps: ((a: Attempt) => Attempt)[]): Attempt {
  const made = authorizeAttempt({ id: 'att-1', replaces: [] }, ms(0));
  assert.ok(!('refused' in made));
  return steps.reduce((a, step) => step(a), made);
}
const sentTo = (a: Attempt, answer: LaunchAnswer = { kind: 'sent' }) => launchAnswered(a, { attemptId: a.id, revision: a.revision, answer }, ms(1)).attempt;
const seenAs = (seen: Observation, s = 2) => (a: Attempt) => observeAttempt(a, { attemptId: a.id, revision: a.revision, by: 'observe', seen }, ms(s)).attempt;
const stopped = (a: Attempt) => requestStop(a, 'cancelled', ms(3)).attempt;
const claim = T0;
const ATTEMPTS = {
  launching: () => attemptOf([sentTo]),
  'launch problem': () => attemptOf([(a) => sentTo(a, { kind: 'unknown', why: 'the terminal server did not answer in time' })]),
  'launch given up': () => attemptOf([(a) => sentTo(a, { kind: 'refused', why: 'tmux is not installed' })]),
  running: () => attemptOf([sentTo, seenAs({ kind: 'alive', claimedAt: claim, orphaned: false })]),
  'stopping launch': () => attemptOf([sentTo, stopped]),
  'stopping launch problem': () => attemptOf([(a) => sentTo(a, { kind: 'unknown', why: 'the terminal server did not answer in time' }), stopped]),
  'stopping given up': () => attemptOf([(a) => sentTo(a, { kind: 'refused', why: 'tmux is not installed' }), stopped]),
  stopping: () => attemptOf([sentTo, seenAs({ kind: 'alive', claimedAt: claim, orphaned: false }), stopped]),
  orphaned: () => attemptOf([sentTo, seenAs({ kind: 'alive', claimedAt: claim, orphaned: true, reason: 'process 12 still runs' })]),
  'unknown, clear': () => attemptOf([sentTo, seenAs({ kind: 'unknown', claimedAt: claim, noSurvivorsSeen: true, reason: 'the lock file is gone' })]),
  'unknown, blind': () => attemptOf([sentTo, seenAs({ kind: 'unknown', claimedAt: claim, reason: 'ps failed' })]),
  'unknown launch': () => attemptOf([sentTo, seenAs({ kind: 'unknown', reason: 'EACCES on the attempt directory' })]),
  lost: () => attemptOf([sentTo, seenAs({ kind: 'dead', claimedAt: claim, evidence: 'released' })]),
  exited137: () => attemptOf([sentTo, seenAs({ kind: 'completed', claimedAt: claim, at: T0, code: 137, signal: 'SIGKILL', stopped: false })]),
} satisfies Record<string, () => Attempt>;

test('runs: a run tells, for each attempt that is not simply done, its phase, why it waits and whether the owner may confirm its end', async (t) => {
  const { call, store } = await setup(t);
  const names = Object.keys(ATTEMPTS) as (keyof typeof ATTEMPTS)[];
  const history = names.map((name, index) => {
    const attempt = ATTEMPTS[name]();
    const ended = attempt.lifecycle.kind === 'ended';
    return makeRecord({ index, stepName: name, attempt, status: ended ? 'failed' : 'running', ...(name === 'exited137' ? { exitCode: 137 } : {}) });
  });
  await store.runs.put(makeRun({ id: 'mixed', history }));
  const { body } = await call<RunView>('GET', '/runs/mixed');
  const shown = new Map(body.standing!.map((s) => [history[s.index].stepName, s]));
  const brief = (name: string) => {
    const s = shown.get(name);
    return s && [s.phase, s.wait?.kind, s.actions.join(), s.evidence, s.orphaned].filter((v) => v !== undefined).join(' ');
  };
  assert.deepEqual(Object.fromEntries(names.map((n) => [n, brief(n)])), {
    launching: 'launching ',
    'launch problem': 'launching launch ',
    'launch given up': 'launching launch ',
    running: 'running ',
    'stopping launch': 'stopping ',
    'stopping launch problem': 'stopping launch ',
    'stopping given up': 'stopping launch ',
    stopping: 'stopping ',
    orphaned: 'running blocked  true',
    'unknown, clear': 'running unknown confirm-ended',
    'unknown, blind': 'running unknown ',
    'unknown launch': 'launching unknown ',
    lost: 'lost  released',
    exited137: undefined,
  });
  assert.deepEqual(names.filter((n) => shown.get(n)?.unclaimed), ['launching', 'launch problem', 'launch given up', 'stopping launch', 'stopping launch problem', 'stopping given up', 'unknown launch']);
  assert.deepEqual(shown.get('launch problem')!.wait, { kind: 'launch', reason: 'the terminal server did not answer in time', nextCheckAt: new Date(ms(6)).toISOString(), sendsLeft: 4 });
  assert.equal(shown.get('launch given up')!.wait!.sendsLeft, 0);
  assert.match(shown.get('launch given up')!.wait!.reason, /withdraws it: tmux is not installed/);
  // recovery-guidance (review 31). Once the run wants the step to end, Rails sends no more and withdraws it now: the reason stays, and
  // no send count or send time is shown, because none of them applies any more.
  assert.deepEqual(shown.get('stopping launch problem')!.wait, { kind: 'launch', reason: 'the terminal server did not answer in time' });
  assert.deepEqual(shown.get('stopping given up')!.wait, { kind: 'launch', reason: 'Rails sends it no more and withdraws it: tmux is not installed' });
  assert.deepEqual(shown.get('unknown, clear')!.wait, { kind: 'unknown', reason: 'the lock file is gone', since: new Date(ms(2)).toISOString(), nextCheckAt: new Date(ms(4)).toISOString() });
  assert.equal(shown.get('unknown, clear')!.attemptId, 'att-1');

  // A run that no longer goes on takes no confirmation, and a run with nothing to tell has no standing at all.
  await store.runs.put(makeRun({ id: 'over', status: 'failed', history: [history[names.indexOf('unknown, clear')]] }));
  assert.deepEqual((await call<RunView>('GET', '/runs/over')).body.standing!.map((s) => s.actions), [[]]);
  await store.runs.put(makeRun({ id: 'plain', history: [makeRecord({ index: 0 })] }));
  assert.equal('standing' in (await call<RunView>('GET', '/runs/plain')).body, false);
});

test('runs: every route that answers a run answers it with its standing', async (t) => {
  const { call, store } = await setup(t);
  const running = makeRecord({ index: 0, status: 'running', attempt: ATTEMPTS['unknown, clear']() });
  await store.runs.put(makeRun({ id: 'run-1', history: [running] }));
  for (const [method, path, body] of [
    ['GET', '/runs/run-1'], ['POST', '/runs/run-1/pause'], ['POST', '/runs/run-1/resume', {}],
    ['POST', '/runs/run-1/steps/0/confirm-ended', { attemptId: 'att-1', expectedUpdatedAt: T0 }],
  ] as const) {
    const reply = await call<RunView>(method, path, body);
    assert.deepEqual(reply.body.standing?.map((s) => s.actions), [['confirm-ended']], `${method} ${path}`);
  }
  const cancelled = await call<RunView>('POST', '/runs/run-1/cancel');
  assert.deepEqual(cancelled.body.standing?.map((s) => s.actions), [[]], 'a cancelled run takes no confirmation');
});

test('runs: the list tells launching, running and stopping steps apart, with stop first, and counts only steps that are over', async (t) => {
  const { call, store } = await setup(t);
  const rec = (index: number, stepName: string, attempt?: Attempt, status: StepRecord['status'] = 'running') => makeRecord({ index, stepName, status, ...(attempt ? { attempt } : {}) });
  await store.runs.put(makeRun({
    id: 'mixed',
    history: [
      rec(0, 'Plan', undefined, 'succeeded'), rec(1, 'Old', undefined), rec(2, 'Launch', ATTEMPTS.launching()), rec(3, 'Work', ATTEMPTS.running()),
      rec(4, 'Halt', ATTEMPTS['stopping launch']()), rec(5, 'Stop', ATTEMPTS.stopping()), rec(6, 'Gone', ATTEMPTS.lost(), 'failed'),
      rec(7, 'Doubt', ATTEMPTS['unknown, clear']()),
    ],
    pending: [{ stepId: 'review', from: 0 }],
    calls: [{ id: 'c1', tool: 'echo', stepIndex: 3, status: 'working', input: {}, answers: [] } as unknown as NonNullable<Run['calls']>[number]],
  }));
  const [summary] = (await call<RunSummary[]>('GET', '/runs')).body;
  assert.deepEqual(summary.currentStepNames, ['Old', 'Launch (launching)', 'Work', 'Halt (stopping)', 'Stop (stopping)', 'Doubt', 'Review', 'in tool: echo']);
  assert.equal(summary.stepsCompleted, 2);
});
