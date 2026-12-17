import { createLegacyWorkload } from './workload/legacy';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Call, CallResult, Context, Run, Step, Tool, VariableDef, Workflow } from '../shared/types';
import { toRunSummary } from './api';
import { BrokerRequestError } from './brokerClient';
import { readChildMessage } from './calls';
import { createEngine, EngineError } from './engine';
import { createFsm } from './fsm';
import { createStore } from './store';
import type { AppConfig } from './interfaces';
import { FakeBrokerClient, FakeWorkload, FakeHarnessAdapters, FakeScriptRunner, MemoryStore } from './testing/fakes';

async function capture<T>(fn: () => Promise<T>): Promise<{ logged: string[]; value: T }> {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    return { logged, value: await fn() };
  } finally {
    console.error = original;
  }
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  return (await capture(fn)).value;
}

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

const T0 = '2026-12-07T10:00:00.000Z';

function script(id: string): Step {
  return { id, name: id, kind: 'script', model: '', dispatch: '', script: `# ${id}`, position: { x: 0, y: 0 } };
}

function agent(id: string): Step {
  return { id, name: id, kind: 'agent', model: 'opus', dispatch: `do ${id}`, script: '', position: { x: 0, y: 0 } };
}

async function harness(tools: Tool[] = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'calls-journey-'));
  roots.push(root);
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const store = new MemoryStore(path.join(root, 'data'));
  const workload = new FakeWorkload();
  const broker = new FakeBrokerClient();
  const config: AppConfig = { port: 0, tickMs: 1000, broker: { url: 'http://127.0.0.1:3002/broker' }, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000, onRequest: 'notify' };
  const hookTitles: string[] = [];
  const notify = (_command: string, env: Record<string, string>) => void hookTitles.push(env.WF_REQUEST_TITLE);
  const harnesses = new FakeHarnessAdapters();
  let skew = 0;
  const make = () => createEngine({ store, broker, harnesses, now: () => Date.now() + skew, scripts: new FakeScriptRunner(), workload, terminalSocket: 'rails-test', legacy: createLegacyWorkload(), fsm: createFsm(), config, notify });
  let engine = make();
  const context: Context = { id: 'ctx', name: 'tools test', cwd: projectDir, text: '', tools, createdAt: T0, updatedAt: T0 };
  await store.contexts.put(context);

  async function workflow(id: string, steps = 1, extra: Partial<Workflow> & { variables?: VariableDef[] } = {}): Promise<Workflow> {
    const ids = Array.from({ length: steps }, (_, i) => `s${i + 1}`);
    const wf: Workflow = {
      id,
      name: id,
      version: 1,
      initialStepId: 's1',
      variables: [],
      steps: ids.map(script),
      edges: ids.slice(1).map((to, i) => ({ id: `e${i}`, from: ids[i], to, rule: { kind: 'always' } })),
      createdAt: T0,
      updatedAt: T0,
      ...extra,
    };
    await store.workflows.put(wf);
    return wf;
  }

  async function getRun(id: string): Promise<Run> {
    const run = await store.runs.get(id);
    assert.ok(run, `run ${id} exists`);
    return run;
  }

  const runs = async () => [...store.runs.items.values()];
  const childrenOf = async (runId: string) => (await runs()).filter((r) => r.parent?.runId === runId);

  async function until(runId: string, reached: (run: Run) => boolean, what: string): Promise<Run> {
    let run = await getRun(runId);
    for (let i = 0; i < 8 && !reached(run); i++) {
      await engine.tick();
      run = await getRun(runId);
    }
    assert.ok(reached(run), `${what}; run ${run.workflow.name} is ${run.status} (${run.error ?? 'no error'}) with ${run.history.length} step(s)`);
    return run;
  }

  const running = (index: number) => (run: Run) => run.history[index]?.status === 'running';

  function env(runId: string, index: number): Record<string, string> {
    const launch = workload.launched(runId, index);
    assert.ok(launch, `step ${index} of run ${runId} was launched`);
    return launch.env ?? {};
  }

  async function finish(runId: string, index: number, output: string, code = 0): Promise<void> {
    const dir = store.stepDir(runId, index);
    await writeFile(path.join(dir, 'log.txt'), output);
    workload.finishStep(dir, code);
  }

  function start(wf: Workflow, variables?: Record<string, string>) {
    return engine.start({ workflowId: wf.id, contextId: 'ctx', request: 'what the person asked', variables });
  }

  const callOf = (run: Run, i = 0): Call => {
    const call = run.calls?.[i];
    assert.ok(call, `run has call ${i}`);
    return call;
  };

  return {
    store,
    workload,
    broker,
    harnesses,
    hookTitles,
    advance: (ms: number) => void (skew += ms),
    get engine() {
      return engine;
    },
    restart() {
      engine = make();
    },
    workflow,
    getRun,
    runs,
    childrenOf,
    until,
    running,
    env,
    finish,
    start,
    callOf,
    artifact: (runId: string, name: string) => readFile(path.join(store.artifactsDir(runId), name), 'utf8'),
  };
}

const echoTool: Tool = { name: 'echo', workflowId: 'tool-echo', fixed: {} };
const holdTool: Tool = { name: 'hold', workflowId: 'tool-hold', fixed: {} };
const echoVariables: VariableDef[] = [{ name: 'word', type: 'string', default: '', description: 'the word to echo' }];

async function echoAndHold(h: Awaited<ReturnType<typeof harness>>, hold: { release?: string } = { release: 'stop' }) {
  await h.workflow('tool-echo', 1, { variables: echoVariables, description: 'Echoes a word back.', outputs: [{ name: 'reply' }] });
  await h.workflow('tool-hold', 1, { outputs: [{ name: 'url' }], ...hold });
}

function requestOf(call: Call): string {
  const id = (call.result as { requestId?: string } | undefined)?.requestId;
  assert.ok(id, `call ${call.id} has asked a request`);
  return id;
}

const HOLD = 'App is up.\nVARS: {"url": "http://localhost:9999"}\nASK: {"title": "Stop the app?", "options": ["stop"], "to": "caller"}';

async function holdOpen(h: Awaited<ReturnType<typeof harness>>, callerSteps = 1) {
  const caller = await h.start(await h.workflow('caller', callerSteps));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "hold", "input": {}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, HOLD);
  const held = await h.until(caller.id, h.running(1), 'the caller continues with the hold');
  return { caller: held, childId };
}

test('a tool that ends: the caller continues with done, the outputs and the message; the child knows its caller', async () => {
  const h = await harness([echoTool, holdTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  const tools = JSON.parse(h.env(caller.id, 0).WF_TOOLS_JSON);
  assert.deepEqual(tools[0], { name: 'echo', description: 'Echoes a word back.', inputs: echoVariables, outputs: [{ name: 'reply' }] });
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');

  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  assert.equal(working.status, 'running');
  assert.ok(toRunSummary(working).currentStepNames.includes('in tool: echo'), 'the runs list names the tool');
  const call = h.callOf(working);
  const child = await h.getRun(call.childRunId!);
  assert.deepEqual(child.parent, { runId: caller.id, callId: call.id, tool: 'echo', chain: ['caller'] });
  assert.equal(child.request, '', 'a child shares nothing but its inputs');
  assert.equal(child.current.vars.cwd, child.context.cwd, "a child starts in the context's directory");
  assert.equal(child.variables.word, 'hi');
  assert.equal(toRunSummary(child).parentRunId, caller.id);

  await h.until(child.id, h.running(0), 'the child runs');
  await h.finish(child.id, 0, 'echoed hi\nVARS: {"reply": "hi back"}');
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  const result = h.callOf(continued).result as Extract<CallResult, { state: 'done' }>;
  assert.equal(h.callOf(continued).status, 'done');
  assert.deepEqual(result.outputs, { reply: 'hi back' });
  assert.equal(result.messageArtifact, '0-echo.result.md');
  assert.equal(await h.artifact(caller.id, '0-echo.result.md'), 'echoed hi', 'the reporting lines are stripped');
  const e = h.env(caller.id, 1);
  assert.deepEqual([e.WF_CALL_ID, e.WF_CALL_TOOL, e.WF_CALL_STATE, e.WF_CALL_OUT_REPLY], [call.id, 'echo', 'done', 'hi back']);
  assert.deepEqual(continued.history[1].continues, { call: call.id, result, resumed: false });

  await h.finish(caller.id, 1, `state=${e.WF_CALL_STATE} reply=${e.WF_CALL_OUT_REPLY}`);
  const done = await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  assert.equal(done.history.length, 2);
  assert.equal((await h.getRun(child.id)).status, 'done');
});

test('a quota retry after a tool returns keeps its result and avoids both logins that ran out', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  h.broker.fallbacks.set('opus', 'gpt-6-astra');
  const { id } = await h.start(await h.workflow('caller', 1, { steps: [agent('s1')] }));
  const claude = h.harnesses.get('claude');
  async function hitLimit(index: number) {
    claude.failure = { kind: 'usage_limit', message: 'out of usage', resetAt: new Date(Date.now() + 3_600_000).toISOString() };
    h.workload.finishStep(h.store.stepDir(id, index), 1);
    const retried = await h.until(id, h.running(index + 1), 'the step retries on another login');
    claude.failure = undefined;
    return retried.history[index + 1];
  }

  await h.until(id, h.running(0), 'the caller runs');
  assert.equal((await hitLimit(0)).runner?.account, 'claude-personal');
  await writeFile(path.join(h.store.stepDir(id, 1), 'last.md'), 'CALL: {"tool":"echo","input":{"word":"hi"}}');
  h.workload.finishStep(h.store.stepDir(id, 1), 0);
  const call = h.callOf(await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts'));
  await h.until(call.childRunId!, h.running(0), 'the child runs');
  await h.finish(call.childRunId!, 0, 'echoed hi\nVARS: {"reply":"hi back"}');
  const continued = await h.until(id, h.running(2), 'the caller gets the result');
  const retry = await hitLimit(2);
  assert.deepEqual(h.broker.requests.at(-1)?.blocked?.map((b) => b.account), ['claude-personal', 'claude-work']);
  assert.equal(retry.runner?.model, 'gpt-6-astra');
  assert.deepEqual(retry.continues, { call: call.id, result: h.callOf(continued).result, resumed: false });
  assert.equal(h.env(id, 3).WF_CALL_OUT_REPLY, 'hi back');
  const prompt = await readFile(path.join(h.store.stepDir(id, 3), 'prompt.md'), 'utf8');
  assert.match(prompt, /The previous attempt \(step 2\)/);
  assert.match(prompt, /You continue step 1 "s1", which called tool "echo"/);
});

test('Resume after a failed continuation restores the completed tool result without a second child', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const { id } = await h.start(await h.workflow('caller'));
  await h.until(id, h.running(0), 'the caller runs');
  await h.finish(id, 0, 'CALL: {"tool":"echo"}');
  const call = h.callOf(await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts'));
  await h.until(call.childRunId!, h.running(0), 'the child runs');
  await h.finish(call.childRunId!, 0, 'done\nVARS: {"reply":"original"}');
  await h.until(id, h.running(1), 'the caller gets the result');
  await h.finish(id, 1, 'could not save the result', 1);
  const failed = await quiet(() => h.until(id, (r) => r.status === 'failed', 'the caller fails'));
  assert.equal(failed.failedStep, 1);
  assert.deepEqual(failed.resumePoint?.pending[0].call, { id: call.id, result: h.callOf(failed).result });
  h.restart();
  const resumed = await h.engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
  assert.equal(resumed.failedStep, undefined);
  await h.until(id, h.running(2), 'the continuation runs again');
  assert.equal(h.env(id, 2).WF_CALL_JSON, h.env(id, 1).WF_CALL_JSON);
  assert.equal(h.env(id, 2).WF_CALL_OUT_REPLY, 'original');
  assert.equal((await h.childrenOf(id)).length, 1);
  await h.finish(id, 2, 'saved');
  await h.until(id, (r) => r.status === 'done', 'the caller ends');
});

test('a released call returns a failure to its waiting branch on Resume, even if the child never started', async () => {
  for (const started of [false, true]) {
    const h = await harness([echoTool]);
    await echoAndHold(h);
    const { id } = await h.start(await h.workflow('caller', 3, {
      steps: [{ ...script('s1'), kind: 'split', script: '' }, script('A'), script('B')],
      edges: ['A', 'B'].map((to) => ({ id: to, from: 's1', to, rule: { kind: 'always' } })),
    }));
    await h.until(id, h.running(2), 'both branches start');
    await h.finish(id, 1, 'CALL: {"tool":"echo"}');
    if (started) await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts');
    await h.finish(id, 2, 'B failed', 1);
    const failed = await quiet(() => h.until(id, (r) => r.status === 'failed', 'B fails the run'));
    assert.equal(h.callOf(failed).status, 'released');
    h.restart();
    await h.engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
    const resumed = await h.until(id, h.running(4), 'both branches continue');
    assert.deepEqual(resumed.history.slice(3).map((r) => r.stepId), ['B', 'A']);
    assert.equal(h.env(id, 4).WF_CALL_STATE, 'failed');
    assert.match(JSON.parse(h.env(id, 4).WF_CALL_JSON).result.error, /released/);
    assert.equal((await h.childrenOf(id)).length, started ? 1 : 0);
    await h.finish(id, 3, 'B recovered');
    await h.finish(id, 4, 'A handled the release');
    await h.until(id, (r) => r.status === 'done', 'the caller ends');
  }
});

test('a failed caller resumes with the release of a held tool instead of its stale question', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  await h.finish(caller.id, 1, 'failed while answering', 1);
  const failed = await quiet(() => h.until(caller.id, (r) => r.status === 'failed', 'the caller fails'));
  await h.engine.resume(caller.id, { expectedUpdatedAt: failed.updatedAt });
  await h.until(caller.id, h.running(2), 'the caller retries');
  assert.equal(h.env(caller.id, 2).WF_CALL_STATE, 'failed');
  assert.deepEqual(JSON.parse(h.env(caller.id, 2).WF_CALLS_JSON), []);
  await h.until(childId, h.running(1), 'the child gets its release answer');
  assert.equal(h.env(childId, 1).WF_ANSWER_OPTION, 'stop');
});

function asFailedBeforeRecoveryPoints(run: Run, heldResult: CallResult | undefined): Run {
  delete run.resumePoint;
  delete run.failedStep;
  run.calls![0].result = heldResult;
  return run;
}

test('R25-F5: a caller that failed before recovery points existed resumes with the release of its held tool, not the closed question', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller } = await holdOpen(h);
  const held = structuredClone(h.callOf(await h.getRun(caller.id)).result);
  await h.finish(caller.id, 1, 'failed while answering', 1);
  const failed = await quiet(() => h.until(caller.id, (r) => r.status === 'failed', 'the caller fails'));
  await h.store.runs.put(asFailedBeforeRecoveryPoints(failed, held));
  await h.engine.resume(caller.id, { expectedUpdatedAt: failed.updatedAt });
  await h.until(caller.id, h.running(2), 'the caller retries');
  assert.equal(h.env(caller.id, 2).WF_CALL_STATE, 'failed');
  assert.match(JSON.parse(h.env(caller.id, 2).WF_CALL_JSON).result.error, /released/);
});

test('R25-F3 P1: a caller never gets a question from a tool run that fails in the same tick, also when Rails dies before that run ended', async () => {
  const pairTool: Tool = { name: 'pair', workflowId: 'tool-pair', fixed: {} };
  const h = await harness([pairTool]);
  await h.workflow('tool-pair', 4, {
    steps: [{ ...script('s1'), kind: 'split', script: '' }, script('A'), script('B'), script('C')],
    edges: ['A', 'B', 'C'].map((to) => ({ id: to, from: 's1', to, rule: { kind: 'always' } })),
    outputs: [{ name: 'url' }],
  });
  const caller = await h.start(await h.workflow('caller', 2));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "pair", "input": {}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.until(childId, h.running(3), 'all branches of the child run');
  await h.finish(childId, 1, HOLD);
  await h.finish(childId, 2, 'B failed', 1);
  const put = h.store.runs.put.bind(h.store.runs);
  h.store.runs.put = async (x: Run) => { if (x.id === childId && x.status === 'failed') throw new Error('rails died'); return put(x); };
  await quiet(() => h.engine.tick());
  h.store.runs.put = put;
  const stored = await h.getRun(childId);
  assert.deepEqual([stored.status, stored.error], ['running', 'step exited 1'], 'the failure of the tool run is saved before it ends');
  assert.deepEqual(stored.requests.map((q) => [q.to, q.status]), [['caller', 'cancelled']], 'its question is closed in that save');
  h.restart();
  const seen: string[] = [];
  for (let i = 0; i < 2; i++) {
    await quiet(() => h.engine.tick());
    seen.push((await h.getRun(caller.id)).history[1] ? h.env(caller.id, 1).WF_CALL_STATE : 'not launched');
  }
  assert.deepEqual(seen, ['not launched', 'failed'], 'the caller waits one tick, then continues with the failure');
});

test('R25-F3 I1-1: a held tool gets its release answer, not the answer its caller gave in the tick that failed it, also when the write that ends the caller is rejected', async () => {
  for (const rejected of [false, true]) {
    const h = await harness([holdTool]);
    await echoAndHold(h);
    const caller = await h.start(await h.workflow('caller', 3, {
      steps: [{ ...script('s1'), kind: 'split', script: '' }, script('A'), script('B')],
      edges: ['A', 'B'].map((to) => ({ id: to, from: 's1', to, rule: { kind: 'always' } })),
    }));
    await h.until(caller.id, h.running(2), 'both branches of the caller run');
    await h.finish(caller.id, 1, 'CALL: {"tool": "hold", "input": {}}');
    const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
    const childId = h.callOf(working).childRunId!;
    await h.until(childId, h.running(0), 'the child runs');
    await h.finish(childId, 0, 'ASK: {"title": "Server action?", "options": ["stop", "restart"], "to": "caller"}');
    const call = h.callOf(await h.until(caller.id, h.running(3), 'the caller continues with the hold'));
    await h.finish(caller.id, 3, `ANSWER: ${JSON.stringify({ call: call.id, request: requestOf(call), option: 'restart' })}`);
    await h.finish(caller.id, 2, 'B failed', 1);
    const put = h.store.runs.put.bind(h.store.runs);
    if (rejected) h.store.runs.put = async (x: Run) => { if (x.id === caller.id && x.status === 'failed') throw new Error('disk full'); return put(x); };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    const failed = await quiet(() => h.until(caller.id, (r) => r.status === 'failed', 'the caller fails'));
    assert.equal(h.callOf(failed).status, 'released');
    await h.until(childId, h.running(1), 'the child goes on');
    assert.equal(h.env(childId, 1).WF_ANSWER_OPTION, 'stop', rejected ? 'the end of the caller was rejected once' : 'every write went through');
  }
});

test('an automatic quota retry stays inside the child and its caller sees only the final result', async () => {
  const h = await harness([echoTool]);
  await h.workflow('tool-echo', 1, { steps: [agent('s1')], outputs: [{ name: 'reply' }] });
  const { id } = await h.start(await h.workflow('caller'));
  await h.until(id, h.running(0), 'the caller runs');
  await h.finish(id, 0, 'CALL: {"tool":"echo"}');
  const call = h.callOf(await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts'));
  const child = call.childRunId!;
  await h.until(child, h.running(0), 'the child runs');
  const claude = h.harnesses.get('claude');
  claude.failure = { kind: 'usage_limit', message: 'out of usage' };
  h.workload.finishStep(h.store.stepDir(child, 0), 1);
  const retried = await h.until(child, h.running(1), 'the child retries');
  claude.failure = undefined;
  assert.deepEqual(retried.history.map((r) => r.runner?.account), ['claude-work', 'claude-personal']);
  assert.equal(h.callOf(await h.getRun(id)).status, 'working');
  await writeFile(path.join(h.store.stepDir(child, 1), 'last.md'), 'ok\nVARS: {"reply":"ready"}');
  h.workload.finishStep(h.store.stepDir(child, 1), 0);
  const resumed = await h.until(id, h.running(1), 'the caller gets the result');
  assert.equal(h.callOf(resumed).status, 'done');
  assert.equal(h.env(id, 1).WF_CALL_OUT_REPLY, 'ready');
  assert.equal((await h.childrenOf(id)).length, 1);
});

test('resuming a failed child before or after delivery gives the caller the original result once and routes new questions to the user', async () => {
  for (const delivered of [false, true]) {
    const h = await harness([holdTool]);
    await echoAndHold(h);
    const { id } = await h.start(await h.workflow('caller'));
    await h.until(id, h.running(0), 'the caller runs');
    await h.finish(id, 0, 'CALL: {"tool":"hold"}');
    const call = h.callOf(await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts'));
    const child = call.childRunId!;
    await h.until(child, h.running(0), 'the child runs');
    await h.finish(child, 0, 'Startup failed', 1);
    await quiet(() => h.until(child, (r) => r.status === 'failed', 'the child fails'));
    if (delivered) await h.until(id, h.running(1), 'the caller reads the failure');
    else assert.equal(h.callOf(await h.getRun(id)).status, 'working');
    await h.engine.resume(child, { expectedUpdatedAt: (await h.getRun(child)).updatedAt });
    h.restart();
    await h.until(child, h.running(1), 'the child runs again');
    await h.finish(child, 1, HOLD);
    const waiting = await h.until(child, (r) => r.status === 'waiting', 'the child asks');
    assert.equal(waiting.requests[0].to, 'user');
    assert.deepEqual((await h.engine.requests('open')).map((r) => r.request.id), [waiting.requests[0].id]);
    await h.engine.answer(waiting.requests[0].id, { option: 'stop', text: '' });
    await h.until(child, h.running(2), 'the child gets the answer');
    await h.finish(child, 2, 'stopped');
    await h.until(child, (r) => r.status === 'done', 'the child finishes');
    const caller = await h.getRun(id);
    assert.equal(caller.history.length, 2);
    const result = h.callOf(caller).result!;
    assert.equal(result.state, 'failed');
    assert.equal(await h.artifact(id, result.messageArtifact!), 'Startup failed');
    assert.deepEqual(result.outputs, {});
  }
});

async function delayedFailure(staleRead: boolean) {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { id } = await h.start(await h.workflow('caller'));
  await h.until(id, h.running(0), 'the caller runs');
  await h.finish(id, 0, 'CALL: {"tool":"hold"}');
  const call = h.callOf(await h.until(id, (r) => !!r.calls?.[0]?.childRunId, 'the child starts'));
  const child = call.childRunId!;
  await h.until(child, h.running(0), 'the child runs');
  const original = 'Startup failed. ' + 'evidence '.repeat(20_000).trim();
  await h.finish(child, 0, original, 1);
  const failed = await quiet(() => h.until(child, (r) => r.status === 'failed', 'the child fails'));
  assert.equal(h.callOf(await h.getRun(id)).status, 'working');
  const resumed = await h.engine.resume(child, { expectedUpdatedAt: failed.updatedAt });
  assert.ok(JSON.stringify(resumed.parent).length < 1024, 'the full message stays out of the run record');
  h.restart();
  const list = h.store.runs.list.bind(h.store.runs);
  h.store.runs.list = async () => (await list()).filter((run) => run.id !== id);
  await h.engine.tick();
  h.store.runs.list = list;
  assert.ok(h.running(1)(await h.getRun(child)));
  const file = path.join(h.env(child, 1).WF_ARTIFACTS_DIR, failed.history[0].messageArtifact!);
  await writeFile(file, 'Replaced by the resumed script.');
  if (staleRead) {
    // A caller read the failed record before Resume but only opens its message after the retry.
    const get = h.store.runs.get.bind(h.store.runs);
    h.store.runs.get = async (key) => {
      if (key !== child) return get(key);
      h.store.runs.get = get;
      return structuredClone(failed);
    };
  }
  const caller = await h.until(id, h.running(1), 'the caller reads the original failure');
  const result = h.callOf(caller).result!;
  assert.equal(result.state, 'failed');
  const text = await h.artifact(id, result.messageArtifact!);
  assert.equal(text.slice(0, 15), 'Startup failed.');
  assert.equal(text, original);
}

test('a delayed caller gets the original failure even when the resumed child replaces its message', () => delayedFailure(false));
test('a caller already reading the failed child gets the same message across Resume', () => delayedFailure(true));

test('an older returned result reads its child artifact and refuses paths outside that directory', async () => {
  const h = await harness();
  const child = await h.start(await h.workflow('child'));
  const result = { state: 'failed' as const, error: 'Startup failed', outputs: {}, at: T0 };
  const read = (childMessage: string) => readChildMessage(h.store, child.id, { result, childMessage });
  const dir = h.store.artifactsDir(child.id);
  await writeFile(path.join(dir, '0-s1.md'), 'Original message');
  const privateFile = path.join(h.store.runDir(child.id), 'private');
  await writeFile(privateFile, 'Not a message');
  await symlink(privateFile, path.join(dir, '1-s2.md'));
  assert.equal(await read('0-s1.md'), 'Original message');
  assert.equal(await read('../private'), '');
  assert.equal(await read('1-s2.md'), '');
});

test('a tool input and output named __proto__ pass like any other: the child gets the value the caller gave, and the caller gets it back', async () => {
  const h = await harness([{ name: 'paint', workflowId: 'tool-paint', fixed: {} }]);
  await h.workflow('tool-paint', 1, { variables: [{ name: '__proto__', type: 'string', default: 'red' }], outputs: [{ name: '__proto__' }] });
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "paint", "input": {"__proto__": "blue"}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const child = await h.getRun(h.callOf(working).childRunId!);
  assert.deepEqual(Object.entries(child.variables), [['__proto__', 'blue']], "the child's variable is the caller's value");

  await h.until(child.id, h.running(0), 'the child runs');
  await h.finish(child.id, 0, 'painted');
  await h.until(caller.id, h.running(1), 'the caller continues');
  const result = JSON.parse(h.env(caller.id, 1).WF_CALL_JSON).result;
  assert.deepEqual([result.state, Object.entries(result.outputs)], ['done', [['__proto__', 'blue']]], 'the output reaches the caller');
});

test('a tool that holds for its caller: the caller answers, the child continues with the answer and ends, the caller gets done', async () => {
  const h = await harness([echoTool, holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  const call = h.callOf(caller);
  assert.equal(call.status, 'ready');
  const e = h.env(caller.id, 1);
  assert.equal(e.WF_CALL_STATE, 'ready');
  assert.deepEqual(JSON.parse(e.WF_CALL_JSON).result.question, { title: 'Stop the app?', options: ['stop'] });
  assert.equal(e.WF_CALL_OUT_URL, 'http://localhost:9999');
  assert.deepEqual(JSON.parse(e.WF_CALLS_JSON).map((c: { id: string }) => c.id), [call.id], 'the open call is listed');
  assert.equal((await h.getRun(childId)).status, 'waiting');
  assert.deepEqual(await h.engine.requests('open'), [], 'a request to the caller never reaches the inbox');

  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "option": "stop"}`);
  const answering = await h.until(caller.id, (r) => r.history[1].status === 'succeeded', 'the answer is taken');
  assert.deepEqual(answering.history[1].answered, { call: call.id });
  assert.equal(h.callOf(answering).status, 'working');

  const child = await h.until(childId, h.running(1), 'the child continues with the answer');
  assert.deepEqual([child.requests[0].status, child.requests[0].answer?.by, child.requests[0].answer?.option], ['answered', 'caller', 'stop']);
  assert.equal(h.env(childId, 1).WF_ANSWER_OPTION, 'stop');
  await h.finish(childId, 1, 'stopped: stop');

  const after = await h.until(caller.id, h.running(2), 'the answering step continues');
  assert.equal(h.callOf(after).status, 'done');
  assert.equal(h.env(caller.id, 2).WF_CALL_STATE, 'done');
  assert.equal(after.history[2].from, 1, 'the step that answered continues');
  await h.finish(caller.id, 2, 'final=done');
  await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  assert.equal((await h.getRun(childId)).status, 'done');
});

test("an answer's option is stored in its canonical spelling on the call and in the child, each with its own time; the child's answer is by the caller", async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  const call = h.callOf(caller);
  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "option": " STOP "}`);
  const child = await h.until(childId, h.running(1), 'the child continues with the answer');
  const taken = h.callOf(await h.getRun(caller.id)).answers[0];
  const answer = child.requests[0].answer!;
  assert.deepEqual([taken.option, answer.option, answer.by], ['stop', 'stop', 'caller']);
  assert.deepEqual(Object.keys(answer).sort(), ['at', 'by', 'option', 'text']);
  assert.ok(taken.at <= answer.at, 'the child takes the answer after its caller did');
});

test('a later step answers an open call; the call stays open across steps and its message names the hold', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h, 2);
  const call = h.callOf(caller);
  assert.equal(await h.artifact(caller.id, '0-hold.result.md'), 'App is up.');
  await h.finish(caller.id, 1, 'Testing now.');
  const second = await h.until(caller.id, h.running(2), 'the next step runs');
  assert.equal(second.history[2].stepId, 's2');
  assert.deepEqual(JSON.parse(h.env(caller.id, 2).WF_CALLS_JSON)[0].question.title, 'Stop the app?');
  await h.finish(caller.id, 2, `Done testing.\nANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "text": "all good, stop it"}`);
  const child = await h.until(childId, h.running(1), 'the child continues');
  assert.deepEqual(child.requests[0].answer?.text, 'all good, stop it');
  await h.finish(childId, 1, 'stopped');
  await h.until(caller.id, h.running(3), 'the answering step continues');
  assert.equal((await h.getRun(caller.id)).history[3].from, 2);
});

test('a parent cancelled while its child holds: the child gets the release answer, is not cancelled for it later, and ends done', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  const cancelled = await h.engine.cancel(caller.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(h.callOf(cancelled).status, 'released');

  const child = await h.until(childId, h.running(1), 'the child continues with the release answer');
  assert.deepEqual([child.requests[0].answer?.by, child.requests[0].answer?.option], ['caller', 'stop']);
  await h.engine.tick();
  assert.equal((await h.getRun(childId)).status, 'running', 'a child that took the release answer keeps running');
  await h.finish(childId, 1, 'stopped: stop');
  await h.until(childId, (r) => r.status === 'done', 'the child ends');
  assert.equal((await h.getRun(caller.id)).status, 'cancelled');
});

test('S5-6: a tool that is held while its caller is still being stopped gets the release answer at once, and only once', async () => {
  for (const how of ['failed', 'cancelled'] as const) {
    const h = await harness([holdTool]);
    await echoAndHold(h);
    const caller = await h.start(await h.workflow('caller', 3, {
      steps: [{ ...script('s1'), kind: 'split', script: '' }, script('A'), script('B'), script('C')],
      edges: ['A', 'B', 'C'].map((to) => ({ id: to, from: 's1', to, rule: { kind: 'always' } })),
    }));
    await h.until(caller.id, h.running(3), 'all branches of the caller run');
    await h.finish(caller.id, 1, 'CALL: {"tool": "hold", "input": {}}');
    const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
    await h.until(childId, h.running(0), 'the child runs');
    await h.finish(childId, 0, 'ASK: {"title": "Server action?", "options": ["stop", "restart"], "to": "caller"}');
    await h.until(caller.id, h.running(4), 'the caller continues with the hold');
    const { stop } = h.workload;
    h.workload.stop = async () => ({ kind: 'unknown', reason: 'ps failed' });
    if (how === 'failed') await h.finish(caller.id, 2, 'B failed', 1);
    else await h.engine.cancel(caller.id);
    const ending = await quiet(() => h.until(caller.id, (r) => r.ending !== undefined, 'the end of the caller is decided'));
    assert.deepEqual([ending.status, h.callOf(ending).status], ['running', 'released']);
    await quiet(() => h.until(childId, h.running(1), 'the child goes on, although its caller has not ended'));
    assert.equal(h.env(childId, 1).WF_ANSWER_OPTION, 'stop');
    h.workload.stop = stop;
    h.advance(120_000);
    await quiet(() => h.until(caller.id, (r) => r.status === how, 'the caller ends'));
    await quiet(() => h.engine.tick());
    const after = await h.getRun(childId);
    assert.deepEqual([after.status, after.history.length, after.requests.length], ['running', 2, 1], 'it is not released or cancelled again');
  }
});

test('a caller cancelled before its tick sees the hold: the child that holds still gets the release answer and ends done', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "hold", "input": {}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, HOLD);
  await h.engine.tick();
  assert.deepEqual([(await h.getRun(childId)).status, h.callOf(await h.getRun(caller.id)).status], ['waiting', 'working'], 'the child holds; the caller has not seen it');

  await h.engine.cancel(caller.id);
  const child = await h.until(childId, h.running(1), 'the child continues with the release answer');
  assert.deepEqual([child.requests[0].answer?.by, child.requests[0].answer?.option], ['caller', 'stop']);
  await h.finish(childId, 1, 'stopped: stop');
  await h.until(childId, (r) => r.status === 'done', 'the child ends');
});

test('a caller cancelled after its child wrote the hold but before the child ticked: the child takes the release answer, not a cancel', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "hold", "input": {}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, HOLD);
  await h.engine.cancel(caller.id);
  const child = await h.until(childId, h.running(1), 'the child continues with the release answer');
  assert.deepEqual([child.requests[0].status, child.requests[0].answer?.by, child.requests[0].answer?.option], ['answered', 'caller', 'stop']);
  assert.notEqual(child.status, 'cancelled');
});

test('a child that asks the person in the tick its caller is cancelled: the question is cancelled, and no one is told about it', async () => {
  const h = await harness([{ name: 'ask', workflowId: 'tool-ask', fixed: {} }]);
  await h.workflow('tool-ask', 2);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "ask", "input": {}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'ASK: {"title": "Need a person?"}');
  await h.engine.cancel(caller.id);
  await h.engine.tick();
  const child = await h.getRun(childId);
  assert.equal(child.status, 'cancelled');
  assert.deepEqual(child.requests.map((r) => [r.title, r.status]), [['Need a person?', 'cancelled']]);
  assert.deepEqual(await h.engine.requests('open'), []);
  assert.deepEqual(h.hookTitles, [], 'no one is told about a question that is already cancelled');
});

test('a caller cancelled while its child works on the answer it gave: the child is not cancelled, and holds again for the release answer', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  await h.finish(caller.id, 1, `ANSWER: {"call": "${h.callOf(caller).id}", "request": "${requestOf(h.callOf(caller))}", "text": "restart it"}`);
  await h.until(childId, h.running(1), 'the child takes the answer');
  await h.engine.cancel(caller.id);
  await h.engine.tick();
  assert.equal((await h.getRun(childId)).status, 'running', 'the child is not cancelled');
  await h.finish(childId, 1, HOLD);
  const again = await h.until(childId, (r) => r.requests[1]?.status === 'answered', 'the child holds again and takes the release answer');
  assert.deepEqual([again.requests[0].answer?.text, again.requests[1].answer?.option], ['restart it', 'stop']);
});

test('a held call whose tool run ends is no longer open: a later step is not offered it, and the call keeps the end', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h, 2);
  await h.engine.cancel(childId);
  await h.engine.tick();
  const ended = await h.getRun(caller.id);
  assert.deepEqual([h.callOf(ended).status, (h.callOf(ended).result as { error?: string }).error], ['failed', "the tool's run was cancelled"]);
  await h.finish(caller.id, 1, 'Testing now.');
  await h.until(caller.id, h.running(2), 'the next step runs');
  assert.deepEqual(JSON.parse(h.env(caller.id, 2).WF_CALLS_JSON), [], 'no open call is offered');
  await h.finish(caller.id, 2, `ANSWER: {"call": "${h.callOf(ended).id}", "request": "${requestOf(h.callOf(caller))}", "option": "stop"}`);
  const refused = await h.until(caller.id, h.running(3), 'the step continues');
  assert.match(refused.history[2].answered?.error ?? '', /is failed \(the tool's run was cancelled\)/);
});

test("a caller that waits for the person still sees its held call end: a cancelled child's call becomes failed", async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  await h.finish(caller.id, 1, 'ASK: Did the app start?');
  const waiting = await h.until(caller.id, (r) => r.status === 'waiting', 'the caller waits for the person');
  assert.equal(h.callOf(waiting).status, 'ready');
  await h.engine.cancel(childId);
  await h.engine.tick();
  const after = await h.getRun(caller.id);
  assert.deepEqual([h.callOf(after).status, (h.callOf(after).result as { error?: string }).error], ['failed', "the tool's run was cancelled"]);
  assert.deepEqual([after.status, after.requests[0].status], ['waiting', 'open']);
});

async function heldThenCancelledWhilePaused(h: Awaited<ReturnType<typeof harness>>, caller: Workflow, call: (dir: string) => Promise<void>) {
  const { id } = await h.start(caller);
  await h.until(id, h.running(0), 'the caller runs');
  await call(h.store.stepDir(id, 0));
  const working = await h.until(id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.engine.pause(id);
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, HOLD);
  await h.until(id, (r) => r.calls?.[0]?.status === 'ready' && r.pending.length === 1, 'the caller queues the question');
  await h.engine.cancel(childId);
  await h.engine.tick();
  await h.engine.resume(id);
  return h.until(id, h.running(1), 'the caller continues');
}

test("a paused caller whose child holds and is then cancelled: after Resume the step continues with the cancellation, not the question", async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const resumed = await heldThenCancelledWhilePaused(h, await h.workflow('caller'), async (dir) => {
    await writeFile(path.join(dir, 'log.txt'), 'CALL: {"tool": "hold", "input": {}}');
    h.workload.finishStep(dir, 0);
  });
  const env = h.env(resumed.id, 1);
  assert.equal(env.WF_CALL_STATE, 'failed');
  assert.equal(JSON.parse(env.WF_CALL_JSON).result.error, "the tool's run was cancelled");
  assert.deepEqual(JSON.parse(env.WF_CALLS_JSON), []);
  assert.equal((resumed.history[1].continues as { result: CallResult }).result.state, 'failed');
});

test("a paused agent caller whose child holds and is then cancelled: after Resume its prompt gives the cancellation and offers no open call", async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const resumed = await heldThenCancelledWhilePaused(h, await h.workflow('caller', 1, { steps: [agent('s1')] }), async (dir) => {
    await writeFile(path.join(dir, 'last.md'), 'CALL: {"tool": "hold"}');
    h.workload.finishStep(dir, 0);
  });
  const prompt = await readFile(path.join(h.store.stepDir(resumed.id, 1), 'prompt.md'), 'utf8');
  const from = prompt.indexOf('# Call result');
  assert.ok(from >= 0, 'the prompt has a Call result section');
  const next = prompt.indexOf('\n# ', from + 1);
  const section = prompt.slice(from, next < 0 ? undefined : next).split('\n');
  assert.ok(section.includes('State: failed'), section.join('\n'));
  assert.ok(section.includes("Reason: the tool's run was cancelled"), section.join('\n'));
  assert.ok(!section.some((l) => l.includes('The call stays open')), section.join('\n'));
  assert.ok(!prompt.split('\n').includes('# Open calls'), 'no open call is offered');
});

async function questionWaitsForRetry(
  h: Awaited<ReturnType<typeof harness>>,
  child: { holds?: (childId: string) => Promise<void>; whileAsked?: (callerId: string, childId: string) => Promise<void> } = {},
) {
  const {
    holds = async (childId: string) => {
      await h.until(childId, h.running(0), 'the child runs');
      await h.finish(childId, 0, HOLD);
    },
  } = child;
  const { id } = await h.start(
    await h.workflow('caller', 3, {
      steps: [{ ...script('s1'), kind: 'split', script: '' }, agent('A'), script('B')],
      edges: ['A', 'B'].map((to) => ({ id: `to${to}`, from: 's1', to, rule: { kind: 'always' } })),
    }),
  );
  await h.until(id, h.running(2), 'A and B run');
  assert.deepEqual((await h.getRun(id)).history.map((r) => r.stepId), ['s1', 'A', 'B']);
  await writeFile(path.join(h.store.stepDir(id, 1), 'last.md'), 'CALL: {"tool": "hold"}');
  h.workload.finishStep(h.store.stepDir(id, 1), 0);
  const childId = h.callOf(await h.until(id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await holds(childId);
  const call = h.callOf(await h.until(id, h.running(3), 'A continues with the question'));
  await child.whileAsked?.(id, childId);
  const claude = h.harnesses.get('claude');
  claude.failure = { kind: 'capacity', message: 'at capacity' };
  h.workload.finishStep(h.store.stepDir(id, 3), 1);
  const waiting = await h.until(id, (r) => r.pending.some((p) => p.retry !== undefined), 'A waits for its retry');
  claude.failure = undefined;
  assert.equal(waiting.pending.find((p) => p.retry)?.call?.result.state, 'ready');
  return { id, childId, call };
}

test('a question queued for a capacity retry whose child is then cancelled unanswered: the retry continues with the cancellation', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { id, childId } = await questionWaitsForRetry(h);
  await h.engine.cancel(childId);
  await h.engine.tick();
  h.advance(30_000);
  const retried = await h.until(id, h.running(4), 'A retries');
  assert.equal(retried.history[4].stepId, 'A');
  const env = h.env(id, 4);
  assert.equal(env.WF_CALL_STATE, 'failed');
  assert.equal(JSON.parse(env.WF_CALL_JSON).result.error, "the tool's run was cancelled");
  assert.deepEqual(JSON.parse(env.WF_CALLS_JSON), []);
  const prompt = (await readFile(path.join(h.store.stepDir(id, 4), 'prompt.md'), 'utf8')).split('\n');
  assert.ok(prompt.includes('State: failed'));
  assert.ok(!prompt.some((l) => l.includes('The call stays open')));
});

test("a question queued for a capacity retry that another step answers: that step gets the end, and the retry keeps the question", async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { id, childId, call } = await questionWaitsForRetry(h);
  const request = requestOf(call);
  await h.finish(id, 2, 'ANSWER: ' + JSON.stringify({ call: call.id, request, option: 'stop' }));
  await h.until(childId, h.running(1), 'the child continues with the answer');
  await h.finish(childId, 1, 'Shut down.\nVARS: {"url": "gone"}');
  const answered = await h.until(id, h.running(4), 'B continues with the end');
  assert.equal(answered.history[4].stepId, 'B');
  assert.deepEqual([h.env(id, 4).WF_CALL_STATE, JSON.parse(h.env(id, 4).WF_CALL_JSON).result.messageArtifact], ['done', '2-hold.result.md']);
  h.advance(30_000);
  const retried = await h.until(id, h.running(5), 'A retries');
  assert.equal(retried.history[5].stepId, 'A');
  const result = JSON.parse(h.env(id, 5).WF_CALL_JSON).result;
  assert.deepEqual([h.env(id, 5).WF_CALL_STATE, result.requestId, result.messageArtifact], ['ready', request, '1-hold.result.md']);
});

const DISK_FULL = 'Deploy failed: the disk is full.';

async function holdAndFailTool(h: Awaited<ReturnType<typeof harness>>) {
  await h.workflow('tool-hold', 3, {
    outputs: [{ name: 'url' }],
    release: 'stop',
    steps: [{ ...script('s1'), kind: 'split', script: '' }, script('X'), script('Y')],
    edges: ['X', 'Y'].map((to) => ({ id: `to${to}`, from: 's1', to, rule: { kind: 'always' } })),
  });
}

async function xHolds(h: Awaited<ReturnType<typeof harness>>, childId: string) {
  const child = await h.until(childId, (r) => r.history.filter((rec) => rec.status === 'running').length === 2, 'X and Y run');
  assert.deepEqual(child.history.map((r) => r.stepId), ['s1', 'X', 'Y']);
  await h.finish(childId, 1, HOLD);
}

async function yFails(h: Awaited<ReturnType<typeof harness>>, callerId: string, childId: string) {
  await h.finish(childId, 2, DISK_FULL, 1);
  await h.until(childId, (r) => r.status === 'failed', 'the child fails');
  await h.until(callerId, (r) => r.calls?.[0]?.status === 'failed', "the call takes the child's end");
}

async function endWithDiskFull(h: Awaited<ReturnType<typeof harness>>, runId: string, index: number): Promise<string> {
  const result = JSON.parse(h.env(runId, index).WF_CALL_JSON).result as CallResult;
  assert.equal(result.state, 'failed');
  assert.ok(result.messageArtifact, `the end names the tool's final message: ${JSON.stringify(result)}`);
  assert.equal(await h.artifact(runId, result.messageArtifact), DISK_FULL);
  return result.messageArtifact;
}

test("a paused agent caller whose child holds and then fails in another branch: after Resume its prompt gives the failed step's message", async () => {
  const h = await harness([holdTool]);
  await holdAndFailTool(h);
  const { id } = await h.start(await h.workflow('caller', 1, { steps: [agent('s1')] }));
  await h.until(id, h.running(0), 'the caller runs');
  await writeFile(path.join(h.store.stepDir(id, 0), 'last.md'), 'CALL: {"tool": "hold"}');
  h.workload.finishStep(h.store.stepDir(id, 0), 0);
  const childId = h.callOf(await h.until(id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.engine.pause(id);
  await xHolds(h, childId);
  await h.until(id, (r) => r.calls?.[0]?.status === 'ready' && r.pending.length === 1, 'the caller queues the question');
  await yFails(h, id, childId);
  await h.engine.resume(id);
  await h.until(id, h.running(1), 'the caller continues');
  const message = await endWithDiskFull(h, id, 1);
  const prompt = (await readFile(path.join(h.store.stepDir(id, 1), 'prompt.md'), 'utf8')).split('\n');
  assert.ok(prompt.some((l) => l.startsWith(`Message: artifact ${message} at `)), prompt.join('\n'));
});

test("a question queued for a capacity retry whose child then fails in another branch: the retry gets the failed step's message", async () => {
  const h = await harness([holdTool]);
  await holdAndFailTool(h);
  const { id, childId } = await questionWaitsForRetry(h, { holds: (childId) => xHolds(h, childId) });
  await yFails(h, id, childId);
  h.advance(30_000);
  const retried = await h.until(id, h.running(4), 'A retries');
  assert.equal(retried.history[4].stepId, 'A');
  await endWithDiskFull(h, id, 4);
});

test("a child that fails in another branch while the asked step runs: that step's capacity retry gets the failed step's message", async () => {
  const h = await harness([holdTool]);
  await holdAndFailTool(h);
  const { id } = await questionWaitsForRetry(h, {
    holds: (childId) => xHolds(h, childId),
    whileAsked: async (callerId, childId) => {
      await yFails(h, callerId, childId);
      assert.equal((await h.getRun(callerId)).history[3].status, 'running', 'A still runs when the call takes the end');
    },
  });
  h.advance(30_000);
  const retried = await h.until(id, h.running(4), 'A retries');
  assert.equal(retried.history[4].stepId, 'A');
  await endWithDiskFull(h, id, 4);
});

test("a question that went to the step that answered the call: when the child then fails, its message is filed under that step", async () => {
  const h = await harness([holdTool]);
  await holdAndFailTool(h);
  const { id } = await h.start(await h.workflow('caller'));
  await h.until(id, h.running(0), 'the caller runs');
  await h.finish(id, 0, 'CALL: {"tool": "hold"}');
  const childId = h.callOf(await h.until(id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await xHolds(h, childId);
  const call = h.callOf(await h.until(id, h.running(1), 'the caller continues with the question'));
  await h.finish(id, 1, 'ANSWER: ' + JSON.stringify({ call: call.id, request: requestOf(call), option: 'stop' }));
  await h.until(id, (r) => r.calls?.[0]?.status === 'working', 'the caller answers');
  await h.engine.pause(id);
  await h.until(childId, h.running(3), 'X continues with the answer');
  await h.finish(childId, 3, HOLD);
  await h.until(id, (r) => r.calls?.[0]?.status === 'ready' && r.pending.length === 1, 'the next question waits for the answering step');
  await yFails(h, id, childId);
  await h.engine.resume(id);
  const continued = await h.until(id, h.running(2), 'the answering step continues');
  assert.equal(continued.history[2].from, 1);
  const message = await endWithDiskFull(h, id, 2);
  assert.deepEqual(continued.current.artifacts.find((a) => a.name === message)?.producedBy, { stepIndex: 1, stepName: 's1' });
});

test('a grouped ASK to the caller reaches it with every question and its options', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "hold"}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  const questions = [{ title: 'Platform?', options: ['iOS', 'Android'] }, { title: 'Build?', options: ['Debug', 'Release'] }];
  await h.finish(childId, 0, `ASK: ${JSON.stringify({ title: 'Choose settings', questions, to: 'caller' })}`);
  await h.until(caller.id, h.running(1), 'the caller continues with the hold');
  const question = { title: 'Choose settings', options: [], questions };
  assert.deepEqual(JSON.parse(h.env(caller.id, 1).WF_CALL_JSON).result.question, question);
  assert.deepEqual(JSON.parse(h.env(caller.id, 1).WF_CALLS_JSON)[0].question, question);
});

test("a failed tool run returns the message of the step that failed, not of a branch that ended before it", async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  await h.workflow('tool-echo', 3, {
    steps: [{ ...script('s1'), kind: 'split', script: '' }, script('deploy'), script('check')],
    edges: [
      { id: 'e1', from: 's1', to: 'deploy', rule: { kind: 'always' } },
      { id: 'e2', from: 's1', to: 'check', rule: { kind: 'always' } },
    ],
  });
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo"}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  const branches = await h.until(childId, (r) => r.history.filter((rec) => rec.status === 'running').length === 2, 'both branches run');
  assert.deepEqual(branches.history.map((r) => r.stepId), ['s1', 'deploy', 'check']);
  await h.finish(childId, 2, 'Configuration valid');
  await h.engine.tick();
  await h.finish(childId, 1, 'Deployment failed', 1);
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  const result = h.callOf(continued).result!;
  assert.equal(result.state, 'failed');
  assert.equal(await h.artifact(caller.id, result.messageArtifact!), 'Deployment failed');
});

test('a tool run that failed before the upgrade, stored without failedStep, still returns the message of its failed step', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo"}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'Formatter could not read the document.', 1);
  const { failedStep, ...stored } = await h.until(childId, (r) => r.status === 'failed', 'the child fails');
  assert.equal(failedStep, 0);
  assert.equal(h.callOf(await h.getRun(caller.id)).status, 'working', 'the caller has not read the end yet');
  await h.store.runs.put(stored);

  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  const result = h.callOf(continued).result!;
  assert.equal(result.state, 'failed');
  assert.equal(await h.artifact(caller.id, result.messageArtifact!), 'Formatter could not read the document.');
});

test("the result file leaves out the child's fenced reporting lines, and the outputs still apply", async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  const message = 'echoed hi\n```\nVARS: {"reply": "hi back"}\n```';
  await h.finish(childId, 0, message);
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  const result = h.callOf(continued).result!;
  assert.deepEqual(result.outputs, { reply: 'hi back' });
  assert.equal(await h.artifact(caller.id, result.messageArtifact!), 'echoed hi');
  assert.equal(await h.artifact(childId, (await h.getRun(childId)).history[0].messageArtifact!), message, "the child's own artifact is untouched");
});

test("a result file never overwrites a caller's artifact of the same name: it takes the next free suffix", async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await writeFile(path.join(h.store.artifactsDir(caller.id), '0-echo.result.md'), 'my notes');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'echoed hi');
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  assert.equal(h.callOf(continued).result?.messageArtifact, '0-echo.result-2.md');
  assert.equal(await h.artifact(caller.id, '0-echo.result.md'), 'my notes');
  assert.equal(await h.artifact(caller.id, '0-echo.result-2.md'), 'echoed hi');
  const registered = continued.current.artifacts.map((a) => a.name);
  assert.ok(registered.includes('0-echo.result.md') && registered.includes('0-echo.result-2.md'), registered.join(', '));
});

test('a crash after the result file is written and before the caller is saved: the restart takes that file, and there is one', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'echoed hi\nVARS: {"reply": "hi back"}');
  await h.until(childId, (r) => r.status === 'done', 'the child ends');
  const put = h.store.runs.put.bind(h.store.runs);
  h.store.runs.put = async (run) => {
    if (run.id === caller.id) throw new Error('disk full');
    return put(run);
  };
  await quiet(() => h.engine.tick());
  assert.deepEqual(await readdir(h.store.artifactsDir(caller.id)), ['0-echo.result.md', '0-s1.md'], 'the crash left the result file');
  assert.equal(h.callOf(await h.getRun(caller.id)).status, 'working', 'the caller was not saved with the result');

  h.restart();
  h.store.runs.put = put;
  const continued = await h.until(caller.id, h.running(1), 'the caller continues after the restart');
  assert.equal(h.callOf(continued).result?.messageArtifact, '0-echo.result.md');
  await h.finish(caller.id, 1, 'used the result');
  const done = await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  assert.deepEqual((await readdir(h.store.artifactsDir(caller.id))).filter((n) => n.includes('.result')), ['0-echo.result.md']);
  assert.deepEqual(
    done.current.artifacts.filter((a) => a.name.includes('.result')).map((a) => [a.name, a.producedBy.stepIndex]),
    [['0-echo.result.md', 0]],
    'the result belongs to the calling step',
  );
});

test("a caller's own artifact is never taken as the result file, even when it holds the same text", async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await writeFile(path.join(h.store.artifactsDir(caller.id), '0-echo.result.md'), 'echoed hi');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'echoed hi');
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  assert.equal(h.callOf(continued).result?.messageArtifact, '0-echo.result-2.md');
  assert.deepEqual(continued.current.artifacts.filter((a) => a.name.includes('.result')).map((a) => [a.name, a.producedBy.stepIndex]), [
    ['0-echo.result.md', 0],
    ['0-echo.result-2.md', 0],
  ]);
});

test("a tool run the broker refused after a step that succeeded returns failed with no message: no step's end failed it", async () => {
  const h = await harness([echoTool]);
  await h.workflow('tool-echo', 2, { steps: [script('setup'), agent('work')], edges: [{ id: 'e0', from: 'setup', to: 'work', rule: { kind: 'always' } }], initialStepId: 'setup' });
  h.broker.requestRunner = async (request) => {
    h.broker.requests.push(structuredClone(request));
    throw new BrokerRequestError('Invalid runner request: account claude-work is disabled', ['account claude-work is disabled']);
  };
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo"}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the setup step runs');
  await h.finish(childId, 0, 'Setup complete.');
  const continued = await quiet(() => h.until(caller.id, h.running(1), 'the caller continues'));
  const result = h.callOf(continued).result as Extract<CallResult, { state: 'failed' }>;
  assert.equal(result.state, 'failed');
  assert.match(result.error, /^broker refused step "work": Invalid runner request: account claude-work is disabled/);
  assert.equal(result.messageArtifact, undefined, 'the setup message is not the failure');
  assert.equal((await h.getRun(childId)).failedStep, null);
  assert.ok(!(await readdir(h.store.artifactsDir(caller.id))).some((n) => n.includes('.result')), 'no result file is written');
});

test('a tool name of any length gives a result file the system can write', async () => {
  const name = 'a'.repeat(300);
  const h = await harness([{ ...echoTool, name }]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, `CALL: {"tool": "${name}"}`);
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'echoed');
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  assert.equal(h.callOf(continued).status, 'done');
  assert.equal(h.callOf(continued).result?.messageArtifact, `0-${'a'.repeat(60)}.result.md`);
});

test('a caller that ends done with a call still open releases it; a tool with no release answer is cancelled instead', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  await h.finish(caller.id, 1, 'Leaving it.');
  const ended = await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  assert.equal(h.callOf(ended).status, 'released');
  await h.until(childId, h.running(1), 'the child takes the release answer');

  const h2 = await harness([holdTool]);
  await echoAndHold(h2, {});
  const second = await holdOpen(h2);
  await h2.engine.cancel(second.caller.id);
  const child = await h2.until(second.childId, (r) => r.status === 'cancelled', 'the child is cancelled');
  assert.match(child.error ?? '', /has no release answer/);
});

test('a caller that ends while its call works cancels the child', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  const cancelled = await h.engine.cancel(caller.id);
  assert.equal(h.callOf(cancelled).status, 'released');
  const child = await h.until(childId, (r) => r.status === 'cancelled', 'the child is cancelled');
  assert.equal(child.history[0].status, 'failed');
  assert.deepEqual([h.workload.stops.length, h.workload.live(childId)], [1, []], 'its step is stopped');
});

test('an unknown tool, an input the workflow does not take and a fixed input are refused; the caller continues with failed', async () => {
  const fixed: Tool = { name: 'echo-fixed', workflowId: 'tool-echo', fixed: { word: 'x' } };
  const h = await harness([echoTool, fixed]);
  await echoAndHold(h);
  for (const [line, reason] of [
    ['CALL: {"tool": "nope"}', /^no tool is called "nope" in this run's context/],
    ['CALL: {"tool": "echo", "input": {"bogus": "1"}}', /^tool "echo" could not start: run variables are invalid: .*bogus/],
    ['CALL: {"tool": "echo-fixed", "input": {"word": "y"}}', /^tool "echo-fixed" fixes "word"/],
    ['CALL: {"tool": ', /not a one-line JSON object/],
  ] as const) {
    const caller = await h.start(await h.workflow(`caller-${line.length}`));
    await h.until(caller.id, h.running(0), 'the caller runs');
    await h.finish(caller.id, 0, line);
    const continued = await h.until(caller.id, h.running(1), `the caller continues after ${line}`);
    const call = h.callOf(continued);
    assert.equal(call.status, 'failed', line);
    assert.equal(call.childRunId, undefined, line);
    assert.match((call.result as { error: string }).error, reason, line);
    assert.equal(h.env(caller.id, 1).WF_CALL_STATE, 'failed');
    assert.deepEqual(await h.childrenOf(caller.id), [], `no child for ${line}`);
    await h.finish(caller.id, 1, 'handled');
    await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  }
});

test('a late answer names a question the tool no longer asks: the step continues with failed and the new question stays open', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h, 2);
  const call = h.callOf(caller);
  const first = requestOf(call);
  assert.equal(JSON.parse(h.env(caller.id, 1).WF_CALLS_JSON)[0].requestId, first, 'the open call names the request it asks');
  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${first}", "text": "restart it"}`);
  await h.until(childId, h.running(1), 'the child takes the first answer');
  await h.finish(childId, 1, HOLD);
  const again = await h.until(caller.id, h.running(2), 'the answering step continues with the second question');
  const second = requestOf(h.callOf(again));
  assert.notEqual(second, first);
  assert.equal(second, (await h.getRun(childId)).requests[1].id);
  assert.equal(JSON.parse(h.env(caller.id, 2).WF_CALLS_JSON)[0].requestId, second);

  await h.finish(caller.id, 2, `ANSWER: {"call": "${call.id}", "request": "${first}", "option": "stop"}`);
  const refused = await h.until(caller.id, h.running(3), 'the late answer is refused and the step continues');
  assert.match(refused.history[2].answered?.error ?? '', new RegExp(`now asks request ${second} .*names request ${first}, which it no longer asks`));
  assert.equal(h.env(caller.id, 3).WF_CALL_STATE, 'failed');
  assert.deepEqual([h.callOf(refused).status, requestOf(h.callOf(refused))], ['ready', second], 'the call still asks the second question');
  await h.engine.tick();
  const child = await h.getRun(childId);
  assert.deepEqual([child.requests[1].status, child.requests[1].answer], ['open', undefined], 'the second question has no answer');
});

test('an ANSWER whose option is not a string is refused by the production parser', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller } = await holdOpen(h);
  const call = h.callOf(caller);
  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "option": 3, "text": "x"}`);
  const continued = await h.until(caller.id, h.running(2), 'the step continues');
  assert.match(continued.history[1].answered?.error ?? '', /"option" must be a string/);
  assert.deepEqual([h.callOf(continued).status, h.env(caller.id, 2).WF_CALL_STATE], ['ready', 'failed']);
});

test('a refused answer leaves the call open and the step continues with failed', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller } = await holdOpen(h);
  const call = h.callOf(caller);
  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "option": "restart"}`);
  const continued = await h.until(caller.id, h.running(2), 'the step continues');
  assert.match(continued.history[1].answered?.error ?? '', /must choose one of: stop/);
  assert.equal(h.callOf(continued).status, 'ready');
  assert.equal(h.env(caller.id, 2).WF_CALL_STATE, 'failed');
});

test('a fourth level is refused: L1 -> L2 -> L3 run, L3 cannot call L4, and every run ends done', async () => {
  const h = await harness(['L2', 'L3', 'L4'].map((name) => ({ name, workflowId: name, fixed: {} })));
  for (const id of ['L1', 'L2', 'L3', 'L4']) await h.workflow(id);
  const l1 = await h.start((await h.store.workflows.get('L1'))!);
  let current = l1.id;
  const chain: string[] = [];
  for (const next of ['L2', 'L3', 'L4']) {
    await h.until(current, h.running(0), `${next}'s caller runs`);
    const offered = JSON.parse(h.env(current, 0).WF_TOOLS_JSON).map((t: { name: string }) => t.name);
    chain.push(offered.join(','));
    await h.finish(current, 0, `CALL: {"tool": "${next}"}`);
    if (next === 'L4') break;
    const run = await h.until(current, (r) => r.calls?.[0]?.childRunId !== undefined, `${next} starts`);
    current = h.callOf(run).childRunId!;
  }
  assert.deepEqual(chain, ['L2,L3,L4', 'L3,L4', ''], 'a level-3 run is offered no tools, and never one above it');
  const l3 = await h.until(current, h.running(1), 'L3 continues');
  assert.match((h.callOf(l3).result as { error: string }).error, /calls nest at most 3 levels, and this run is level 3/);
  assert.equal((await h.runs()).filter((r) => r.workflowId === 'L4').length, 0);
  await h.finish(current, 1, 'L3 done');
  const l2 = l3.parent!.runId;
  await h.until(l2, h.running(1), 'L2 continues');
  await h.finish(l2, 1, 'L2 done');
  await h.until(l1.id, h.running(1), 'L1 continues');
  await h.finish(l1.id, 1, 'L1 done');
  await h.until(l1.id, (r) => r.status === 'done', 'L1 ends');
  assert.deepEqual((await h.runs()).map((r) => r.status), ['done', 'done', 'done']);
});

test('agent prompts: every level lists its tools, only a child run has "Your caller", and level 3 has no tools', async () => {
  const h = await harness(['L2', 'L3'].map((name) => ({ name, workflowId: name, fixed: {} })));
  const agent: Step = { id: 's1', name: 'work', kind: 'agent', model: 'opus', dispatch: 'do the work', script: '', position: { x: 0, y: 0 } };
  for (const id of ['L1', 'L2', 'L3']) await h.workflow(id, 1, { steps: [agent], description: `level ${id}` });
  const prompt = (runId: string) => readFile(path.join(h.store.stepDir(runId, 0), 'prompt.md'), 'utf8');
  const heads = (text: string) => text.split('\n').filter((l) => l.startsWith('# ') || l.startsWith('## L'));
  let current = (await h.start((await h.store.workflows.get('L1'))!)).id;
  const seen: string[][] = [];
  for (const next of ['L2', 'L3', '']) {
    await h.until(current, h.running(0), `the step of ${next || 'L3'}'s caller runs`);
    seen.push(heads(await prompt(current)).filter((l) => ['# Tools', '# Your caller'].includes(l) || l.startsWith('## L')));
    if (next === '') break;
    await writeFile(path.join(h.store.stepDir(current, 0), 'last.md'), `CALL: {"tool": "${next}"}`);
    h.workload.finishStep(h.store.stepDir(current, 0), 0);
    const run = await h.until(current, (r) => r.calls?.[0]?.childRunId !== undefined, `${next} starts`);
    current = h.callOf(run).childRunId!;
  }
  assert.deepEqual(seen, [
    ['# Tools', '## L2', '## L3'],
    ['# Tools', '## L3', '# Your caller'],
    ['# Your caller'],
  ]);
  const top = (await h.runs()).find((r) => r.workflowId === 'L1')!;
  assert.ok((await prompt(top.id)).includes(`A tool's run starts in ${top.context.cwd}, the project's directory`), "the Tools section names the context's directory");
});

test('an API restart while a call is open: the same end states, and no second child', async () => {
  const h = await harness([holdTool]);
  await echoAndHold(h);
  const { caller, childId } = await holdOpen(h);
  const call = h.callOf(caller);
  h.restart();
  await h.finish(caller.id, 1, `ANSWER: {"call": "${call.id}", "request": "${requestOf(call)}", "option": "stop"}`);
  await h.until(caller.id, (r) => r.calls?.[0]?.status === 'working', 'the answer is taken');
  h.restart();
  await h.until(childId, h.running(1), 'the child continues after the restart');
  h.restart();
  await h.finish(childId, 1, 'stopped');
  await h.until(caller.id, h.running(2), 'the caller continues');
  await h.finish(caller.id, 2, 'final=done');
  await h.until(caller.id, (r) => r.status === 'done', 'the caller ends');
  assert.deepEqual((await h.childrenOf(caller.id)).map((r) => [r.id, r.status]), [[childId, 'done']]);
});

test("a child starts from its caller's snapshot of the context: a context edit after the caller started does not move it or make it a work run", async () => {
  const h = await harness([echoTool]);
  await h.workflow('tool-echo', 1, { steps: [agent('s1')] });
  const snapshotDir = (await h.store.contexts.get('ctx'))!.cwd;
  await h.store.contexts.put({ ...(await h.store.contexts.get('ctx'))!, personal: true });
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  const elsewhere = path.join(path.dirname(snapshotDir), 'elsewhere');
  await mkdir(elsewhere);
  const { personal: _personal, ...edited } = (await h.store.contexts.get('ctx'))!;
  await h.store.contexts.put({ ...edited, cwd: elsewhere });
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo"}');
  const childId = h.callOf(await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts')).childRunId!;
  const child = await h.until(childId, h.running(0), 'the child runs');
  assert.equal(child.current.vars.cwd, snapshotDir);
  assert.equal(child.context.cwd, snapshotDir);
  assert.equal(child.context.personal, true);
  const asked = h.broker.requests.filter((r) => r.key === `${childId}/0`);
  assert.ok(asked.length > 0, "the child's agent step asked the broker");
  assert.ok(asked.every((r) => r.personal === true), JSON.stringify(asked));
  assert.equal(child.history[0].runner?.account, 'claude-personal');
});

test('a crash after the child is written and before its caller is saved: the restart finds that child, and there is only one', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  const put = h.store.runs.put.bind(h.store.runs);
  let childWritten = false;
  h.store.runs.put = async (run) => {
    if (childWritten && run.id === caller.id) throw new Error('disk full');
    if (run.parent?.runId === caller.id) childWritten = true;
    return put(run);
  };
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  await quiet(() => h.engine.tick());
  assert.ok(childWritten, 'the child was written');
  assert.equal(h.callOf(await h.getRun(caller.id)).childRunId, undefined, 'the caller was not saved with its child');

  h.restart();
  h.store.runs.put = put;
  const started = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the caller records its child');
  const call = h.callOf(started);
  const children = await h.childrenOf(caller.id);
  assert.deepEqual(children.map((c) => c.id), [call.id]);
  assert.equal(call.childRunId, call.id);
  assert.equal(started.calls?.length, 1, 'the step called once');
  await h.until(call.id, h.running(0), 'the child runs');
  await h.finish(call.id, 0, 'echoed hi\nVARS: {"reply": "hi back"}');
  const continued = await h.until(caller.id, h.running(1), 'the caller continues');
  assert.equal(h.callOf(continued).status, 'done');
});

test('a crash after the child is written: a question a sibling step raised in the same tick is announced once', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const fan = await h.workflow('fan', 3, {
    steps: [{ ...script('s1'), kind: 'split', script: '' }, script('s2'), script('s3')],
    edges: [
      { id: 'a', from: 's1', to: 's2', rule: { kind: 'always' } },
      { id: 'b', from: 's1', to: 's3', rule: { kind: 'always' } },
    ],
  });
  const caller = await h.start(fan);
  await h.until(caller.id, (r) => r.history.filter((rec) => rec.status === 'running').length === 2, 'both branches run');
  await h.finish(caller.id, 1, 'ASK: {"title": "Approve the deploy?", "options": ["yes"]}');
  await h.finish(caller.id, 2, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const put = h.store.runs.put.bind(h.store.runs);
  let childWritten = false;
  h.store.runs.put = async (run) => {
    if (childWritten && run.id === caller.id) throw new Error('disk full');
    if (run.parent?.runId === caller.id) childWritten = true;
    return put(run);
  };
  await quiet(() => h.engine.tick());
  assert.ok(childWritten, 'the child was written');

  h.restart();
  h.store.runs.put = put;
  await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the caller records its child');
  assert.deepEqual((await h.engine.requests('open')).map((r) => r.request.title), ['Approve the deploy?']);
  assert.deepEqual(h.hookTitles, ['Approve the deploy?'], 'the person is told about the question once');
  assert.equal((await h.childrenOf(caller.id)).length, 1);
});

test('a tool whose workflow cannot be read or is gone is left out and logged; a call to it fails with its own reason, not the caller', async () => {
  const broken: Tool = { name: 'broken', workflowId: 'tool-broken', fixed: {} };
  const gone: Tool = { name: 'gone', workflowId: 'tool-gone', fixed: {} };
  const h = await harness([echoTool, broken, gone]);
  await echoAndHold(h);
  const get = h.store.workflows.get.bind(h.store.workflows);
  h.store.workflows.get = async (id) => {
    if (id === 'tool-broken') throw new SyntaxError('Unexpected token } in JSON at position 12');
    return get(id);
  };
  const caller = await h.start(await h.workflow('caller'));
  const { logged } = await capture(() => h.until(caller.id, h.running(0), 'the caller runs'));
  assert.deepEqual(JSON.parse(h.env(caller.id, 0).WF_TOOLS_JSON).map((t: { name: string }) => t.name), ['echo']);
  assert.ok(logged.some((l) => l.includes('tool "broken" is left out of the tool list: could not read workflow tool-broken: Unexpected token')), logged.join('\n'));
  assert.ok(logged.some((l) => l.includes('tool "gone" is left out of the tool list: its workflow tool-gone is gone')), logged.join('\n'));

  await h.finish(caller.id, 0, 'CALL: {"tool": "broken"}');
  let run = await quiet(() => h.until(caller.id, h.running(1), 'the caller continues after the broken tool'));
  assert.match((h.callOf(run, 0).result as { error: string }).error, /^tool "broken" could not start: could not read workflow tool-broken: Unexpected token/);
  await h.finish(caller.id, 1, 'CALL: {"tool": "gone"}');
  run = await quiet(() => h.until(caller.id, h.running(2), 'the caller continues after the gone tool'));
  assert.match((h.callOf(run, 1).result as { error: string }).error, /^tool "gone" could not start: workflow tool-gone not found/);
  assert.equal(run.status, 'running', 'the caller does not fail');
  assert.deepEqual(await h.childrenOf(caller.id), []);
});

test('a tool whose workflow changed after the step was shown it is refused before its new default applies; the step then sees the new listing', async () => {
  const target: VariableDef = { name: 'target', type: 'string', default: 'staging' };
  const h = await harness([echoTool]);
  const v1 = await h.workflow('tool-echo', 1, { variables: [target] });
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  assert.equal(JSON.parse(h.env(caller.id, 0).WF_TOOLS_JSON)[0].inputs[0].default, 'staging');
  assert.deepEqual((await h.getRun(caller.id)).history[0].tools, [{ name: 'echo', workflowId: 'tool-echo', version: 1 }]);
  await h.store.workflows.put({ ...v1, version: 2, variables: [{ ...target, default: 'production' }] });

  await h.finish(caller.id, 0, 'CALL: {"tool": "echo"}');
  const continued = await h.until(caller.id, h.running(1), 'the step continues');
  const call = h.callOf(continued);
  assert.equal(call.status, 'failed');
  assert.match((call.result as { error: string }).error, /^tool "echo" could not start: its workflow changed after the step was shown it \(version 1, now 2\)/);
  assert.deepEqual(await h.childrenOf(caller.id), [], 'no child ran with the default the step never saw');
  assert.equal(JSON.parse(h.env(caller.id, 1).WF_TOOLS_JSON)[0].inputs[0].default, 'production');
  assert.deepEqual(continued.history[1].tools, [{ name: 'echo', workflowId: 'tool-echo', version: 2 }]);

  await h.finish(caller.id, 1, 'CALL: {"tool": "echo"}');
  const again = await h.until(caller.id, (r) => r.calls?.[1]?.childRunId !== undefined, 'a call against the shown version starts');
  assert.equal((await h.getRun(h.callOf(again, 1).childRunId!)).variables.target, 'production');
});

test('a step that calls while a pause is requested starts no child until Resume, and then exactly one', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.engine.pause(caller.id);
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  for (let i = 0; i < 4; i++) await h.engine.tick();
  const paused = await h.getRun(caller.id);
  assert.equal(paused.status, 'paused');
  assert.deepEqual([h.callOf(paused).status, h.callOf(paused).childRunId], ['working', undefined]);
  assert.deepEqual(await h.childrenOf(caller.id), []);

  await h.engine.resume(caller.id);
  for (let i = 0; i < 3; i++) await h.engine.tick();
  const resumed = await h.getRun(caller.id);
  assert.equal(resumed.status, 'running');
  assert.deepEqual((await h.childrenOf(caller.id)).map((c) => c.id), [h.callOf(resumed).id]);
});

test("a child's plain ASK goes to the person's inbox under the top run; the person cannot answer a request to the caller", async () => {
  const h = await harness([echoTool, holdTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  await h.until(caller.id, h.running(0), 'the caller runs');
  await h.finish(caller.id, 0, 'CALL: {"tool": "echo", "input": {"word": "hi"}}');
  const working = await h.until(caller.id, (r) => r.calls?.[0]?.childRunId !== undefined, 'the child starts');
  const childId = h.callOf(working).childRunId!;
  await h.until(childId, h.running(0), 'the child runs');
  await h.finish(childId, 0, 'ASK: Which port?');
  await h.until(childId, (r) => r.status === 'waiting', 'the child waits for the person');
  const [summary] = await h.engine.requests('open');
  assert.deepEqual([summary.request.title, summary.workflowName, summary.topRun], ['Which port?', 'tool-echo', { id: caller.id, workflowName: 'caller' }]);
  assert.equal((await h.getRun(caller.id)).status, 'running', 'the caller still works');
  await h.engine.answer(summary.request.id, { text: '8080' });
  await h.until(childId, h.running(1), 'the child continues with the answer');

  const { childId: holding } = await holdOpen(h);
  const request = (await h.getRun(holding)).requests[0];
  await assert.rejects(h.engine.answer(request.id, { option: 'stop', text: '' }), (err: unknown) => err instanceof EngineError && err.status === 409);
  await assert.rejects(h.engine.decline(request.id), (err: unknown) => err instanceof EngineError && err.status === 409);
});

test('an upgrade: an open request to "caller" that a run a person started stored before tools reaches the Inbox and can be answered', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'calls-journey-store-'));
  roots.push(root);
  const store = createStore(root);
  const config: AppConfig = { port: 0, tickMs: 1000, broker: { url: 'http://127.0.0.1:3002/broker' }, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 };
  const engine = createEngine({ store, broker: new FakeBrokerClient(), harnesses: new FakeHarnessAdapters(), scripts: new FakeScriptRunner(), workload: new FakeWorkload(), terminalSocket: 'rails-test', legacy: createLegacyWorkload(), fsm: createFsm(), config });
  const step = script('s1');
  const workflow = { id: 'solo', name: 'solo', version: 1, initialStepId: 's1', variables: [], steps: [step], edges: [], createdAt: T0, updatedAt: T0 };
  const context = { id: 'ctx', name: 'old', cwd: root, text: '', createdAt: T0, updatedAt: T0 };
  const runBeforeTools = {
    id: 'old-run', workflowId: 'solo', workflow, contextId: 'ctx', context, request: '', variables: {},
    current: { vars: { cwd: root }, artifacts: [] }, status: 'waiting', pending: [], joins: {}, pauseRequested: false,
    history: [{
      index: 0, stepId: 's1', stepName: 's1', kind: 'script', context: { vars: { cwd: root }, artifacts: [] },
      protocol: { outcomes: [], outcomeRequired: false, artifactsDir: path.join(root, 'runs', 'old-run', 'artifacts') },
      startedAt: T0, finishedAt: T0, exitCode: 0, status: 'succeeded', report: { vars: {} }, artifactsOut: [], asked: 'q-old',
    }],
    requests: [{ id: 'q-old', runId: 'old-run', stepIndex: 0, stepName: 's1', title: 'Stop the app?', options: [], to: 'caller', status: 'open', createdAt: T0 }],
    createdAt: T0, updatedAt: T0,
  };
  await mkdir(path.join(root, 'runs', 'old-run'), { recursive: true });
  await writeFile(path.join(root, 'runs', 'old-run', 'run.json'), JSON.stringify(runBeforeTools));

  const open = await engine.requests('open');
  assert.deepEqual(open.map((s) => [s.request.id, s.request.to]), [['q-old', 'user']]);
  const answered = await engine.answer('q-old', { text: 'yes' });
  assert.deepEqual([answered.requests[0].status, answered.requests[0].answer?.by, answered.status], ['answered', 'user', 'running']);
});

test('a "to": "caller" ask in a run a person started goes to the person', async () => {
  const h = await harness();
  const run = await h.start(await h.workflow('solo'));
  await h.until(run.id, h.running(0), 'the run runs');
  await h.finish(run.id, 0, HOLD);
  const waiting = await h.until(run.id, (r) => r.status === 'waiting', 'the run waits');
  assert.equal(waiting.requests[0].to, 'user');
  const [summary] = await h.engine.requests('open');
  assert.equal(summary.request.id, waiting.requests[0].id);
  assert.equal(summary.topRun, undefined);
});

test('a child a crash left behind (its call is missing on the caller) cancels itself', async () => {
  const h = await harness([echoTool]);
  await echoAndHold(h);
  const caller = await h.start(await h.workflow('caller'));
  const started = await h.engine.start({ workflowId: 'tool-echo', contextId: 'ctx', request: '' });
  const orphan = { ...started, parent: { runId: caller.id, callId: 'never-saved', tool: 'echo', chain: ['caller'] } };
  await h.store.runs.put(orphan);
  const child = await h.until(orphan.id, (r) => r.status === 'cancelled', 'the orphan ends');
  assert.match(child.error ?? '', /^released: the calling run or its call is gone/);
});
