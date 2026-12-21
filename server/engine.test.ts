import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import type { Assignment, RunnerRequest, TokenUsage } from '../shared/broker';
import type { Context, Edge, EdgeRule, PendingRetry, PendingStep, Request, Run, Step, StepRecord, VariableDef, Workflow } from '../shared/types';
import { toRunView } from './api';
import { BrokerRequestError } from './brokerClient';
import { createEngine, EngineError, runnerRecordOf } from './engine';
import { createFsm } from './fsm';
import type { ReviewInbox } from './plannotator';
import { createHarnessAdapters } from './harness/index';
import { migrateRun } from './migrations';
import { messageArtifactName, slug, stepLabel } from './names';
import type { AppConfig } from './interfaces';
import { createLegacyWorkload } from './workload/legacy';
import { openRequestOf } from './requests';
import { capacityLink, isCapacityRetry, restartEntry } from './retries';
import { CLAUDE_LIMIT_TEXT, claudeLog, FakeBrokerClient, FakeFsm, FakeHarnessAdapters, FakeScriptRunner, FakeWorkload, MemoryStore } from './testing/fakes';

function continuedRequest(rec: StepRecord): string | undefined {
  return rec.continues && 'request' in rec.continues ? rec.continues.request : undefined;
}

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function harness(
  opts: { maxStepsPerRun?: number; maxParallel?: number; onRequest?: string; now?: () => number; personal?: boolean; quotaAskAfterMs?: number } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'engine-test-'));
  roots.push(root);
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const store = new MemoryStore(path.join(root, 'data'));
  const broker = new FakeBrokerClient();
  const harnesses = new FakeHarnessAdapters();
  const scripts = new FakeScriptRunner();
  const workload = new FakeWorkload(opts.now);
  /** Only for steps from before attempts had a supervisor. */
  const legacy = createLegacyWorkload(async () => []);
  const fsm = new FakeFsm();
  const config: AppConfig = {
    port: 0,
    tickMs: 1000,
    broker: { url: 'http://127.0.0.1:3002/broker' },
    maxStepsPerRun: opts.maxStepsPerRun ?? 30,
    maxParallel: opts.maxParallel ?? 4,
    quotaAskAfterMs: opts.quotaAskAfterMs ?? 600_000,
    ...(opts.onRequest !== undefined ? { onRequest: opts.onRequest } : {}),
  };
  /** onRequest calls, with the run as stored at the moment of the call. */
  const notified: { command: string; env: Record<string, string>; stored?: Run }[] = [];
  let notifyError: string | undefined;
  const notify = (command: string, env: Record<string, string>) => {
    notified.push({ command, env, stored: structuredClone(store.runs.items.get(env.WF_RUN_ID)) });
    if (notifyError) throw new Error(notifyError);
  };
  const failNotify = (message: string) => {
    notifyError = message;
  };
  const deps = { store, broker, harnesses, scripts, workload, terminalSocket: 'rails-test', legacy, fsm, config, notify, now: opts.now };
  const engine = createEngine(deps);

  const now = new Date().toISOString();
  const context: Context = {
    id: 'ctx1',
    name: 'proj',
    cwd: projectDir,
    text: 'A TypeScript project.',
    ...(opts.personal ? { personal: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  await store.contexts.put(context);

  async function addWorkflow(
    steps: Step[],
    edges: Edge[],
    initialStepId: string | null = steps[0]?.id ?? null,
    variables: VariableDef[] = [],
  ) {
    const wf: Workflow = { id: `wf-${steps.map((s) => s.id).join('-')}`, name: 'wf', version: 1, initialStepId, variables, steps, edges, createdAt: now, updatedAt: now };
    await store.workflows.put(wf);
    return wf;
  }

  function start(wf: Workflow, request = '', variables?: Record<string, string>) {
    return engine.start({ workflowId: wf.id, contextId: 'ctx1', request, variables });
  }

  async function getRun(id: string): Promise<Run> {
    const run = await store.runs.get(id);
    assert.ok(run, `run ${id} exists`);
    return run;
  }

  /** Simulates the currently running step finishing: agent message or script log, then exit code. */
  async function finishCurrent(runId: string, code: number, output?: string) {
    const run = await getRun(runId);
    const rec = run.history.at(-1);
    assert.ok(rec && rec.status === 'running', 'a step is running');
    const dir = store.stepDir(runId, rec.index);
    if (output !== undefined) await writeFile(path.join(dir, rec.kind === 'script' ? 'log.txt' : 'last.md'), output);
    workload.finishStep(dir, code);
    return dir;
  }

  /** Simulates the running record at `index` finishing, whatever else runs. */
  async function finishAt(runId: string, index: number, code: number, output?: string) {
    const rec = (await getRun(runId)).history[index];
    assert.ok(rec && rec.status === 'running', `step ${index} is running`);
    const dir = store.stepDir(runId, index);
    if (output !== undefined) await writeFile(path.join(dir, rec.kind === 'script' ? 'log.txt' : 'last.md'), output);
    workload.finishStep(dir, code);
    return dir;
  }

  function promptOf(runId: string, index: number): Promise<string> {
    return readFile(path.join(store.stepDir(runId, index), 'prompt.md'), 'utf8');
  }

  /** The broker's answer for a key, decided now by the fake broker and kept for that key. */
  function answer(key: string, request: Omit<RunnerRequest, 'key'>, patch: (a: Assignment & { kind: 'runner' }) => void = () => {}) {
    const assignment = broker.decide({ key, ...request });
    assert.equal(assignment.kind, 'runner');
    patch(assignment);
    broker.answers.set(key, assignment);
    return assignment.runner;
  }

  return {
    root,
    projectDir,
    store,
    broker,
    harnesses,
    claude: harnesses.get('claude'),
    codex: harnesses.get('codex'),
    scripts,
    workload,
    legacy,
    fsm,
    config,
    deps,
    engine,
    context,
    notified,
    failNotify,
    addWorkflow,
    start,
    getRun,
    finishCurrent,
    finishAt,
    promptOf,
    answer,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

function capacity(entry: PendingStep | undefined): PendingRetry | undefined {
  return isCapacityRetry(entry?.retry) ? entry.retry : undefined;
}

/** Runs `fn` with console.error captured; returns what it logged and what `fn` returned. */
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

/** Runs `fn` with console.error silenced (a failed run logs one line). */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  return (await capture(fn)).value;
}

/** An agent step on opus (claude) unless `extra` says otherwise. */
function agentStep(id: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'agent', model: 'opus', dispatch: `do ${id}`, script: '', position: { x: 0, y: 0 }, ...extra };
}

/** An agent step on gpt-6-astra (codex). */
function codexStep(id: string, extra: Partial<Step> = {}): Step {
  return agentStep(id, { model: 'gpt-6-astra', ...extra });
}

function scriptStep(id: string, script: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'script', model: '', dispatch: '', script, position: { x: 0, y: 0 }, ...extra };
}

/** The marker command FakeHarnessAdapter renders for a fresh claude-work opus runner. */
function claudeCommand(stepDir: string, args = "--model 'claude-opus-5-5'"): string {
  return `fake-claude account=claude-work env=[] args=[${args}] < "${path.join(stepDir, 'prompt.md')}" | tee "${path.join(stepDir, 'log.txt')}"`;
}

function gateway(id: string, kind: 'split' | 'join', name = id[0].toUpperCase() + id.slice(1)): Step {
  return { id, name, kind, model: '', dispatch: '', script: '', position: { x: 0, y: 0 } };
}

function edge(from: string, to: string, rule: EdgeRule = { kind: 'always' }): Edge {
  return { id: `${from}->${to}:${rule.kind}${rule.kind === 'outcome' ? `:${rule.label}` : ''}`, from, to, rule };
}

const on = (label: string): EdgeRule => ({ kind: 'outcome', label });
const onError: EdgeRule = { kind: 'error' };
const fallback: EdgeRule = { kind: 'fallback' };

async function loseLookup(h: Pick<Harness, 'broker' | 'store' | 'engine' | 'workload'>, runId: string, match: (request: RunnerRequest) => boolean = () => true): Promise<Run> {
  let saved: Run | undefined;
  h.broker.afterDecide = (request) => {
    if (!match(request)) return;
    saved = structuredClone(h.store.runs.items.get(runId));
    h.broker.afterDecide = undefined;
    throw new Error('connection reset');
  };
  await quiet(() => h.engine.tick());
  assert.ok(saved, 'the lookup was saved before it was sent');
  // What was launched beside it had been answered and seen before Rails died.
  h.workload.revive(runId);
  for (const rec of saved.history) {
    const ref = rec.attempt && { stepDir: h.store.stepDir(runId, rec.index), attemptId: rec.attempt.id };
    const claimedAt = ref && h.workload.of(ref)?.claimedAt;
    if (claimedAt && rec.status === 'running') rec.attempt = { ...rec.attempt!, revision: rec.attempt!.revision + 2, lifecycle: { kind: 'running', claimedAt, orphaned: false } };
  }
  h.store.runs.items.set(runId, saved);
  return saved;
}

/** Holds the first stop that Rails asks for, before it does anything. */
function holdKill(h: { workload: FakeWorkload }) {
  const { stop } = h.workload;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  h.workload.stop = async (ref) => {
    h.workload.stop = stop;
    enter();
    await gate;
    return stop(ref);
  };
  return { entered, release };
}

/** Makes the run one that was started before attempts had a supervisor. */
async function asLegacy(h: { store: MemoryStore }, runId: string) {
  const run = structuredClone(h.store.runs.items.get(runId)!);
  for (const rec of run.history) delete rec.attempt;
  delete run.sessionNamespace;
  delete run.execution;
  h.store.runs.items.set(runId, run);
}

async function rejectsWithStatus(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof EngineError);
    assert.equal((err as EngineError).status, status);
    return true;
  });
}

describe('engine start', () => {
  test('start seeds current from the context and the request and does not dispatch; tick dispatches the initial step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), codexStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf, 'Fix bug #12');

    assert.equal(run.status, 'running');
    assert.deepEqual(run.pending, [{ stepId: 'a' }]);
    assert.deepEqual(run.joins, {});
    assert.equal(run.pauseRequested, false);
    assert.deepEqual(run.workflow, wf);
    assert.deepEqual(run.context, h.context);
    assert.equal(run.request, 'Fix bug #12');
    assert.deepEqual(run.current, { vars: { cwd: h.projectDir }, artifacts: [] });
    assert.deepEqual(run.history, []);
    assert.deepEqual(run.requests, []);
    assert.deepEqual(await h.getRun(run.id), run);
    assert.equal(h.workload.steps.length, 0);
    assert.equal(h.broker.requests.length, 0, 'start asks for no runner');

    // The snapshot does not follow later edits of the workflow.
    await h.store.workflows.put({ ...wf, steps: [] });

    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.pending, []);
    assert.equal(r.history.length, 1);
    const rec = r.history[0];
    const stepDir = h.store.stepDir(run.id, 0);
    const artifactsDir = h.store.artifactsDir(run.id);
    assert.equal(rec.index, 0);
    assert.equal(rec.stepId, 'a');
    assert.equal(rec.stepName, 'A');
    assert.equal(rec.kind, 'agent');
    assert.equal(rec.status, 'running');
    assert.deepEqual(rec.runner, {
      assignmentId: 'asg-1',
      harness: 'claude',
      kind: 'claude',
      account: 'claude-work',
      model: 'opus',
      harnessModel: 'claude-opus-5-5',
      driver: 'batch',
      reason: 'preferred: claude on claude-work',
    });
    assert.deepEqual(rec.context, run.current);
    assert.deepEqual(rec.protocol, { outcomes: [], outcomeRequired: false, artifactsDir });
    assert.deepEqual(rec.artifactsOut, []);
    assert.ok(rec.prompt);
    assert.equal(rec.report, undefined);
    assert.equal(rec.messageArtifact, undefined);

    assert.deepEqual(h.broker.requests, [{ key: `${run.id}/0`, model: 'opus' }]);
    assert.equal(h.workload.steps.length, 1);
    assert.deepEqual(h.workload.steps[0], {
      runId: run.id,
      stepIndex: 0,
      attemptId: rec.attempt!.id,
      label: '0-a',
      cwd: h.projectDir,
      command: claudeCommand(stepDir),
      env: {
        WF_RUN_ID: run.id,
        WF_STEP_INDEX: '0',
        WF_STEP_DIR: stepDir,
        WF_CWD: h.projectDir,
        WF_REQUEST: 'Fix bug #12',
        WF_ARTIFACTS_DIR: artifactsDir,
        WF_ARTIFACTS_JSON: '[]',
        WF_VARS_JSON: JSON.stringify({ cwd: h.projectDir }),
        WF_VAR_CWD: h.projectDir,
        WF_TOOLS_JSON: '[]',
        WF_CALLS_JSON: '[]',
      },
      stepDir,
    });

    assert.deepEqual(h.claude.commands[0].inv, {
      promptFile: path.join(stepDir, 'prompt.md'),
      logFile: path.join(stepDir, 'log.txt'),
      lastMessageFile: path.join(stepDir, 'last.md'),
      cwd: h.projectDir,
    });
    // The prompt file is the stored prompt, rendered by the fsm; the first step has no previous step.
    const prompt = await h.promptOf(run.id, 0);
    assert.equal(prompt, h.fsm.renderPrompt(rec.prompt));
    assert.ok(prompt.includes('Fix bug #12'));
    assert.ok(prompt.includes('do a'));
    assert.equal(h.fsm.composed.length, 1);
    assert.equal(h.fsm.composed[0].previous, undefined);
    assert.equal(h.fsm.composed[0].step.id, 'a');
    assert.deepEqual(h.fsm.composed[0].project, { text: 'A TypeScript project.', cwd: h.projectDir });
    assert.equal(h.fsm.composed[0].request, 'Fix bug #12');
    assert.deepEqual(h.fsm.composed[0].context, run.current);
    assert.deepEqual(h.fsm.composed[0].protocol, rec.protocol);

    // Ticking again while the step runs changes nothing.
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 1);
    assert.equal(h.broker.requests.length, 1);
    assert.deepEqual(await h.getRun(run.id), r);
  });

  test('start rejects an unknown workflow or context with 404', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await rejectsWithStatus(h.engine.start({ workflowId: 'nope', contextId: 'ctx1', request: '' }), 404);
    await rejectsWithStatus(h.engine.start({ workflowId: wf.id, contextId: 'nope', request: '' }), 404);
    assert.equal((await h.store.runs.list()).length, 0);
  });

  test("start rejects a workflow invalid for the broker's catalog with 409 and its problems, and one without an initial step", async () => {
    const h = await harness();
    const badModel = await h.addWorkflow([agentStep('a', { model: 'gpt-5' })], []);
    await assert.rejects(h.start(badModel), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 409);
      assert.ok(err.problems && err.problems.length > 0, 'problems are attached');
      assert.ok(err.message.includes(err.problems[0]), 'the message carries the problems');
      assert.ok(err.problems.some((p) => p.includes('gpt-5')), String(err.problems));
      return true;
    });

    const noDispatch = await h.addWorkflow([agentStep('x', { dispatch: '  ' })], []);
    await rejectsWithStatus(h.start(noDispatch), 409);

    const noInitial = await h.addWorkflow([agentStep('y')], [], null);
    await rejectsWithStatus(h.start(noInitial), 409);

    assert.equal((await h.store.runs.list()).length, 0);
  });

  test('a script-only workflow saves and starts while the broker is down', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([scriptStep('check', 'npm test')], [], 'check', [{ name: 'ticket', type: 'string', default: 'T-1' }]);
    h.broker.down = new Error('broker: catalog read failed: fetch failed (ECONNREFUSED)');
    const run = await h.start(wf, '', { ticket: 'T-7' });
    assert.deepEqual(run.variables, { ticket: 'T-7' });
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'running', r.error);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['check', 'running']]);
    assert.equal(h.broker.requests.length, 0);
    assert.equal(h.workload.launched(run.id, 0)?.env?.WF_VAR_TICKET, 'T-7');
  });

  test('start answers 503 when the broker cannot be read', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    h.broker.down = new Error('broker: catalog read failed: fetch failed (ECONNREFUSED)');
    await assert.rejects(h.start(wf), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 503);
      assert.equal(err.message, 'broker unavailable: broker: catalog read failed: fetch failed (ECONNREFUSED)');
      return true;
    });
    assert.deepEqual(await h.store.runs.list(), []);
  });
});

describe('engine and the broker', () => {
  test("in a personal context, an agent step asks the broker with its model, effort and needs as personal, and runs the runner's command under the runner's env", async () => {
    const h = await harness({ personal: true });
    const wf = await h.addWorkflow([agentStep('a', { effort: 'high', needs: ['interactive'] })], []);
    const run = await h.start(wf);
    await h.engine.tick();

    assert.deepEqual(h.broker.requests, [{ key: `${run.id}/0`, model: 'opus', effort: 'high', personal: true, needs: ['interactive'] }]);
    const [{ runner }] = h.claude.commands;
    assert.deepEqual([runner.harness, runner.account, runner.driver], ['claude', 'claude-personal', 'interactive']);
    assert.deepEqual(runner.env, { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' });
    const stepDir = h.store.stepDir(run.id, 0);
    const launched = h.workload.launched(run.id, 0);
    assert.equal(
      launched?.command,
      `fake-claude account=claude-personal env=[CLAUDE_CONFIG_DIR=/Users/test/.claude-personal] args=[--model 'claude-opus-5-5' --effort high] < "${path.join(stepDir, 'prompt.md')}" | tee "${path.join(stepDir, 'log.txt')}"`,
    );
    // The account's env is the adapter's to render inside the command: the step environment never carries it.
    assert.ok(!('CLAUDE_CONFIG_DIR' in (launched?.env ?? {})));
    const rec = (await h.getRun(run.id)).history[0];
    assert.deepEqual(
      [rec.runner?.account, rec.runner?.model, rec.runner?.effort, rec.runner?.driver],
      ['claude-personal', 'opus', 'high', 'interactive'],
    );
  });

  test('an agent step on another model runs on the harness the broker picks', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('plan'), codexStep('review')], [edge('plan', 'review')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'planned');
    await h.engine.tick();

    assert.deepEqual(h.broker.requests.map((r) => [r.key, r.model]), [[`${run.id}/0`, 'opus'], [`${run.id}/1`, 'gpt-6-astra']]);
    assert.equal(h.claude.commands.length, 1);
    assert.equal(h.codex.commands.length, 1);
    const [plan, review] = (await h.getRun(run.id)).history;
    assert.deepEqual([plan.runner?.kind, plan.runner?.account], ['claude', 'claude-work']);
    assert.deepEqual([review.runner?.kind, review.runner?.account, review.runner?.harnessModel], ['codex', 'chatgpt', 'gpt-6-astra']);
    assert.match(h.workload.launched(run.id, 1)?.command ?? '', /^fake-codex account=chatgpt env=\[\] args=\[-m 'gpt-6-astra'\] < /);
  });

  test('a step without an effort asks for none and runs on the harness default', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    assert.ok(!('effort' in h.broker.requests[0]));
    assert.ok(!('personal' in h.broker.requests[0]) && !('needs' in h.broker.requests[0]));
    assert.ok(!('effort' in ((await h.getRun(run.id)).history[0].runner ?? {})));
  });

  test("a step record stores the runner's identity but never its env or command templates", async () => {
    const h = await harness({ personal: true });
    const wf = await h.addWorkflow([agentStep('a', { effort: 'max' })], []);
    const run = await h.start(wf);
    await h.engine.tick();

    const given = h.claude.commands[0].runner;
    assert.deepEqual(given.env, { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' }, 'sanity: the runner has env');
    const stored = await h.getRun(run.id);
    assert.deepEqual(stored.history[0].runner, {
      assignmentId: given.assignmentId,
      harness: 'claude',
      kind: 'claude',
      account: 'claude-personal',
      model: 'opus',
      harnessModel: 'claude-opus-5-5',
      effort: 'max',
      driver: 'batch',
      reason: given.reason,
    });
    assert.deepEqual(runnerRecordOf(given), stored.history[0].runner);
    const json = JSON.stringify(stored);
    for (const secretish of ['CLAUDE_CONFIG_DIR', '.claude-personal', 'fake-batch', '{prompt_file}', 'modelArgs', 'assignedAt', '"env"', '"command"']) {
      assert.ok(!json.includes(secretish), `the stored run has no ${secretish}`);
    }
  });

  test("a step the broker cannot serve fails with the broker's reason and takes the error edge when there is one", async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a', { model: 'fable' }), agentStep('b'), agentStep('recover')], [edge('a', 'b'), edge('a', 'recover', onError)]);
    const run = await h.start(wf);
    h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'claude-work: Week (Fable) exhausted; claude-personal: Week (Fable) exhausted' });
    await h.engine.tick();

    // The error edge's step is dispatched in the same tick: nothing else runs.
    const r = await h.getRun(run.id);
    assert.equal(h.workload.launched(run.id, 0), undefined, 'no process is started for A');
    assert.equal(r.status, 'running');
    assert.deepEqual(r.pending, [], 'a step without a runner is not a capacity failure');
    const rec = r.history[0];
    assert.deepEqual(rec, {
      index: 0,
      stepId: 'a',
      stepName: 'A',
      kind: 'agent',
      context: { vars: { cwd: h.projectDir }, artifacts: [] },
      protocol: { outcomes: [], outcomeRequired: false, artifactsDir: h.store.artifactsDir(run.id) },
      startedAt: rec.startedAt,
      finishedAt: rec.startedAt,
      exitCode: 1,
      status: 'failed',
      artifactsOut: [],
      error: 'no runner: claude-work: Week (Fable) exhausted; claude-personal: Week (Fable) exhausted',
    });
    assert.equal(h.broker.reports.length, 0, 'there is no assignment to report');
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status, x.from]), [['a', 'failed', undefined], ['recover', 'running', 0]]);
    assert.equal(h.workload.launched(run.id, 1)?.label, '1-recover');

    // Without an error edge the run fails with the broker's reason.
    const h2 = await harness();
    const wf2 = await h2.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run2 = await h2.start(wf2);
    h2.broker.answers.set(`${run2.id}/0`, { kind: 'none', reason: 'claude-work: Session exhausted' });
    await h2.engine.tick();
    const failed = await h2.getRun(run2.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'no runner: claude-work: Session exhausted');
    assert.deepEqual(failed.pending, []);
    assert.equal(h2.workload.steps.length, 0);
  });

  test('a step without a runner counts toward maxStepsPerRun', async () => {
    const h = await harness({ maxStepsPerRun: 1 });
    const wf = await h.addWorkflow([agentStep('a'), agentStep('recover')], [edge('a', 'recover', onError)]);
    const run = await h.start(wf);
    h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'no account has room' });
    await h.engine.tick();
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step limit reached');
    assert.equal(r.history.length, 1);
  });

  test('an error-edge loop of steps without a runner asks the broker up to the step budget in one tick', async () => {
    // A step without a runner takes no running slot, so maxParallel does not bound the attempts of
    // one tick; the remaining step budget does.
    const h = await harness({ maxStepsPerRun: 7, maxParallel: 2 });
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b', onError), edge('b', 'a', onError)]);
    const run = await h.start(wf);
    const reason = 'no room';
    h.broker.decide = () => ({ kind: 'none', reason });
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(h.broker.requests.length, 7);
    assert.equal(r.history.length, 7);
    assert.ok(r.history.every((x) => x.status === 'failed' && x.error === `no runner: ${reason}`));
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step limit reached');
    assert.equal(h.workload.steps.length, 0);
  });

  test("a step the broker refuses fails the run with the broker's message", async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    h.broker.requestRunner = async () => {
      throw new BrokerRequestError('Invalid runner request: unknown need "skill:gone"', ['unknown need "skill:gone"']);
    };
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'broker refused step "A": Invalid runner request: unknown need "skill:gone"');
    assert.deepEqual(r.history, []);
    assert.equal(h.workload.steps.length, 0);
  });

  test('a broker that is down fails the run but not the tick', async () => {
    const h = await harness();
    const agentWf = await h.addWorkflow([agentStep('a')], []);
    const scriptWf = await h.addWorkflow([scriptStep('s', 'npm test'), agentStep('after')], [edge('s', 'after')]);
    const agentRun = await h.start(agentWf);
    const scriptRun = await h.start(scriptWf);
    const down = 'broker: catalog read failed: fetch failed (ECONNREFUSED)';
    h.broker.down = new Error(down);

    await assert.doesNotReject(h.engine.tick());
    const failed = await h.getRun(agentRun.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, down);
    assert.deepEqual(failed.history, []);
    // A script step never asks the broker, so it runs whatever the broker's state.
    const scripted = await h.getRun(scriptRun.id);
    assert.equal(scripted.status, 'running');
    assert.deepEqual(scripted.history.map((x) => [x.stepId, x.status, x.runner]), [['s', 'running', undefined]]);

    // The catalog can be read but a runner request gets no answer: the run fails with the client's error.
    h.broker.down = undefined;
    const unreachable = `broker: request for runner ${scriptRun.id}/1 failed: no answer within 10000 ms`;
    h.broker.requestRunner = async () => {
      throw new Error(unreachable);
    };
    await h.finishCurrent(scriptRun.id, 0, 'green');
    await assert.doesNotReject(h.engine.tick());
    const after = await h.getRun(scriptRun.id);
    assert.equal(after.status, 'failed');
    assert.equal(after.error, unreachable);
    assert.deepEqual(after.history.map((x) => x.stepId), ['s']);
  });

  test('a finished attempt is reported to the broker with its exit, failure and token counts; a cancelled run reports cancelled', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), codexStep('b'), agentStep('c')], [edge('a', 'b'), edge('b', 'c', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    h.claude.tokens = { input: 1200, output: 300, cached: 1000 };
    await h.finishCurrent(run.id, 0, 'done');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const a = r.history[0];
    assert.deepEqual(a.tokens, { input: 1200, output: 300, cached: 1000 });
    assert.deepEqual(h.broker.reports, [
      { assignmentId: a.runner?.assignmentId, report: { status: 'succeeded', exitCode: 0, tokens: { input: 1200, output: 300, cached: 1000 }, finishedAt: a.finishedAt } },
    ]);

    // A provider failure is reported with its kind and message; a log without counts gives no tokens.
    h.codex.failure = { kind: 'capacity', message: 'Selected model is at capacity.' };
    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.ok(r.pending[0]?.retry, 'sanity: the capacity failure is retried');
    const b = r.history[1];
    assert.equal(b.tokens, undefined);
    assert.deepEqual(h.broker.reports[1], {
      assignmentId: b.runner?.assignmentId,
      report: { status: 'failed', exitCode: 1, failure: { kind: 'capacity', message: 'Selected model is at capacity.' }, finishedAt: b.finishedAt },
    });
    assert.notEqual(b.runner?.assignmentId, a.runner?.assignmentId);

    // Cancelling reports the running attempt as cancelled, with its real exit and what its log counted so far.
    const h2 = await harness();
    const wf2 = await h2.addWorkflow([agentStep('a')], []);
    const run2 = await h2.start(wf2);
    await h2.engine.tick();
    h2.claude.tokens = { input: 50, output: 5 };
    const cancelled = await h2.engine.cancel(run2.id);
    const rec = cancelled.history[0];
    assert.deepEqual(rec.tokens, { input: 50, output: 5 });
    assert.deepEqual(h2.broker.reports, [
      { assignmentId: rec.runner?.assignmentId, report: { status: 'cancelled', exitCode: 143, tokens: { input: 50, output: 5 }, finishedAt: rec.finishedAt } },
    ]);
  });

  test('a resumed attempt records only what it added: its total minus the last saved total of its session', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    /** Finishes the running attempt with `message` and a log whose session total is `tokens`, then answers what it asked. */
    const finish = async (tokens: TokenUsage | undefined, message: string) => {
      h.claude.tokens = tokens;
      await h.finishCurrent(run.id, 0, message);
      await h.engine.tick();
      const open = openRequestOf(await h.getRun(run.id));
      if (open) {
        await h.engine.answer(open.id, { text: 'Yes.' });
        await h.engine.tick();
      }
    };
    h.claude.session = 'sess-1';
    await finish({ input: 1000, output: 100, cached: 800 }, 'ASK: Ready?');
    // Per count, never below 0; a count the earlier total lacks is 0.
    await finish({ input: 1500, output: 90, cached: 1200, cacheWrite: 40 }, 'ASK: Again?');
    // An attempt whose log has no total is skipped: the next one subtracts the latest saved total.
    await finish(undefined, 'ASK: Once more?');
    await finish({ input: 1800, output: 120, cached: 1400, cacheWrite: 40 }, 'Done.');
    // The next step runs a session of its own: the totals of sess-1 are not its business.
    h.claude.session = 'sess-2';
    await finish({ input: 300, output: 30 }, 'Done.');

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.history.map((x) => x.continues?.resumed), [undefined, true, true, true, undefined]);
    assert.deepEqual(r.history.map((x) => [x.session, x.sessionTokens, x.tokens]), [
      ['sess-1', { input: 1000, output: 100, cached: 800 }, { input: 1000, output: 100, cached: 800 }],
      ['sess-1', { input: 1500, output: 90, cached: 1200, cacheWrite: 40 }, { input: 500, output: 0, cached: 400, cacheWrite: 40 }],
      ['sess-1', undefined, undefined],
      ['sess-1', { input: 1800, output: 120, cached: 1400, cacheWrite: 40 }, { input: 300, output: 30, cached: 200, cacheWrite: 0 }],
      ['sess-2', { input: 300, output: 30 }, { input: 300, output: 30 }],
    ]);
  });

  test('a cancelled continuation reads its session, so it records only what it added', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    h.claude.session = 'sess-1';
    h.claude.tokens = { input: 1000, output: 100 };
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'Yes.' });
    await h.engine.tick();
    h.claude.tokens = { input: 1200, output: 130 };
    const cancelled = await h.engine.cancel(run.id);
    const rec = cancelled.history[1];
    assert.deepEqual([rec.status, rec.session, rec.sessionTokens, rec.tokens], ['failed', 'sess-1', { input: 1200, output: 130 }, { input: 200, output: 30 }]);
    assert.deepEqual(h.broker.reports[1].report, { status: 'cancelled', exitCode: 143, tokens: { input: 200, output: 30 }, finishedAt: rec.finishedAt });
  });

  test('a migrated attempt is never reported to the broker', async () => {
    for (const assignmentId of ['legacy', '']) {
      for (const end of ['finish', 'cancel'] as const) {
        const h = await harness();
        const wf = await h.addWorkflow([agentStep('a')], []);
        const run = await h.start(wf);
        await h.engine.tick();
        // As server/migrations.ts leaves a record that ran before the broker.
        const stored = await h.getRun(run.id);
        stored.history[0].runner = { ...stored.history[0].runner!, assignmentId, reason: 'preferred agent claude has quota' };
        await h.store.runs.put(stored);
        h.claude.tokens = { input: 10, output: 2 };
        if (end === 'finish') {
          await h.finishCurrent(run.id, 0, 'done');
          await h.engine.tick();
        } else {
          await h.engine.cancel(run.id);
        }
        const r = await h.getRun(run.id);
        assert.equal(r.status, end === 'finish' ? 'done' : 'cancelled', `${assignmentId} ${end}`);
        assert.deepEqual(r.history[0].tokens, { input: 10, output: 2 }, `${assignmentId} ${end}: tokens are still kept`);
        assert.deepEqual(h.broker.reports, [], `${assignmentId} ${end}`);
      }
    }
  });

  test('a token log that cannot be read is no error: the attempt is still reported', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    h.claude.tokensError = 'log vanished';
    await h.finishCurrent(run.id, 0, 'done');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.equal(r.history[0].tokens, undefined);
    assert.equal(r.history[0].error, undefined);
    assert.deepEqual(h.broker.reports.map((x) => x.report.status), ['succeeded']);
  });

  /**
   * S1-R3. Of two branches, a codex attempt ends with a capacity failure while the other works, and the decision on it cannot be saved.
   * Nothing is reported for it until a decision on it is kept, in run.json or in the fallback record of a failure, and then once,
   * whichever way the run goes on after the restart.
   */
  for (const after of ['tick', 'cancel', 'retried write', 'fallback record'] as const) {
    test(`S1-R3: an attempt is reported only once the decision on it is saved (${after})`, async () => {
      const h = await harness();
      const run = await h.start(await h.addWorkflow([gateway('split', 'split'), agentStep('a'), codexStep('b')], [edge('split', 'a'), edge('split', 'b')]));
      await h.engine.tick();
      const b = (await h.getRun(run.id)).history.find((x) => x.stepId === 'b')!;
      const assignmentId = b.runner!.assignmentId;
      h.codex.failure = { kind: 'capacity', message: 'Selected model is at capacity.' };
      await h.finishAt(run.id, b.index, 1);
      const put = h.store.runs.put.bind(h.store.runs);
      const sentAtWrites: number[] = [];
      let rejected = after === 'retried write' ? 1 : Infinity;
      h.store.runs.put = async (saved) => {
        sentAtWrites.push(h.broker.reports.length);
        if (rejected-- > 0) throw new Error('disk full');
        await put(saved);
      };
      // The fallback record goes next to run.json. Without it nothing of the decision is kept.
      const runDir = h.store.runDir(run.id);
      if (after !== 'fallback record') await chmod(runDir, 0o500);
      try {
        await capture(() => h.engine.tick());
      } finally { await chmod(runDir, 0o700); }
      h.store.runs.put = put;
      assert.ok(sentAtWrites.length > 0 && sentAtWrites.every((n) => n === 0), `no report before a write was accepted: ${sentAtWrites}`);
      const reported = () => h.broker.reports.filter((x) => x.assignmentId === assignmentId).map((x) => x.report);
      const failed = { status: 'failed', exitCode: 1, failure: { kind: 'capacity', message: 'Selected model is at capacity.' } };
      if (after === 'retried write' || after === 'fallback record') {
        assert.deepEqual(reported().map(({ finishedAt: _f, ...x }) => x), [failed], 'once the decision is kept');
      } else assert.deepEqual(reported(), [], 'nothing was kept, so nothing is reported');
      const restarted = createEngine(h.deps);
      if (after === 'cancel') await capture(() => restarted.cancel(run.id));
      await capture(() => restarted.tick());
      await capture(() => restarted.tick());
      const r = await h.getRun(run.id);
      assert.deepEqual(reported().map(({ finishedAt: _f, ...x }) => x), [failed], `${after}: one report of how the attempt ended`);
      assert.equal(reported()[0].finishedAt, r.history[b.index].finishedAt);
    });
  }

  test("fails the run with the adapter's error when the runner's command cannot be rendered, and closes the assignment", async () => {
    const h = await harness();
    h.claude.commandError = 'claude batch command has no {model_args} placeholder';
    const wf = await h.addWorkflow([agentStep('a', { effort: 'low' })], []);
    const run = await h.start(wf);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /\{model_args\} placeholder/);
    assert.equal(h.workload.steps.length, 0);
    assert.deepEqual(h.broker.reports.map((x) => [x.assignmentId, x.report.status]), [['asg-1', 'failed']]);
  });
});

describe('engine in a personal context', () => {
  function dropPersonalClaude(h: Harness): void {
    h.broker.catalogValue.accounts = h.broker.catalogValue.accounts.filter((a) => a.id !== 'claude-personal');
  }

  async function addWorkContext(h: Harness): Promise<string> {
    const { personal: _personal, ...work } = h.context;
    await h.store.contexts.put({ ...work, id: 'ctx-work', name: 'work' });
    return 'ctx-work';
  }

  test('every request of a personal run asks for personal, its continuation and capacity retry too; the same workflow in a work context does not', async () => {
    let time = Date.now();
    const h = await harness({ personal: true, now: () => time });
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'yes' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'done');
    await h.engine.tick();
    h.claude.failure = { kind: 'capacity', message: capacityMessage };
    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
    h.claude.failure = undefined;
    time += 30_000;
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.deepEqual(
      r.history.map((x) => [x.stepId, x.continues !== undefined, x.retry !== undefined, x.runner?.account]),
      [
        ['a', false, false, 'claude-personal'],
        ['a', true, false, 'claude-personal'],
        ['b', false, false, 'claude-personal'],
        ['b', false, true, 'claude-personal'],
      ],
    );
    assert.deepEqual(
      h.broker.requests.map((x) => [x.key, x.personal, x.pin?.account]),
      [
        [`${run.id}/0`, true, undefined],
        [`${run.id}/1`, true, 'claude-personal'],
        [`${run.id}/2`, true, undefined],
        [`${run.id}/3`, true, 'claude-personal'],
      ],
    );

    const contextId = await addWorkContext(h);
    const work = await h.engine.start({ workflowId: wf.id, contextId, request: '' });
    await h.engine.tick();
    const asked = h.broker.requests.find((x) => x.key === `${work.id}/0`);
    assert.ok(asked && !('personal' in asked), JSON.stringify(asked));
    assert.equal((await h.getRun(work.id)).history[0].runner?.account, 'claude-work');
  });

  test('start in a personal context refuses with 409 a workflow with an agent step no personal account can run; a work context starts it', async () => {
    const h = await harness({ personal: true });
    dropPersonalClaude(h);
    const wf = await h.addWorkflow([codexStep('plan'), agentStep('review')], [edge('plan', 'review')]);
    await assert.rejects(h.start(wf), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 409);
      assert.deepEqual(err.problems, ['"REVIEW" uses opus, which no personal account can run, and the context is personal.']);
      assert.equal(err.message, `workflow wf cannot run in context proj: ${err.problems[0]}`);
      return true;
    });
    assert.deepEqual(await h.store.runs.list(), []);

    const contextId = await addWorkContext(h);
    const run = await h.engine.start({ workflowId: wf.id, contextId, request: '' });
    assert.equal(run.status, 'running');
  });

  test('start in a personal context refuses with 409 when a model variable value leaves a step without a personal account', async () => {
    const h = await harness({ personal: true });
    dropPersonalClaude(h);
    const wf = await h.addWorkflow([agentStep('a', { model: '', bindings: { model: 'which' } })], [], 'a', [
      { name: 'which', type: 'model', default: 'gpt-6-astra' },
    ]);
    await assert.rejects(h.start(wf, '', { which: 'opus' }), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 409);
      assert.deepEqual(err.problems, [
        '"A" uses opus, which no personal account can run, and the context is personal. (bound to variable "which")',
      ]);
      return true;
    });
    assert.deepEqual(await h.store.runs.list(), []);
    assert.equal((await h.start(wf)).status, 'running', 'the default model has a personal account');
  });

  test('a personal run fails before dispatch when a step sets a model variable no personal account can run, and never asks the broker for it', async () => {
    const h = await harness({ personal: true });
    dropPersonalClaude(h);
    const wf = await h.addWorkflow([codexStep('a'), agentStep('b', { model: '', bindings: { model: 'which' } })], [edge('a', 'b')], 'a', [
      { name: 'which', type: 'model', default: 'gpt-6-astra' },
    ]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"which": "opus"}');
    await quiet(() => h.engine.tick());

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(
      r.error,
      'step "B" cannot be dispatched with the current variables: "B" uses opus, which no personal account can run, and the context is personal.',
    );
    assert.deepEqual(h.broker.requests.map((x) => x.key), [`${run.id}/0`]);
    assert.equal(h.workload.steps.length, 1);
  });

  test('a started run keeps its context: made work after start, the next dispatch still asks for personal', async () => {
    const h = await harness({ personal: true });
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    const { personal: _personal, ...work } = h.context;
    await h.store.contexts.put(work);
    await h.finishCurrent(run.id, 0, 'done');
    await h.engine.tick();

    assert.deepEqual(h.broker.requests.map((x) => [x.key, x.personal]), [[`${run.id}/0`, true], [`${run.id}/1`, true]]);
    assert.equal((await h.getRun(run.id)).history[1].runner?.account, 'claude-personal');
  });
});

describe('engine run variables', () => {
  const effortVar: VariableDef = { name: 'planning_effort', type: 'effort', default: 'medium' };

  async function boundWorkflow(h: Harness, steps: Step[], edges: Edge[] = [], variables = [effortVar]) {
    return h.addWorkflow(steps, edges, steps[0]?.id ?? null, variables);
  }

  test('start records the variables with defaults applied and seeds them after cwd', async () => {
    const h = await harness();
    const ticket: VariableDef = { name: 'ticket', type: 'string', default: 'none' };
    const wf = await boundWorkflow(h, [agentStep('a')], [], [effortVar, ticket]);
    const run = await h.start(wf, '', { ticket: 'T-7' });

    assert.deepEqual(run.variables, { planning_effort: 'medium', ticket: 'T-7' });
    assert.deepEqual(run.current.vars, { cwd: h.projectDir, planning_effort: 'medium', ticket: 'T-7' });
    assert.deepEqual(Object.keys(run).slice(6, 9), ['request', 'variables', 'current']);
  });

  test('start answers 400 naming the variable for unknown or invalid values', async () => {
    const h = await harness();
    const wf = await boundWorkflow(h, [agentStep('a', { bindings: { effort: 'planning_effort' } })]);
    await assert.rejects(h.start(wf, '', { planning_effort: 'turbo' }), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 400);
      assert.match(err.problems?.[0] ?? '', /"planning_effort".*"turbo"/);
      return true;
    });
    await rejectsWithStatus(h.start(wf, '', { nope: 'x' }), 400);
    assert.deepEqual(await h.store.runs.list(), []);
  });

  test('start answers 400 when a value makes a bound step invalid', async () => {
    const h = await harness();
    // gpt-6-astra has no max effort.
    const wf = await boundWorkflow(h, [codexStep('a', { bindings: { effort: 'planning_effort' } })]);
    await assert.rejects(h.start(wf, '', { planning_effort: 'max' }), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 400);
      assert.match(err.problems?.[0] ?? '', /effort "max".*bound to variable "planning_effort"/);
      return true;
    });
  });

  test('a bound model and effort reach the broker, the adapter and the record', async () => {
    const h = await harness();
    const wf = await boundWorkflow(
      h,
      [agentStep('a', { bindings: { model: 'which', effort: 'planning_effort' } })],
      [],
      [effortVar, { name: 'which', type: 'model', default: 'opus' }],
    );
    const run = await h.start(wf, '', { which: 'gpt-6-astra', planning_effort: 'xhigh' });
    await h.engine.tick();

    assert.deepEqual(h.broker.requests, [{ key: `${run.id}/0`, model: 'gpt-6-astra', effort: 'xhigh' }]);
    assert.equal(h.codex.commands.length, 1);
    assert.match(h.codex.commands[0].runner.modelArgs, /-m 'gpt-6-astra' -c 'model_reasoning_effort="xhigh"'/);
    const rec = (await h.getRun(run.id)).history[0];
    assert.deepEqual([rec.runner?.kind, rec.runner?.model, rec.runner?.effort], ['codex', 'gpt-6-astra', 'xhigh']);
    assert.ok(!('bindings' in h.fsm.composed[0].step), 'the prompt gets the resolved step');
  });

  test('an empty effort value asks for the harness default', async () => {
    const h = await harness();
    const wf = await boundWorkflow(h, [agentStep('a', { effort: 'max', bindings: { effort: 'planning_effort' } })]);
    const run = await h.start(wf, '', { planning_effort: '' });
    await h.engine.tick();
    assert.deepEqual(h.broker.requests, [{ key: `${run.id}/0`, model: 'opus' }]);
    assert.ok(!('effort' in ((await h.getRun(run.id)).history[0].runner ?? {})));
  });

  test('a bound dispatch reaches the prompt and a bound script the script runner', async () => {
    const h = await harness();
    const wf = await boundWorkflow(
      h,
      [agentStep('a', { bindings: { dispatch: 'task' } }), scriptStep('b', 'echo literal', { bindings: { script: 'check' } })],
      [edge('a', 'b')],
      [{ name: 'task', type: 'string', default: 'Plan it.' }, { name: 'check', type: 'string', default: 'npm test' }],
    );
    const run = await h.start(wf, '', { task: 'Plan the login page.' });
    await h.engine.tick();
    assert.ok((await h.promptOf(run.id, 0)).includes('Plan the login page.'));
    await h.finishCurrent(run.id, 0, 'planned');
    await h.engine.tick();
    assert.deepEqual(h.scripts.calls.map((c) => c.source), ['npm test']);
    assert.equal(h.workload.steps[1].env?.WF_VAR_CHECK, 'npm test');
  });

  test('a step that sets a variable changes the next bound dispatch', async () => {
    const h = await harness();
    const wf = await boundWorkflow(h, [agentStep('a', { bindings: { effort: 'planning_effort' } }), agentStep('b')], [
      edge('a', 'b', on('done')),
      edge('a', 'a', on('again')),
    ]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'OUTCOME: again\nVARS: {"planning_effort": "max"}');
    await h.engine.tick();

    assert.deepEqual(h.broker.requests.map((r) => r.effort), ['medium', 'max']);
    const r = await h.getRun(run.id);
    assert.deepEqual(r.variables, { planning_effort: 'medium' }, 'the start values stay as they were');
  });

  test('a set value that is invalid for a bound step fails the run before dispatch', async () => {
    const h = await harness();
    const wf = await boundWorkflow(h, [agentStep('a'), agentStep('b', { bindings: { effort: 'planning_effort' } })], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"planning_effort": "nope"}');
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /^step "B" cannot be dispatched with the current variables: .*effort "nope"/);
    assert.equal(r.history.length, 1);
    assert.equal(h.workload.steps.length, 1);
  });
});

describe('engine run context', () => {
  test('the request reaches every step: later prompts and script environments', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('plan'), scriptStep('check', 'npm test'), codexStep('review')],
      [edge('plan', 'check'), edge('check', 'review')],
    );
    const run = await h.start(wf, 'Add a login page');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'planned');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'green');
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => x.stepId), ['plan', 'check', 'review']);
    assert.ok((await h.promptOf(run.id, 0)).includes('Add a login page'));
    assert.ok((await h.promptOf(run.id, 2)).includes('Add a login page'), 'a later step sees the request');
    assert.deepEqual(h.fsm.composed.map((c) => c.request), ['Add a login page', 'Add a login page']);
    assert.deepEqual(h.workload.steps.map((s) => s.env?.WF_REQUEST), ['Add a login page', 'Add a login page', 'Add a login page']);
    assert.equal(r.request, 'Add a login page');
  });

  test('the step message is written to <index>-<slug>.md, registered, and named to the next step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('review', { name: 'Review Code!' }), agentStep('fix'), agentStep('merge')],
      [edge('review', 'fix', on('changes')), edge('review', 'merge', on('approved'))],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    const output = 'Two issues found.\n**OUTCOME:** changes';
    await h.finishCurrent(run.id, 0, output);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    const rec = r.history[0];
    const artifactsDir = h.store.artifactsDir(run.id);
    assert.equal(rec.messageArtifact, '0-review-code.md');
    assert.deepEqual(rec.artifactsOut, [], 'the message is not counted as an extra artifact');
    assert.equal(await readFile(path.join(artifactsDir, '0-review-code.md'), 'utf8'), output);
    assert.equal(r.current.artifacts.length, 1);
    const [message] = r.current.artifacts;
    assert.equal(message.name, '0-review-code.md');
    assert.deepEqual(message.producedBy, { stepIndex: 0, stepName: 'Review Code!' });
    assert.equal(message.bytes, Buffer.byteLength(output));
    assert.ok(!Number.isNaN(Date.parse(message.createdAt)));

    // The next step is told about the previous step and its message artifact.
    assert.equal(r.history[1].stepId, 'fix');
    assert.deepEqual(h.fsm.composed[1].previous, { stepName: 'Review Code!', outcome: 'changes', messageArtifact: '0-review-code.md' });
    assert.deepEqual(r.history[1].context.artifacts, r.current.artifacts);
    assert.ok((await h.promptOf(run.id, 1)).includes('0-review-code.md'));

    // The artifact route serves registered names only.
    assert.equal(await h.engine.artifact(run.id, '0-review-code.md'), output);
    assert.equal(await h.engine.artifact(run.id, '0-review-code.md', 7), 'changes');
    await rejectsWithStatus(h.engine.artifact(run.id, 'nope.md'), 404);
    await rejectsWithStatus(h.engine.artifact(run.id, '../steps/0/prompt.md'), 404);
    await rejectsWithStatus(h.engine.artifact('missing', '0-review-code.md'), 404);
  });

  test('a script that writes files into WF_ARTIFACTS_DIR gets them registered with producedBy', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [scriptStep('plan', 'echo plan > "$WF_ARTIFACTS_DIR/plan.md"'), agentStep('implement')],
      [edge('plan', 'implement')],
    );
    const run = await h.start(wf);
    await h.engine.tick();

    // The "script" writes into the directory it was given.
    const dir = h.workload.steps[0].env?.WF_ARTIFACTS_DIR;
    assert.equal(dir, h.store.artifactsDir(run.id));
    assert.equal(h.workload.steps[0].env?.WF_ARTIFACTS_JSON, '[]');
    await writeFile(path.join(dir!, 'plan.md'), '# Plan\n1. login form\n');
    await writeFile(path.join(dir!, 'notes.txt'), 'n');
    await mkdir(path.join(dir!, 'scratch')); // directories are not artifacts
    await h.finishCurrent(run.id, 0, 'planned');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const rec = r.history[0];
    assert.equal(rec.messageArtifact, '0-plan.md');
    assert.deepEqual(rec.artifactsOut, ['notes.txt', 'plan.md']);
    assert.deepEqual(r.current.artifacts.map((a) => a.name), ['0-plan.md', 'notes.txt', 'plan.md']);
    const plan = r.current.artifacts.find((a) => a.name === 'plan.md')!;
    assert.deepEqual(plan.producedBy, { stepIndex: 0, stepName: 'PLAN' });
    assert.equal(plan.bytes, Buffer.byteLength('# Plan\n1. login form\n'));

    // The next step sees them in its environment and its prompt.
    assert.deepEqual(JSON.parse(h.workload.steps[1].env!.WF_ARTIFACTS_JSON), r.current.artifacts);
    assert.deepEqual(h.fsm.composed[0].context.artifacts, r.current.artifacts);
    const prompt = await h.promptOf(run.id, 1);
    assert.ok(prompt.includes('plan.md'));
    assert.equal(await h.engine.artifact(run.id, 'plan.md'), '# Plan\n1. login form\n');

    // Files already registered are not claimed again by a later step.
    await writeFile(path.join(dir!, 'plan.md'), '# Plan v2\n');
    await writeFile(path.join(dir!, 'review.md'), 'looks good');
    await h.finishCurrent(run.id, 0, 'implemented');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.equal(r.history[1].messageArtifact, '1-implement.md');
    assert.deepEqual(r.history[1].artifactsOut, ['review.md']);
    assert.deepEqual(r.current.artifacts.map((a) => [a.name, a.producedBy.stepIndex]), [
      ['0-plan.md', 0],
      ['notes.txt', 0],
      ['plan.md', 0],
      ['1-implement.md', 1],
      ['review.md', 1],
    ]);
  });

  test('a step with no message still gets an (empty) message artifact', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].messageArtifact, '0-a.md');
    assert.deepEqual(r.history[0].report, { vars: {} });
    assert.equal(await h.engine.artifact(run.id, '0-a.md'), '');
    assert.deepEqual(h.fsm.composed[1].previous, { stepName: 'A', messageArtifact: '0-a.md' });
  });

  test('a cwd var moves later steps; a relative cwd resolves against the reporting step', async () => {
    const h = await harness();
    const worktree = path.join(h.root, 'worktree');
    await mkdir(path.join(worktree, 'sub'), { recursive: true });
    const wf = await h.addWorkflow(
      [agentStep('setup'), codexStep('work'), scriptStep('more', 'ls')],
      [edge('setup', 'work'), edge('work', 'more')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, `worktree ready\nVARS: {"cwd": "${worktree}"}`);
    await h.engine.tick();

    let r = await h.getRun(run.id);
    assert.deepEqual(r.history[0].report?.vars, { cwd: worktree });
    assert.equal(r.history[0].context.vars.cwd, h.projectDir, 'the record keeps the cwd it ran in');
    assert.equal(r.current.vars.cwd, worktree);
    assert.equal(r.context.cwd, h.projectDir, 'the context snapshot is never written');
    assert.equal(r.history[1].context.vars.cwd, worktree);
    const call = h.workload.steps[1];
    assert.equal(call.cwd, worktree);
    assert.equal(call.stepIndex, 1);
    assert.equal(call.env?.WF_CWD, worktree);
    assert.equal(call.env?.WF_VAR_CWD, worktree);
    assert.deepEqual(h.fsm.composed[1].project, { text: 'A TypeScript project.', cwd: worktree });
    assert.equal(h.codex.commands[0].inv.cwd, worktree);
    assert.ok((await h.promptOf(run.id, 1)).includes(worktree));

    await h.finishCurrent(run.id, 0, 'VARS: {"cwd": "sub"}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.current.vars.cwd, path.join(worktree, 'sub'));
    assert.equal(h.workload.steps[2].cwd, path.join(worktree, 'sub'));
    assert.equal(h.scripts.calls[0].inv.cwd, path.join(worktree, 'sub'));
  });

  test('a cwd var pointing at a missing directory fails the run with a clear error', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"cwd": "/definitely/not/here"}');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'working directory does not exist: /definitely/not/here');
    assert.equal(r.history.length, 1);
    assert.equal(h.workload.steps.length, 1);
  });

  test('VARS merge into current.vars and reach later steps as environment and prompt', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('a'), scriptStep('b', 'echo'), agentStep('c')],
      [edge('a', 'b'), edge('b', 'c')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'done\nVARS: {"branch": "feat/x", "pr-number": 42}');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    assert.deepEqual(r.history[0].report?.vars, { branch: 'feat/x', 'pr-number': '42' });
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, branch: 'feat/x', 'pr-number': '42' });
    const env = h.workload.steps[1].env!;
    assert.equal(env.WF_VAR_BRANCH, 'feat/x');
    assert.equal(env.WF_VAR_PR_NUMBER, '42');
    assert.deepEqual(JSON.parse(env.WF_VARS_JSON), r.current.vars);

    await h.finishCurrent(run.id, 0, 'VARS: {"branch": "feat/y", "tests": 12}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, branch: 'feat/y', 'pr-number': '42', tests: '12' });
    assert.deepEqual(h.fsm.composed[1].context.vars, r.current.vars);
    const prompt = await h.promptOf(run.id, 2);
    assert.ok(prompt.includes('feat/y') && prompt.includes('42'));
    assert.equal(h.workload.steps[2].env?.WF_VAR_TESTS, '12');
  });
});

describe('engine step working directory', () => {
  const worktrees: VariableDef[] = [
    { name: 'wt_1', type: 'string', default: '' },
    { name: 'wt_2', type: 'string', default: '' },
  ];

  test('two parallel reviewers with one prompt each run in the worktree their cwd is bound to; neither moves the run cwd', async () => {
    const h = await harness();
    const [wt1, wt2] = [path.join(h.root, 'wt-1'), path.join(h.root, 'wt-2')];
    await mkdir(wt1);
    await mkdir(wt2);
    const prompt = 'Review the change in your working directory.';
    const wf = await h.addWorkflow(
      [
        scriptStep('setup', 'make-worktrees.sh'),
        gateway('split', 'split'),
        agentStep('r1', { dispatch: prompt, bindings: { cwd: 'wt_1' } }),
        codexStep('r2', { dispatch: prompt, bindings: { cwd: 'wt_2' } }),
        gateway('join', 'join'),
        agentStep('solve'),
      ],
      [edge('setup', 'split'), edge('split', 'r1'), edge('split', 'r2'), edge('r1', 'join'), edge('r2', 'join'), edge('join', 'solve')],
      'setup',
      worktrees,
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, `VARS: {"wt_1": "${wt1}", "wt_2": "${wt2}"}`);
    await h.engine.tick();

    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['setup', 'succeeded'], ['split', 'succeeded'], ['r1', 'running'], ['r2', 'running']]);
    for (const [index, dir] of [[2, wt1], [3, wt2]] as const) {
      const launched = h.workload.launched(run.id, index);
      assert.equal(launched?.cwd, dir, 'the tmux window opens in the worktree');
      assert.equal(launched?.env?.WF_CWD, dir);
      assert.equal(r.history[index].cwd, dir, 'the record says where the step ran');
      assert.equal(r.history[index].context.vars.cwd, h.projectDir, "the record keeps the run's cwd it was dispatched with");
    }
    assert.deepEqual(h.fsm.composed.map((c) => [c.step.dispatch, c.project.cwd]), [[prompt, wt1], [prompt, wt2]]);
    assert.deepEqual([h.claude.commands[0].inv.cwd, h.codex.commands[0].inv.cwd], [wt1, wt2], 'the command renders {cwd} as the worktree');
    assert.ok((await h.promptOf(run.id, 2)).includes(`Working directory: ${wt1}`));
    assert.equal(r.current.vars.cwd, h.projectDir, 'the run cwd did not move');

    await h.finishAt(run.id, 3, 0, 'Two nits.');
    await h.finishAt(run.id, 2, 0, 'Looks good.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(4).map((x) => x.stepId), ['join', 'solve']);
    assert.equal(r.current.vars.cwd, h.projectDir);
    assert.equal(h.workload.launched(run.id, 5)?.cwd, h.projectDir, "the step after the join runs in the run's cwd");
    assert.equal(r.history[5].cwd, undefined);
  });

  test("a cwd bound to a variable that is still empty leaves the step in the run's cwd; a start value moves it", async () => {
    const h = await harness();
    const wt = path.join(h.root, 'wt');
    await mkdir(wt);
    const wf = await h.addWorkflow([agentStep('a', { bindings: { cwd: 'wt_1' } })], [], 'a', worktrees);

    const empty = await h.start(wf);
    await h.engine.tick();
    assert.equal(h.workload.launched(empty.id, 0)?.cwd, h.projectDir);
    assert.equal(h.workload.launched(empty.id, 0)?.env?.WF_CWD, h.projectDir);
    assert.equal((await h.getRun(empty.id)).history[0].cwd, undefined);

    const given = await h.start(wf, '', { wt_1: wt });
    await h.engine.tick();
    assert.equal(h.workload.launched(given.id, 0)?.cwd, wt);
    assert.equal((await h.getRun(given.id)).history[0].cwd, wt);
  });

  test("a relative step cwd resolves against the run's cwd; a relative cwd the step reports resolves against its own directory", async () => {
    const h = await harness();
    const app = path.join(h.projectDir, 'packages', 'app');
    await mkdir(path.join(app, 'wt'), { recursive: true });
    const wf = await h.addWorkflow([agentStep('a', { cwd: 'packages/app/' }), scriptStep('b', 'ls')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.history[0].cwd, app);
    assert.equal(h.workload.launched(run.id, 0)?.cwd, app);

    await h.finishCurrent(run.id, 0, 'VARS: {"cwd": "wt"}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.current.vars.cwd, path.join(app, 'wt'), 'a reported cwd still moves later steps');
    assert.equal(h.workload.launched(run.id, 1)?.cwd, path.join(app, 'wt'));
    assert.equal(r.history[1].cwd, undefined);
  });

  test('a step whose directory does not exist fails the run the way a missing run cwd does', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b', { cwd: '/definitely/not/here' })], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Done.');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'working directory of step "B" does not exist: /definitely/not/here');
    assert.equal(r.history.length, 1);
    assert.equal(h.workload.steps.length, 1);
    assert.equal(h.broker.requests.length, 1, 'no runner is asked for a step that cannot start');
  });

  test('a continuation after ASK runs where the asking attempt ran and resumes its session, even after the variable moved', async () => {
    const h = await harness();
    const [wt, elsewhere] = [path.join(h.root, 'wt'), path.join(h.root, 'elsewhere')];
    await mkdir(wt);
    await mkdir(elsewhere);
    h.claude.session = 'sess-wt';
    const wf = await h.addWorkflow([agentStep('a', { bindings: { cwd: 'wt_1' } }), agentStep('b')], [edge('a', 'b')], 'a', worktrees);
    const run = await h.start(wf, '', { wt_1: wt });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, `VARS: {"wt_1": "${elsewhere}"}\nASK: Which branch?`);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.current.vars.wt_1, elsewhere);

    await h.engine.answer(r.requests[0].id, { text: 'main' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    const rec = r.history[1];
    assert.deepEqual(rec.continues, { request: r.requests[0].id, resumed: true });
    assert.equal(rec.cwd, wt);
    assert.equal(h.workload.launched(run.id, 1)?.cwd, wt);
    assert.equal(h.workload.launched(run.id, 1)?.env?.WF_CWD, wt);
    assert.deepEqual(h.claude.resumes.map((x) => [x.session, x.inv.cwd]), [['sess-wt', wt]]);
  });

  test("a script step sees its own directory in WF_CWD; WF_VAR_CWD stays the run's cwd", async () => {
    const h = await harness();
    const wt = path.join(h.root, 'wt');
    await mkdir(wt);
    const wf = await h.addWorkflow([scriptStep('s', 'git status', { cwd: wt })], []);
    const run = await h.start(wf);
    await h.engine.tick();
    const launched = h.workload.launched(run.id, 0);
    assert.equal(launched?.cwd, wt);
    assert.equal(launched?.env?.WF_CWD, wt);
    assert.equal(launched?.env?.WF_VAR_CWD, h.projectDir);
    assert.equal(h.scripts.calls[0].inv.cwd, wt);
    assert.equal((await h.getRun(run.id)).history[0].cwd, wt);
  });

  test('a step directory with a shell character is refused where a command renders {cwd}, as the run cwd is', async () => {
    const h = await harness();
    const unsafe = path.join(h.root, 'wt;rm');
    await mkdir(unsafe);
    // The real adapters render the broker's template, which here puts the directory in the command line.
    const engine = createEngine({ ...h.deps, harnesses: createHarnessAdapters() });
    const withCwd = (a: Assignment & { kind: 'runner' }) => {
      a.runner.command.run = `cd "{cwd}" && claude {model_args} < "{prompt_file}" | tee "{log_file}"`;
    };
    await h.store.contexts.put({ ...h.context, id: 'ctx-unsafe', cwd: unsafe });
    const ownDir = await h.addWorkflow([agentStep('a', { cwd: unsafe })], []);
    const runDir = await h.addWorkflow([agentStep('b')], []);
    const starts = [() => h.start(ownDir), () => engine.start({ workflowId: runDir.id, contextId: 'ctx-unsafe', request: '' })];
    for (const begin of starts) {
      const run = await begin();
      h.answer(`${run.id}/0`, { model: 'opus' }, withCwd);
      await quiet(() => engine.tick());
      const r = await h.getRun(run.id);
      assert.equal(r.status, 'failed');
      assert.equal(r.error, 'unsafe path for {cwd}: contains a shell character');
    }
    assert.equal(h.workload.steps.length, 0);
  });
});

describe('engine transitions', () => {
  test('OUTCOME selects the matching edge; finishing and the next dispatch happen in one tick', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('review'), agentStep('merge'), agentStep('fix')],
      [edge('review', 'merge', on('approved')), edge('review', 'fix', on('changes'))],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history[0].protocol.outcomes, ['approved', 'changes']);
    assert.equal((await h.getRun(run.id)).history[0].protocol.outcomeRequired, true);

    await h.finishCurrent(run.id, 0, 'Two issues found.\nOUTCOME: Changes');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const rec = r.history[0];
    assert.equal(rec.status, 'succeeded');
    assert.equal(rec.exitCode, 0);
    assert.deepEqual(rec.report, { outcome: 'Changes', vars: {} });
    assert.ok(rec.finishedAt);
    assert.equal(rec.error, undefined);
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].stepId, 'fix');
    assert.equal(r.history[1].status, 'running');

    await h.finishCurrent(run.id, 0, 'fixed');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.pending, []);
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].status, 'succeeded');
    assert.deepEqual(h.workload.stops, [], 'nothing is stopped');
  });

  test('a non-zero exit takes the error edge, or fails the run without one', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('a'), agentStep('b'), agentStep('recover')],
      [edge('a', 'b'), edge('a', 'recover', onError)],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 2, 'crashed');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].exitCode, 2);
    assert.equal(r.history[0].messageArtifact, '0-a.md');
    assert.equal(r.history[1].stepId, 'recover');
    assert.deepEqual(h.fsm.composed[1].previous, { stepName: 'A', messageArtifact: '0-a.md' });

    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step exited 1');
    assert.equal(r.history[1].status, 'failed');
  });

  test('an unmatched outcome takes the fallback edge, or fails the run without one', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('a'), agentStep('b'), agentStep('c'), agentStep('d')],
      [edge('a', 'b', on('yes')), edge('a', 'c', fallback), edge('c', 'b', on('yes')), edge('c', 'd', on('no'))],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'OUTCOME: maybe');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.history[1].stepId, 'c');

    await h.finishCurrent(run.id, 0, 'OUTCOME: maybe');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /no edge for outcome maybe/);
    assert.equal(r.history[1].status, 'succeeded');
    assert.deepEqual(r.pending, []);
  });
});

const capacityMessage = 'Selected model is at capacity. Please try a different model.';
/** A codex log the real reader classifies as a capacity failure. */
const capacityLog = JSON.stringify({ type: 'turn.failed', error: { message: capacityMessage } });

describe('engine capacity retries', () => {
  const message = capacityMessage;

  async function capacityHarness(opts: { maxStepsPerRun?: number } = {}) {
    let time = Date.now();
    const h = await harness({ ...opts, now: () => time });
    // The real codex log reader classifies the failure, so an ordinary failure is not a capacity one.
    h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    return { ...h, advance: (ms: number) => { time += ms; }, now: () => time };
  }

  async function failCapacity(h: Awaited<ReturnType<typeof capacityHarness>>, id: string, output?: string) {
    const dir = await h.finishCurrent(id, 1, output);
    await writeFile(path.join(dir, 'log.txt'), capacityLog);
    await h.engine.tick();
  }

  test("a capacity retry pins the failed attempt's harness and account", async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([agentStep('review', { effort: 'high', needs: ['resume'] })], []);
    const run = await h.start(wf);
    // The work login was out, so the first attempt ran on the personal one; a fresh request would get the work login.
    h.answer(`${run.id}/0`, { model: 'opus', effort: 'high', personal: true }, (a) => {
      a.runner.reason = 'work accounts exhausted; using personal account claude-personal';
    });
    await h.engine.tick();
    h.claude.session = 'failed-session';
    h.claude.failure = { kind: 'capacity', message: 'Selected model is at capacity.' };
    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
    h.claude.failure = undefined;
    h.advance(30_000);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests[1], {
      key: `${run.id}/1`,
      model: 'opus',
      effort: 'high',
      needs: ['resume'],
      pin: { harness: 'claude', account: 'claude-personal' },
    });
    const [failed, retry] = r.history;
    assert.deepEqual([failed.runner?.harness, failed.runner?.account], ['claude', 'claude-personal']);
    assert.deepEqual([retry.runner?.harness, retry.runner?.account, retry.runner?.model, retry.runner?.effort], ['claude', 'claude-personal', 'opus', 'high']);
    assert.match(retry.runner?.reason ?? '', /^pinned: /);
    assert.notEqual(retry.runner?.assignmentId, failed.runner?.assignmentId, 'a fresh runner, with current templates');
    assert.deepEqual(retry.retry, { of: 0, attempt: 1, resumed: true });
    assert.deepEqual(h.claude.resumes.map((x) => [x.session, x.runner.account]), [['failed-session', 'claude-personal']]);
  });

  test("a capacity retry runs in the failed attempt's own directory and resumes its session there", async () => {
    const h = await capacityHarness();
    const wt = path.join(h.root, 'wt');
    await mkdir(wt);
    const wf = await h.addWorkflow([codexStep('review', { cwd: wt })], []);
    const run = await h.start(wf);
    await h.engine.tick();
    h.codex.session = 'failed-thread';
    await failCapacity(h, run.id);
    h.advance(30_000);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.deepEqual(r.history[1].retry, { of: 0, attempt: 1, resumed: true });
    assert.equal(r.history[1].cwd, wt);
    assert.equal(h.workload.launched(run.id, 1)?.cwd, wt);
    assert.deepEqual(h.codex.resumes.map((x) => [x.session, x.inv.cwd]), [['failed-thread', wt]]);
    assert.equal(r.current.vars.cwd, h.projectDir);
  });

  test('a capacity retry whose pinned login ran out takes the error edge at once, even when the broker names an opening', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review'), agentStep('recover')], [edge('review', 'recover', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    h.broker.answers.set(`${run.id}/1`, { kind: 'none', reason: 'chatgpt: Week exhausted', retryAt: new Date(h.now() + 3_600_000).toISOString() });
    h.advance(30_000);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.error]), [['review', capacityMessage], ['review', 'no runner: chatgpt: Week exhausted'], ['recover', undefined]]);
    assert.deepEqual(r.pending, []);
  });

  test('a capacity retry whose pinned login ran out fails the run at once without an error edge, even when the broker names an opening', async () => {
    const h = await capacityHarness();
    const run = await h.start(await h.addWorkflow([codexStep('review')], []));
    await h.engine.tick();
    await failCapacity(h, run.id);
    h.broker.answers.set(`${run.id}/1`, { kind: 'none', reason: 'chatgpt: Week exhausted', retryAt: new Date(h.now() + 3_600_000).toISOString() });
    h.advance(30_000);
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.history.length], ['failed', 'no runner: chatgpt: Week exhausted', 2]);
  });

  test('a capacity retry whose pinned account has no room takes the error edge and is not retried again', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review'), agentStep('recover')], [edge('review', 'recover', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    h.broker.answers.set(`${run.id}/1`, { kind: 'none', reason: 'chatgpt: Week exhausted' });
    h.advance(30_000);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(h.broker.requests[1].pin?.account, 'chatgpt');
    assert.equal(r.pending[0]?.retry, undefined);
    assert.deepEqual(r.history[1].retry, { of: 0, attempt: 1, resumed: false });
    assert.equal(r.history[1].error, 'no runner: chatgpt: Week exhausted');
    // The error edge's step starts in the same tick.
    assert.deepEqual(r.pending, []);
    assert.deepEqual(r.history.map((x) => x.stepId), ['review', 'review', 'recover']);
    assert.equal(h.workload.steps.length, 2, 'the attempt without a runner started nothing');
  });

  test('waits for the deadline, preserves artifacts and inputs, pins the runner and resumes the failed session', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow(
      [agentStep('implement'), codexStep('review', { effort: 'high' }), agentStep('done')],
      [edge('implement', 'review'), edge('review', 'done')],
    );
    const run = await h.start(wf, 'Review the implementation');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Implementation report\nVARS: {"branch":"keep-me"}');
    await h.engine.tick();
    h.codex.session = 'failed-thread';
    const evidence = path.join(h.store.artifactsDir(run.id), 'review-evidence.md');
    await writeFile(evidence, 'Tests passed before the provider failed.');
    await failCapacity(h, run.id, 'VARS: {"cwd":"/wrong","branch":"wrong"}\nASK: Ignore this partial request');
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'running');
    assert.deepEqual(r.pending[0]?.retry, { stepIndex: 1, attempt: 1, maxAttempts: 3, notBefore: new Date(h.now() + 30_000).toISOString() });
    assert.equal(r.current.vars.branch, 'keep-me');
    assert.equal(r.current.vars.cwd, h.projectDir);
    assert.equal(r.requests.length, 0);
    assert.deepEqual(r.history[1].failure, { kind: 'capacity', message });
    assert.deepEqual(r.history[1].report, { vars: {} });
    assert.equal(r.history[1].error, message);
    assert.ok(r.current.artifacts.some((a) => a.name === 'review-evidence.md'));

    h.advance(29_999);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 2);
    h.advance(1);
    await Promise.all([h.engine.tick(), h.engine.tick(), h.engine.tick()]);
    r = await h.getRun(run.id);
    assert.equal(r.history.length, 3);
    assert.equal(r.pending[0]?.retry, undefined);
    const retry = r.history[2];
    assert.deepEqual(retry.retry, { of: 1, attempt: 1, resumed: true });
    assert.deepEqual(
      [retry.runner?.kind, retry.runner?.account, retry.runner?.model, retry.runner?.effort, retry.runner?.driver],
      ['codex', 'chatgpt', 'gpt-6-astra', 'high', 'batch'],
    );
    assert.equal(h.broker.requests.length, 3, 'the retry asks the broker again, once');
    assert.deepEqual(h.broker.requests[2].pin, { harness: 'codex', account: 'chatgpt' });
    assert.equal(h.codex.resumes[0].session, 'failed-thread');
    assert.deepEqual(h.fsm.composed.at(-1)?.previous, { stepName: 'IMPLEMENT', messageArtifact: '0-implement.md' });
    const prompt = await h.promptOf(run.id, 2);
    assert.match(prompt, /Review the implementation/);
    assert.match(prompt, /review-evidence.md/);
    assert.match(prompt, /Do not repeat completed actions/);
    assert.equal(await readFile(evidence, 'utf8'), 'Tests passed before the provider failed.');
    await h.finishCurrent(run.id, 0, 'OUTCOME: PASS');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[3].stepId, 'done');
  });

  test('the serialized deadline and attempt survive a new engine instance', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    await h.store.runs.put(JSON.parse(JSON.stringify(await h.getRun(run.id))));
    const restarted = createEngine(h.deps);
    await restarted.tick();
    assert.equal(h.workload.steps.length, 1);
    h.advance(30_000);
    await restarted.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history[1].retry, { of: 0, attempt: 1, resumed: false });
    const dir = await h.finishCurrent(run.id, 1);
    await writeFile(path.join(dir, 'log.txt'), capacityLog);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.equal(capacity(r.pending[0])?.attempt, 2);
    assert.equal(capacity(r.pending[0])?.notBefore, new Date(h.now() + 60_000).toISOString());
  });

  for (const errorEdge of [false, true]) {
    test(`stops after three retries and ${errorEdge ? 'takes the error edge' : 'reports the provider error'}`, async () => {
      const h = await capacityHarness();
      const wf = await h.addWorkflow(
        [codexStep('review'), agentStep('recover')],
        errorEdge ? [edge('review', 'recover', onError)] : [],
      );
      const run = await h.start(wf);
      await h.engine.tick();
      for (const [i, delay] of [30_000, 60_000, 120_000].entries()) {
        await failCapacity(h, run.id);
        const r = await h.getRun(run.id);
        assert.equal(capacity(r.pending[0])?.attempt, i + 1);
        assert.equal(capacity(r.pending[0])?.notBefore, new Date(h.now() + delay).toISOString());
        h.advance(delay);
        await h.engine.tick();
      }
      await failCapacity(h, run.id);
      const r = await h.getRun(run.id);
      assert.equal(r.pending[0]?.retry, undefined);
      assert.match(r.history[3].error ?? '', /Retry limit reached \(3 retries\)/);
      assert.deepEqual(r.history.slice(0, 4).map((s) => s.status), ['failed', 'failed', 'failed', 'failed']);
      if (errorEdge) {
        assert.equal(r.status, 'running');
        assert.equal(r.history[4].stepId, 'recover');
        assert.equal(r.history[4].retry, undefined);
      } else {
        assert.equal(r.status, 'failed');
        assert.match(r.error ?? '', /Selected model is at capacity/);
        assert.equal(r.history.length, 4);
        h.advance(1_000_000);
        await h.engine.tick();
        assert.equal(h.workload.steps.length, 4);
      }
    });
  }

  test('pause keeps the deadline and resume cannot dispatch before it', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await failCapacity(h, run.id);
    assert.equal((await h.getRun(run.id)).status, 'paused');
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 1);
    await h.engine.pause(run.id);
    await h.engine.tick();
    h.advance(30_000);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 1, 'paused even after the deadline');
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 2);
  });

  test('cancel clears a pending retry permanently', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    await h.engine.cancel(run.id);
    h.advance(1_000_000);
    await createEngine(h.deps).tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'cancelled');
    assert.equal(r.pending[0]?.retry, undefined);
    assert.equal(h.workload.steps.length, 1);
  });

  test('retries count toward the run step limit', async () => {
    const h = await capacityHarness({ maxStepsPerRun: 2 });
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    h.advance(30_000);
    await h.engine.tick();
    await failCapacity(h, run.id);
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.pending[0]?.retry, undefined);
    assert.match(r.error ?? '', /step limit reached/);
    assert.equal(h.workload.steps.length, 2);
  });

  test("a capacity retry entry carries the failed record's from, and the retry's previous step is the failed attempt's", async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([agentStep('implement'), codexStep('review')], [edge('implement', 'review')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Implemented.');
    await h.engine.tick();
    await failCapacity(h, run.id);
    let r = await h.getRun(run.id);
    assert.deepEqual(r.pending.map((p) => [p.stepId, p.from, p.retry?.stepIndex, p.answer]), [['review', 0, 1, undefined]]);
    h.advance(30_000);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history[2].from, 0);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'IMPLEMENT');
  });

  test('a successful visit resets the retry budget for a later workflow loop', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review')], [edge('review', 'review')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await failCapacity(h, run.id);
    h.advance(30_000);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'OUTCOME: NEXT');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[2].retry, undefined);
    await failCapacity(h, run.id);
    assert.equal(capacity((await h.getRun(run.id)).pending[0])?.attempt, 1);
  });

  test('an answered continuation keeps its answer and resumes the failed attempt', async () => {
    const h = await capacityHarness();
    const adapter = h.codex;
    adapter.session = 'asking-thread';
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf, 'Original request');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ASK: Which environment?');
    await h.engine.tick();
    const requestId = (await h.getRun(run.id)).requests[0].id;
    await h.engine.answer(requestId, { text: 'Use staging' });
    await h.engine.tick();
    adapter.session = 'failed-answer-thread';
    await failCapacity(h, run.id);
    assert.equal((await h.getRun(run.id)).pending[0]?.answer, requestId);
    h.advance(30_000);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history[2].continues, { request: requestId, resumed: true });
    assert.equal(adapter.resumes.at(-1)?.session, 'failed-answer-thread');
    assert.equal(h.workload.steps[2].env?.WF_ANSWER, 'Use staging');
    const prompt = await h.promptOf(run.id, 2);
    assert.match(prompt, /Original request/);
    assert.match(prompt, /Use staging/);
    assert.match(prompt, /Continue the unfinished work/);
    assert.equal(r.requests.length, 1);
  });

  test('successes, ordinary failures, scripts and lost sessions do not trigger capacity retries', async () => {
    for (const scenario of ['success', 'ordinary', 'script', 'lost'] as const) {
      const h = await capacityHarness();
      const step = scenario === 'script' ? scriptStep('a', 'exit 1') : codexStep('a');
      const wf = await h.addWorkflow([step], []);
      const run = await h.start(wf);
      await h.engine.tick();
      const dir = h.store.stepDir(run.id, 0);
      await writeFile(path.join(dir, 'log.txt'), scenario === 'ordinary'
        ? JSON.stringify({ type: 'turn.failed', error: { message: 'Authentication failed' } }) : capacityLog);
      if (scenario === 'lost') h.workload.loseRun(run.id);
      else await h.finishCurrent(run.id, scenario === 'success' ? 0 : 1, scenario === 'success' ? 'Done' : undefined);
      await h.engine.tick();
      const r = await h.getRun(run.id);
      assert.equal(r.pending[0]?.retry, undefined, scenario);
      assert.equal(r.history[0].failure, undefined, scenario);
      assert.equal(r.status, scenario === 'success' ? 'done' : 'failed', scenario);
    }
  });

  test('a failed attempt keeps its counts and its session total, and the retry of its thread subtracts it', async () => {
    const h = await capacityHarness();
    const wf = await h.addWorkflow([codexStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    h.codex.session = 'thread-1';
    h.codex.tokens = { input: 3000, output: 50, cached: 2000, cacheWrite: 0 };
    await failCapacity(h, run.id);
    h.advance(30_000);
    await h.engine.tick();
    h.codex.tokens = { input: 4000, output: 80, cached: 2900, cacheWrite: 0 };
    await h.finishCurrent(run.id, 0, 'Reviewed.');
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.history.map((x) => [x.status, x.retry?.resumed, x.sessionTokens, x.tokens]), [
      ['failed', undefined, { input: 3000, output: 50, cached: 2000, cacheWrite: 0 }, { input: 3000, output: 50, cached: 2000, cacheWrite: 0 }],
      ['succeeded', true, { input: 4000, output: 80, cached: 2900, cacheWrite: 0 }, { input: 1000, output: 30, cached: 900, cacheWrite: 0 }],
    ]);
    assert.deepEqual(h.broker.reports.map((x) => [x.report.status, x.report.tokens]), [
      ['failed', { input: 3000, output: 50, cached: 2000, cacheWrite: 0 }],
      ['succeeded', { input: 1000, output: 30, cached: 900, cacheWrite: 0 }],
    ]);
  });
});

const usageMessage = "You've hit your 5-hour limit";

describe('engine quota recovery: fresh and wait attempts, delayed selection (unit 2)', () => {
  async function quotaHarness(opts: Parameters<typeof harness>[0] = {}) {
    let time = Date.now();
    const h = await harness({ ...opts, now: () => time });
    for (const [model, fallback] of [['opus', 'gpt-6-astra'], ['fable', 'gpt-6-astra'], ['gpt-6-astra', 'opus']]) h.broker.fallbacks.set(model, fallback);
    return {
      ...h,
      advance: (ms: number) => { time += ms; },
      now: () => time,
      at: (ms: number) => new Date(time + ms).toISOString(),
    };
  }
  type QuotaHarness = Awaited<ReturnType<typeof quotaHarness>>;

  async function failUsage(h: QuotaHarness, runId: string, index: number, opts: { resetAt?: string; output?: string } = {}) {
    const failure = { kind: 'usage_limit' as const, message: usageMessage, ...(opts.resetAt ? { resetAt: opts.resetAt } : {}) };
    h.claude.failure = failure;
    h.codex.failure = failure;
    await h.finishAt(runId, index, 1, opts.output);
    await h.engine.tick();
    h.claude.failure = undefined;
    h.codex.failure = undefined;
  }

  async function choose(h: QuotaHarness, runId: string, index: number, kind: 'fresh' | 'wait', opts: { resetAt?: string } = {}) {
    await h.engine.pause(runId);
    await failUsage(h, runId, index, opts);
    const r = await h.getRun(runId);
    assert.deepEqual(r.pending.map((p) => p.retry), [{ kind: 'fresh', stepIndex: index }], 'the pause holds the fresh attempt');
    r.pending = [restartEntry(r.history[index], kind)];
    await h.store.runs.put(r);
    await h.engine.resume(runId);
  }

  function refuseFor(h: QuotaHarness, ms: number) {
    const decide = h.broker.decide.bind(h.broker);
    const state = { on: true, reason: 'every login is out' };
    h.broker.decide = (request) => (state.on ? { kind: 'none', reason: state.reason, retryAt: h.at(ms) } : decide(request));
    return state;
  }

  test('U2.1: a usage limit queues a fresh attempt that keeps files, inputs and the answer, blocks the login, and never bounces between blocked logins', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('implement'), agentStep('review', { effort: 'high' })], [edge('implement', 'review')]);
    const run = await h.start(wf, 'Review the implementation');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Implemented.\nVARS: {"branch":"keep-me"}');
    await h.engine.tick();
    h.claude.session = 'work-session';
    h.claude.tokens = { input: 3000, output: 50 };
    const evidence = path.join(h.store.artifactsDir(run.id), 'review-evidence.md');
    await writeFile(evidence, 'Half the review.');
    const workReset = h.at(3_600_000);
    await failUsage(h, run.id, 1, { resetAt: workReset, output: 'VARS: {"branch":"wrong"}\nOUTCOME: PASS\nASK: Ignore this partial request' });

    let r = await h.getRun(run.id);
    const failed = r.history[1];
    assert.deepEqual(failed.failure, { kind: 'usage_limit', message: usageMessage, resetAt: workReset });
    assert.deepEqual(failed.report, { vars: {} }, 'partial controls are ignored');
    assert.equal(r.current.vars.branch, 'keep-me');
    assert.equal(r.requests.length, 0);
    assert.ok(r.current.artifacts.some((a) => a.name === 'review-evidence.md'));
    assert.deepEqual(h.broker.requests[2], { key: `${run.id}/2`, model: 'opus', effort: 'high', blocked: [{ account: 'claude-work', until: workReset }] });
    const fresh = r.history[2];
    assert.deepEqual([fresh.status, fresh.from, fresh.retry, fresh.runner?.account, fresh.runner?.model], [
      'running', 0, { kind: 'fresh', of: 1, resumed: false }, 'claude-personal', 'opus',
    ]);
    assert.deepEqual(r.pending, []);
    assert.equal(h.claude.resumes.length, 0, 'a fresh attempt never resumes the earlier session');
    assert.doesNotMatch(h.workload.launched(run.id, 2)?.command ?? '', /--resume/);
    const prompt = await h.promptOf(run.id, 2);
    assert.match(prompt, /Review the implementation/);
    assert.match(prompt, /review-evidence\.md/);
    assert.match(prompt, /The previous attempt \(step 1\) stopped because its login ran out of usage/);
    assert.match(prompt, /Do not repeat completed actions/);
    assert.deepEqual(h.fsm.composed.at(-1)?.previous, { stepName: 'IMPLEMENT', messageArtifact: '0-implement.md' });
    assert.doesNotMatch(await h.promptOf(run.id, 1), /ran out of usage/, "the source's own files stay as they were");
    assert.equal(await readFile(evidence, 'utf8'), 'Half the review.');

    h.claude.session = 'personal-session';
    h.claude.tokens = { input: 400, output: 4 };
    const personalReset = h.at(7_200_000);
    await failUsage(h, run.id, 2, { resetAt: personalReset });
    r = await h.getRun(run.id);
    assert.deepEqual(r.history[2].tokens, { input: 400, output: 4 }, 'a fresh session counts all it used');
    assert.deepEqual(h.broker.requests[3], {
      key: `${run.id}/3`, model: 'opus', effort: 'high',
      blocked: [{ account: 'claude-personal', until: personalReset }, { account: 'claude-work', until: workReset }],
    });
    const astra = r.history[3];
    assert.deepEqual([astra.runner?.model, astra.runner?.account, astra.retry], ['gpt-6-astra', 'chatgpt', { kind: 'fresh', of: 2, resumed: false }]);
    assert.match(astra.runner?.reason ?? '', /^fallback to gpt-6-astra: /);

    await failUsage(h, run.id, 3);
    r = await h.getRun(run.id);
    const check = new Date(Date.parse(r.history[3].finishedAt!) + 300_000).toISOString();
    assert.deepEqual(h.broker.requests[4], {
      key: `${run.id}/4`, model: 'opus', effort: 'high',
      blocked: [{ account: 'chatgpt', until: check }, { account: 'claude-personal', until: personalReset }, { account: 'claude-work', until: workReset }],
    });
    assert.equal(r.history.length, 4, 'a timed refusal adds no record');
    assert.equal(r.status, 'running');
    assert.equal(r.pending.length, 1);
    const [waiting] = r.pending;
    assert.deepEqual([waiting.stepId, waiting.from, waiting.retry], ['review', 0, { kind: 'fresh', stepIndex: 3 }]);
    assert.equal(waiting.selection?.kind === 'waiting' && waiting.selection.notBefore, check);
    assert.match(waiting.selection?.kind === 'waiting' ? waiting.selection.reason : '', /every login for gpt-6-astra is out: chatgpt until/);
  });

  test("U2.1, R4.D, R5.T, R6.T: a fresh attempt asks for the model its step first resolved to after a sibling rebinds it, and sees the siblings' effects", async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('review', { bindings: { model: 'reviewer' } }), scriptStep('tweak', 'true'), scriptStep('notes', 'true'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'review'), edge('split', 'tweak'), edge('split', 'notes'), edge('review', 'join'), edge('tweak', 'join'), edge('notes', 'join'), edge('join', 'done')],
      'split',
      [{ name: 'reviewer', type: 'model', default: 'opus' }],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[1].runner?.model, 'opus');
    await writeFile(path.join(h.store.artifactsDir(run.id), 'tweak-notes.md'), 'Tweaked.');
    await h.finishAt(run.id, 2, 0, 'VARS: {"reviewer":"fable"}');
    await h.engine.tick();
    await h.finishAt(run.id, 3, 0, 'VARS: {"note":"late"}');
    await failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) });

    const r = await h.getRun(run.id);
    const fresh = r.history[4];
    assert.deepEqual([fresh.stepId, fresh.retry, fresh.runner?.model], ['review', { kind: 'fresh', of: 1, resumed: false }, 'opus']);
    assert.equal(h.broker.requests.at(-1)?.model, 'opus', 'the model the review first resolved to, not the rebound fable');
    assert.deepEqual([fresh.context.vars.reviewer, fresh.context.vars.note], ['fable', 'late'], "the siblings' variables merged before the retry");
    assert.deepEqual(fresh.context.artifacts.find((a) => a.name === 'tweak-notes.md')?.producedBy, { stepIndex: 2, stepName: 'TWEAK' });
    assert.match(await h.promptOf(run.id, 4), /tweak-notes\.md/);
  });

  test('R4.T: a fresh attempt that lands on Codex starts its own capacity series there', async () => {
    const h = await quotaHarness();
    h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await failUsage(h, run.id, 0, { resetAt: h.at(3_600_000) });
    await failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) });
    assert.equal((await h.getRun(run.id)).history[2].runner?.kind, 'codex');
    for (const [attempt, delay] of [[1, 30_000], [2, 60_000]]) {
      const dir = await h.finishCurrent(run.id, 1);
      await writeFile(path.join(dir, 'log.txt'), capacityLog);
      await h.engine.tick();
      const r = await h.getRun(run.id);
      assert.deepEqual(capacity(r.pending[0]), { stepIndex: r.history.length - 1, attempt, maxAttempts: 3, notBefore: h.at(delay) });
      h.advance(delay);
      await h.engine.tick();
      const retry = (await h.getRun(run.id)).history.at(-1)!;
      assert.deepEqual([retry.retry, retry.runner?.account, retry.runner?.model], [{ of: 2, attempt, resumed: false }, 'chatgpt', 'gpt-6-astra']);
      assert.deepEqual(h.broker.requests.at(-1)?.pin, { harness: 'codex', account: 'chatgpt' });
    }
  });

  test('a usage limit at the step limit fails the run with the provider message and the reason it stopped', async () => {
    const h = await quotaHarness({ maxStepsPerRun: 2 });
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await quiet(() => failUsage(h, run.id, 0, { resetAt: h.at(3_600_000) }));
    await quiet(() => failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) }));
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.history.length, 2);
    assert.match(r.error ?? '', new RegExp(`${usageMessage} Retry stopped: step limit reached\\.`));
  });

  test("U2.1, R1.P, R5.P: Pause holds the fresh attempt, which then runs with the inputs at its dispatch; Cancel clears it", async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('review'), scriptStep('notes', 'true'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'review'), edge('split', 'notes'), edge('review', 'join'), edge('notes', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) });
    let r = await h.getRun(run.id);
    assert.equal(r.history.length, 3, 'nothing starts while paused');
    assert.deepEqual(r.pending.map((p) => p.retry), [{ kind: 'fresh', stepIndex: 1 }]);
    await h.finishAt(run.id, 2, 0, 'VARS: {"note":"while paused"}');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'paused');
    await h.engine.resume(run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[3].retry, r.history[3].context.vars.note], [{ kind: 'fresh', of: 1, resumed: false }, 'while paused']);

    const other = await h.start(await h.addWorkflow([agentStep('solo')], []));
    await h.engine.tick();
    await h.engine.pause(other.id);
    await failUsage(h, other.id, 0, { resetAt: h.at(3_600_000) });
    await h.engine.cancel(other.id);
    await createEngine(h.deps).tick();
    const cancelled = await h.getRun(other.id);
    assert.deepEqual([cancelled.status, cancelled.pending, cancelled.history.length], ['cancelled', [], 1]);
  });

  test('U2.2, R3.T: Wait pins the failed runner and resumes its session at the reset, due at equality, with the full prompt', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('implement'), codexStep('review', { effort: 'high' })], [edge('implement', 'review')]);
    const run = await h.start(wf, 'Review it');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Implemented.');
    await h.engine.tick();
    h.codex.session = 'review-thread';
    h.codex.tokens = { input: 3000, output: 50 };
    await choose(h, run.id, 1, 'wait', { resetAt: h.at(3_600_000) });
    h.advance(3_599_999);
    await h.engine.tick();
    assert.equal(h.broker.requests.length, 2, 'nothing asks before the reset');
    h.advance(1);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    const wait = r.history[2];
    const { key, ...asked } = h.broker.requests[2];
    assert.match(key, new RegExp(`^${run.id}/2/[0-9a-f-]{36}$`), 'an entry that waited asks under a key of its own');
    assert.deepEqual(asked, { model: 'gpt-6-astra', effort: 'high', pin: { harness: 'codex', account: 'chatgpt' } });
    assert.deepEqual([wait.retry, wait.from, wait.runner?.account], [{ kind: 'wait', of: 1, resumed: true }, 0, 'chatgpt']);
    assert.deepEqual(h.codex.resumes.map((x) => x.session), ['review-thread']);
    assert.deepEqual(r.pending, []);
    const prompt = await h.promptOf(run.id, 2);
    assert.match(prompt, /Review it/);
    assert.match(prompt, /stopped because its login ran out of usage/);
    assert.deepEqual(h.fsm.composed.at(-1)?.previous, { stepName: 'IMPLEMENT', messageArtifact: '0-implement.md' });
    h.codex.tokens = { input: 4000, output: 80 };
    await h.finishCurrent(run.id, 0, 'OUTCOME: PASS');
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history[2].tokens, { input: 1000, output: 30 }, 'the resumed session counts only what it added');
  });

  test('U2.2, R5.S: Wait starts fresh on its login without a token, a resume template or the same run cwd; its own cwd holds', async () => {
    for (const scenario of ['no token', 'no template', 'moved run cwd', 'own cwd'] as const) {
      const h = await quotaHarness();
      const wt = path.join(h.root, 'wt');
      await mkdir(wt);
      const moved = path.join(h.root, 'moved');
      await mkdir(moved);
      const wf = await h.addWorkflow([codexStep('review', scenario === 'own cwd' ? { cwd: wt } : {})], []);
      const run = await h.start(wf);
      await h.engine.tick();
      h.codex.session = scenario === 'no token' ? undefined : 'review-thread';
      const reset = h.at(1_000);
      await choose(h, run.id, 0, 'wait', { resetAt: reset });
      if (scenario === 'no template') {
        const decide = h.broker.decide.bind(h.broker);
        h.broker.decide = (request) => {
          const answer = decide(request);
          if (answer.kind === 'runner') delete answer.runner.command.resume;
          return answer;
        };
      }
      if (scenario === 'moved run cwd' || scenario === 'own cwd') {
        const stored = await h.getRun(run.id);
        stored.current.vars.cwd = moved;
        await h.store.runs.put(stored);
      }
      h.advance(1_000);
      await h.engine.tick();
      const r = await h.getRun(run.id);
      const resumed = scenario === 'own cwd';
      assert.deepEqual([r.history[1].retry, r.history[1].runner?.account], [{ kind: 'wait', of: 0, resumed }, 'chatgpt'], scenario);
      assert.equal(h.codex.resumes.length, resumed ? 1 : 0, scenario);
      assert.equal(h.workload.launched(run.id, 1)?.cwd, scenario === 'own cwd' ? wt : scenario === 'moved run cwd' ? moved : h.projectDir, scenario);
    }
  });

  test('U2.2: a fresh attempt of a script runs it again with its original answer environment, without the broker or a session', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([scriptStep('check', 'run-checks'), agentStep('after')], [edge('check', 'after', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ASK: Which suite?');
    await h.engine.tick();
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'the slow one' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 1, 'suite failed');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['check', 'succeeded'], ['check', 'failed'], ['after', 'running']]);
    r.pending.push(restartEntry(r.history[1], 'fresh'));
    await h.store.runs.put(r);
    const asked = h.broker.requests.length;
    await h.engine.tick();
    r = await h.getRun(run.id);
    const again = r.history[3];
    assert.deepEqual([again.stepId, again.retry, again.continues, again.runner, again.session], [
      'check', { kind: 'fresh', of: 1, resumed: false }, { request: r.requests[0].id, resumed: false }, undefined, undefined,
    ]);
    assert.equal(h.broker.requests.length, asked, 'a script never asks the broker');
    assert.equal(h.workload.launched(run.id, 3)?.env?.WF_ANSWER, 'the slow one');
    assert.equal(h.scripts.calls.at(-1)?.source, 'run-checks');
  });

  test('U2.3, R2.C, R2.D, R2.T, R3.C: after a crash between the broker and the save, the saved lookup goes first, before a sibling that became due', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    const opens = h.at(600_000);
    h.broker.answers.set(`${run.id}/1`, { kind: 'none', reason: 'claude-work is out', retryAt: opens });
    const saved = await loseLookup(h, run.id, (request) => request.key.startsWith(`${run.id}/1/`));
    assert.deepEqual(saved.history.map((x) => x.stepId), ['split']);
    const [a, b] = saved.pending;
    assert.deepEqual([a.stepId, a.selection], ['a', { kind: 'waiting', notBefore: opens, reason: 'claude-work is out' }]);
    assert.equal(b.stepId, 'b');
    assert.ok(b.selection?.kind === 'asking');
    const reserved = b.selection.request;
    assert.match(reserved.key, new RegExp(`^${run.id}/1/[0-9a-f-]{36}$`), 'a key of its own while A waits');

    h.advance(600_000);
    const asked = h.broker.requests.length;
    await createEngine(h.deps).tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests[asked], reserved);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.index, x.status]), [['split', 0, 'succeeded'], ['b', 1, 'running'], ['a', 2, 'running']]);
    assert.deepEqual(r.history.slice(1).map((x) => x.runner?.assignmentId), ['asg-1', 'asg-2'], 'B gets the runner kept before the crash');
    assert.match(h.broker.requests[asked + 1].key, new RegExp(`^${run.id}/2/[0-9a-f-]{36}$`), 'A asks again under a new key');
    assert.deepEqual(h.broker.answeredKeys, [`${run.id}/1`, reserved.key, h.broker.requests[asked + 1].key], 'each key decided once');
    assert.deepEqual(h.workload.steps.map((s) => s.stepIndex), [1, 2], 'each starts once');
    assert.deepEqual(r.pending, []);
  });

  test('R1.C, R6.D: a crash before the tick saves anything reopens one fresh attempt per source, and its message once', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => {
      throw new Error('disk gone');
    };
    await quiet(() => failUsage(h, run.id, 0, { resetAt: h.at(3_600_000) }));
    h.store.runs.put = put;
    assert.equal((await h.getRun(run.id)).history[0].status, 'running', 'nothing of the tick was saved');
    assert.equal(h.broker.requests.length, 1, 'the fresh lookup was never sent');

    h.claude.failure = { kind: 'usage_limit', message: usageMessage };
    await createEngine(h.deps).tick();
    h.claude.failure = undefined;
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.status, x.retry]), [['failed', undefined], ['running', { kind: 'fresh', of: 0, resumed: false }]]);
    assert.deepEqual(r.pending, []);
    assert.deepEqual(h.workload.steps.map((s) => s.stepIndex), [0, 1]);
    assert.equal(r.current.artifacts.filter((x) => x.name === messageArtifactName(0, 'REVIEW')).length, 1);
  });

  test('R1.D, R5.C: a reloaded fresh attempt keeps its workflow answer and previous step, and its unsent prompt is built again', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('plan'), agentStep('build')], [edge('plan', 'build')]);
    const run = await h.start(wf, 'Ship the feature');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'Planned.');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ASK: Which database?');
    await h.engine.tick();
    const requestId = (await h.getRun(run.id)).requests[0].id;
    await h.engine.answer(requestId, { text: 'Postgres' });
    await h.engine.tick();
    await h.engine.pause(run.id);
    await failUsage(h, run.id, 2, { resetAt: h.at(3_600_000) });
    await h.store.runs.put(JSON.parse(JSON.stringify(await h.getRun(run.id))));
    const restarted = createEngine(h.deps);
    await restarted.resume(run.id);
    await restarted.tick();

    const r = await h.getRun(run.id);
    const fresh = r.history[3];
    assert.deepEqual([fresh.retry, fresh.from, fresh.continues], [{ kind: 'fresh', of: 2, resumed: false }, 1, { request: requestId, resumed: false }]);
    assert.equal(h.workload.launched(run.id, 3)?.env?.WF_ANSWER, 'Postgres');
    const composed = h.fsm.composed.at(-1)!;
    assert.deepEqual(composed.previous, { stepName: 'BUILD', messageArtifact: '1-build.md' }, 'the asking record, as for the continuation');
    assert.equal(composed.answer?.answer.text, 'Postgres');
    assert.equal(composed.resumed, false, 'the full prompt with the answer');
    const prompt = await h.promptOf(run.id, 3);
    assert.match(prompt, /Ship the feature/);
    assert.equal(prompt.split('Postgres').length - 1, 1, 'the answer once');
    assert.equal(prompt.split('do build').length - 1, 1, 'the task once');
  });

  test('R1.S: a retry whose source is missing, later, of another step or not ended, a wait whose source has no runner, or an answer that is a quota question, cannot launch', async () => {
    const cases: Array<[string, (r: Run) => void, RegExp]> = [
      ['missing', (r) => r.pending.push({ stepId: 'b', retry: { kind: 'fresh', stepIndex: 99 } }), /pending fresh retry does not name an ended attempt of step b/],
      ['forward', (r) => r.pending.push({ stepId: 'b', retry: { kind: 'fresh', stepIndex: r.history.length } }), /does not name an ended attempt/],
      ['other step', (r) => r.pending.push({ stepId: 'b', retry: { kind: 'fresh', stepIndex: 0 } }), /does not name an ended attempt of step b/],
      ['succeeded', (r) => r.pending.push({ stepId: 'a', retry: { kind: 'fresh', stepIndex: 0 } }), /pending fresh retry does not name an ended attempt of step a/],
      ['running', (r) => r.pending.push({ stepId: 'b', retry: { kind: 'wait', stepIndex: 1 } }), /pending wait retry does not name an ended attempt/],
      ['wait without a runner', (r) => {
        r.history[1].status = 'failed';
        delete r.history[1].runner;
        r.pending.push({ stepId: 'b', retry: { kind: 'wait', stepIndex: 1 } });
      }, /pending wait retry does not name an ended attempt of step b/],
      ['cyclic link', (r) => {
        r.history[1] = { ...r.history[1], status: 'failed', retry: { kind: 'fresh', of: 1, resumed: false } };
        r.pending.push({ stepId: 'b', retry: { kind: 'fresh', stepIndex: 1 } });
      }, /step 1 links to step 1, which is not an earlier record of the run/],
      ['quota answer', (r) => {
        r.requests.push({ id: 'q-quota', runId: r.id, stepIndex: 1, stepName: 'B', purpose: 'quota', title: 'Wait?', options: ['Wait', 'Switch now', 'Stop'], to: 'user', status: 'answered', createdAt: r.createdAt, answer: { option: 'Wait', text: '', by: 'user', at: r.createdAt } });
        r.pending.push({ stepId: 'b', answer: 'q-quota' });
      }, /pending answer q-quota is not an answered request/],
    ];
    for (const [name, seed, error] of cases) {
      const h = await quotaHarness();
      const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
      const run = await h.start(wf);
      await h.engine.tick();
      await h.finishCurrent(run.id, 0, 'A done.');
      await h.engine.tick();
      const r = await h.getRun(run.id);
      seed(r);
      await h.store.runs.put(r);
      const launched = h.workload.steps.length;
      const asked = h.broker.requests.length;
      await quiet(() => h.engine.tick());
      const after = await h.getRun(run.id);
      assert.equal(after.status, 'failed', name);
      assert.match(after.error ?? '', error, name);
      assert.equal(h.workload.steps.length, launched, `${name}: nothing launched`);
      assert.equal(h.broker.requests.length, asked, `${name}: no lookup sent`);
    }
  });

  test('a fresh attempt may run again a step whose exit 0 led to a fatal transition, with the full prompt', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('c')], [edge('a', 'b', on('PASS')), edge('a', 'c', on('FAIL'))]);
    const run = await h.start(wf);
    await h.engine.tick();
    h.claude.session = 'a-session';
    await quiet(async () => {
      await h.finishCurrent(run.id, 0, 'OUTCOME: MAYBE');
      await h.engine.tick();
    });
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    Object.assign(r, { status: 'running', pending: [restartEntry(r.history[0], 'fresh')] });
    delete r.error;
    delete r.failedStep;
    delete r.resumePoint;
    await h.store.runs.put(r);
    await h.engine.tick();
    const again = (await h.getRun(run.id)).history[1];
    assert.deepEqual([again.stepId, again.status, again.retry], ['a', 'running', { kind: 'fresh', of: 0, resumed: false }]);
    assert.equal(again.runner?.account, r.history[0].runner?.account, 'the same login, with nothing blocked');
    assert.equal(h.claude.resumes.length, 0, 'a fresh attempt never resumes, even on the same login');
    const prompt = await h.promptOf(run.id, 1);
    assert.match(prompt, /The previous attempt \(step 0\) succeeded but no edge matched its outcome\./);
    assert.doesNotMatch(prompt, /did not finish/);
  });

  test("a fresh attempt of a continuation also blocks what its asking attempt's chain ran out on, and keeps that chain's model", async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('build', { bindings: { model: 'builder' } })], [], 'build', [{ name: 'builder', type: 'model', default: 'opus' }]);
    const run = await h.start(wf);
    await h.engine.tick();
    const workReset = h.at(3_600_000);
    await failUsage(h, run.id, 0, { resetAt: workReset });
    await h.finishCurrent(run.id, 0, 'ASK: Which database?\nVARS: {"builder":"fable"}');
    await h.engine.tick();
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'Postgres' });
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.runner?.account, x.retry?.of, x.continues?.resumed]), [['claude-work', undefined, undefined], ['claude-personal', 0, undefined], ['claude-personal', undefined, false]]);
    const personalReset = h.at(7_200_000);
    await failUsage(h, run.id, 2, { resetAt: personalReset });
    r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.at(-1), {
      key: `${run.id}/3`, model: 'opus',
      blocked: [{ account: 'claude-personal', until: personalReset }, { account: 'claude-work', until: workReset }],
    }, 'the first dispatch resolved opus, before the step rebound it');
    assert.deepEqual([r.history[3].runner?.model, r.history[3].continues], ['gpt-6-astra', { request: r.requests[0].id, resumed: false }]);
  });

  test('a request raised in a tick is announced once a saved lookup saves it, even when Rails dies before the tick ends', async () => {
    const h = await quotaHarness({ onRequest: 'notify-me' });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), agentStep('c'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('b', 'c'), edge('a', 'join'), edge('c', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'ASK: Which colour?');
    await h.finishAt(run.id, 2, 0, 'B done.');
    const put = h.store.runs.put.bind(h.store.runs);
    h.broker.afterDecide = () => {
      h.broker.afterDecide = undefined;
      h.store.runs.put = async () => {
        throw new Error('rails died');
      };
      throw new Error('rails died before it read the answer');
    };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    const stored = await h.getRun(run.id);
    const [request] = stored.requests;
    assert.deepEqual([stored.status, request.status, stored.pending.map((p) => [p.stepId, p.selection?.kind])], ['running', 'open', [['c', 'asking']]]);
    assert.deepEqual(h.notified.map((n) => [n.env.WF_REQUEST_ID, n.stored?.requests.length]), [[request.id, 1]], 'announced after the save that holds it');
    await createEngine(h.deps).tick();
    assert.equal(h.notified.length, 1, 'not announced again after the restart');
    assert.equal((await h.getRun(run.id)).history[3].stepId, 'c');
  });

  test('R1.T: an entry waiting on its selection gives its slot to a sibling', async () => {
    const h = await quotaHarness({ maxParallel: 1 });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    h.broker.answers.set(`${run.id}/1`, { kind: 'none', reason: 'out for now', retryAt: h.at(600_000) });
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['split', 'succeeded'], ['b', 'running']]);
    assert.deepEqual(r.pending.map((p) => [p.stepId, p.selection?.kind]), [['a', 'waiting']]);
    assert.equal(r.status, 'running');
  });

  test('R2.S, R25-F7 P3: a runner that answers another key, leaves its pin or runs on a login blocked when it was assigned fails the run visibly; only the blocked login keeps a recovery point; one assigned after the block ends runs', async () => {
    const cases = ['excluded', 'wrong key', 'wrong pin', 'after the block'] as const;
    for (const name of cases) {
      const h = await quotaHarness();
      const wf = await h.addWorkflow([agentStep('review')], []);
      const run = await h.start(wf);
      await h.engine.tick();
      const reset = h.at(3_600_000);
      if (name === 'wrong pin') {
        await choose(h, run.id, 0, 'wait', { resetAt: h.at(0) });
        const decide = h.broker.decide.bind(h.broker);
        h.broker.decide = (request) => decide({ ...request, pin: { harness: 'claude', account: 'claude-personal' } });
        await quiet(() => h.engine.tick());
      } else {
        const decide = h.broker.decide.bind(h.broker);
        h.broker.decide = (request) => {
          const answer = decide({ ...request, blocked: undefined });
          if (answer.kind !== 'runner') return answer;
          if (name === 'wrong key') answer.runner.key = `${run.id}/0`;
          if (name === 'after the block') answer.runner.assignedAt = reset;
          return answer;
        };
        await quiet(() => failUsage(h, run.id, 0, { resetAt: reset }));
      }
      const r = await h.getRun(run.id);
      if (name === 'after the block') {
        assert.deepEqual([r.status, r.history[1].runner?.account], ['running', 'claude-work'], name);
        continue;
      }
      assert.equal(r.status, 'failed', name);
      assert.match(r.error ?? '', /broker gave step "REVIEW" a runner that does not fit its request: /, name);
      const why = { excluded: /claude-work is blocked until/, 'wrong key': /it answers key/, 'wrong pin': /not the pinned claude with claude-work/ }[name];
      assert.match(r.error ?? '', why, name);
      assert.equal(h.workload.steps.length, 1, `${name}: nothing launched`);
      assert.ok(h.broker.reports.some((x) => x.assignmentId === 'asg-2' && x.report.status === 'failed'), `${name}: the refused assignment is closed`);
      if (name !== 'excluded') {
        assert.equal(r.resumePoint, null, `${name}: only a login the request blocked keeps a recovery point`);
        continue;
      }
      const sent = h.broker.requests.at(-1)!;
      const [kept, ...more] = r.resumePoint?.pending ?? [];
      const saved = kept?.selection?.kind === 'asking' ? kept.selection.request : undefined;
      assert.deepEqual(
        [r.resumePoint?.joins, r.resumePoint?.reopen, more, kept?.stepId, kept?.retry, saved?.key.replace(/[0-9a-f-]{36}$/, '<uuid>'), { ...saved, key: sent.key }],
        [{}, [], [], 'review', { kind: 'fresh', stepIndex: 0 }, `${sent.key}/<uuid>`, sent],
        `${name}: the blocked login keeps a recovery point that sends the same request again under a new key`,
      );
    }
  });

  test('R2.W: a dispatch held at the broker reserves its index for its entry alone; a concurrent tick and Pause do not wait for it, and Resume sends the same request', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const requestRunner = h.broker.requestRunner.bind(h.broker);
    h.broker.requestRunner = async (request) => {
      entered();
      await gate;
      return requestRunner(request);
    };
    const first = h.engine.tick();
    await inside;
    const stored = await h.getRun(run.id);
    assert.deepEqual(stored.pending.map((p) => p.selection), [{ kind: 'asking', request: { key: `${run.id}/0`, model: 'opus' }, context: stored.current }]);
    await h.engine.tick();
    await h.engine.pause(run.id);
    release();
    await first;
    let r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.map((x) => x.key), [`${run.id}/0`]);
    const [asked] = stored.pending;
    assert.deepEqual([r.history.length, r.pauseRequested, r.pending], [0, true, [{ ...asked, selection: { ...asked.selection, assignmentId: 'asg-1' } }]], 'nothing starts after Pause, and the entry keeps which runner it got');
    await h.engine.resume(run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history.length, r.history[0].runner?.assignmentId, r.pending], [1, 'asg-1', []]);
    assert.deepEqual(h.broker.answeredKeys, [`${run.id}/0`], 'decided once');
  });

  test('R2.P: after a restart, Pause holds a saved lookup unsent and Resume sends it first, unchanged; Cancel discards it', async () => {
    async function savedLookup(h: QuotaHarness): Promise<{ run: Run; reserved: RunnerRequest }> {
      const wf = await h.addWorkflow([agentStep('review')], []);
      const started = await h.start(wf);
      const saved = await loseLookup(h, started.id);
      const [entry] = saved.pending;
      assert.ok(entry?.selection?.kind === 'asking');
      return { run: saved, reserved: entry.selection.request };
    }

    const h = await quotaHarness();
    const { run, reserved } = await savedLookup(h);
    const asked = h.broker.requests.length;
    const restarted = createEngine(h.deps);
    await restarted.pause(run.id);
    await restarted.tick();
    await restarted.tick();
    let r = await h.getRun(run.id);
    assert.equal(h.broker.requests.length, asked, 'no lookup while paused');
    assert.deepEqual([r.status, r.history, h.workload.steps], ['paused', [], []]);
    assert.deepEqual(r.pending.map((p) => p.selection), [{ kind: 'asking', request: reserved, context: run.current }], 'the saved lookup is kept as it was');

    await restarted.resume(run.id);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.slice(asked), [reserved], 'the saved lookup goes first, with its key and body');
    assert.deepEqual(h.broker.answeredKeys, [reserved.key], 'decided once');
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status, x.runner?.assignmentId]), [['review', 'running', 'asg-1']], 'one record, on the kept runner');
    assert.deepEqual(h.workload.steps.map((s) => s.stepIndex), [0], 'one launch');
    assert.deepEqual(r.pending, []);

    const c = await quotaHarness();
    const cancelled = await savedLookup(c);
    const before = c.broker.requests.length;
    const again = createEngine(c.deps);
    await again.cancel(cancelled.run.id);
    await again.tick();
    const rc = await c.getRun(cancelled.run.id);
    assert.deepEqual([rc.status, rc.pending, rc.history], ['cancelled', [], []]);
    assert.equal(c.broker.requests.length, before, 'no lookup after Cancel');
    assert.deepEqual(c.workload.steps, []);
  });

  test('R2.D: a saved lookup replays with the model it asked for after a sibling rebinds that model to one the catalog lacks', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('tweak', 'true'), agentStep('review', { bindings: { model: 'reviewer' } }), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'tweak'), edge('split', 'review'), edge('tweak', 'join'), edge('review', 'join'), edge('join', 'done')],
      'split',
      [{ name: 'reviewer', type: 'model', default: 'opus' }],
    );
    const run = await h.start(wf);
    const saved = await loseLookup(h, run.id);
    assert.deepEqual(saved.history.map((x) => [x.stepId, x.status]), [['split', 'succeeded'], ['tweak', 'running']]);
    const entry = saved.pending.find((p) => p.stepId === 'review');
    assert.ok(entry?.selection?.kind === 'asking');
    const reserved = entry.selection.request;
    assert.equal(reserved.model, 'opus');

    await h.finishAt(run.id, 1, 0, 'VARS: {"reviewer":"no-such-model"}');
    const asked = h.broker.requests.length;
    await createEngine(h.deps).tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'running', r.error);
    assert.equal(r.current.vars.reviewer, 'no-such-model', 'the sibling did rebind it');
    assert.deepEqual(h.broker.requests.slice(asked), [reserved]);
    assert.deepEqual(r.history.slice(2).map((x) => [x.stepId, x.status, x.runner?.model]), [['review', 'running', 'opus']]);
    assert.deepEqual(h.workload.steps.map((s) => s.stepIndex), [1, 2], 'each starts once');
  });

  test('R2.L, R3.S: a first lookup asks under its index key; a past timed refusal waits in place and asks under a new key on the next tick', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'claude-work is out', retryAt: h.at(-60_000) });
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.map((x) => x.key), [`${run.id}/0`], 'one lookup in the tick, under the index key');
    assert.deepEqual([r.status, r.history.length, r.pending[0].selection], ['running', 0, { kind: 'waiting', notBefore: h.at(-60_000), reason: 'claude-work is out' }]);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.match(h.broker.requests[1].key, new RegExp(`^${run.id}/0/[0-9a-f-]{36}$`));
    assert.deepEqual([r.history.length, r.history[0].status, r.history[0].runner?.account, r.pending], [1, 'running', 'claude-work', []]);
  });

  test('R3.S: a saved lookup whose kept answer is a refusal that has passed waits in place and asks under a new key on the next tick', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'claude-work is out', retryAt: h.at(60_000) });
    await loseLookup(h, run.id);
    h.advance(120_000);
    const restarted = createEngine(h.deps);
    await restarted.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.map((x) => x.key), [`${run.id}/0`, `${run.id}/0`], 'the replay only, in this tick');
    assert.deepEqual([r.history.length, r.pending[0].selection?.kind], [0, 'waiting']);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.match(h.broker.requests[2].key, new RegExp(`^${run.id}/0/[0-9a-f-]{36}$`));
    assert.equal(r.history[0].status, 'running');
  });

  test('R3.D: a timed refusal that keeps coming back spends no step, report or slot, and asks once per tick when due', async () => {
    const h = await quotaHarness({ maxStepsPerRun: 1 });
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    const refusal = refuseFor(h, 60_000);
    await h.engine.tick();
    for (let i = 0; i < 4; i++) {
      h.advance(60_000);
      await h.engine.tick();
      await h.engine.tick();
    }
    const r = await h.getRun(run.id);
    assert.equal(h.broker.requests.length, 5, 'the first lookup and one per due tick');
    assert.deepEqual([r.status, r.history.length, h.broker.reports.length, h.workload.steps.length], ['running', 0, 0, 0]);
    refusal.on = false;
    h.advance(60_000);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[0].status, 'running', 'the step budget is still there');
  });

  test('R3.T: waits that end together each ask once, under their own keys, and each gets its own record', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    const opens = h.at(300_000);
    const refusal = refuseFor(h, 300_000);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).pending.map((p) => p.selection?.kind === 'waiting' && p.selection.notBefore), [opens, opens]);
    refusal.on = false;
    h.advance(300_000);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    const keys = h.broker.requests.slice(2).map((x) => x.key);
    assert.equal(new Set(keys).size, 2);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.index]), [['split', 0], ['a', 1], ['b', 2]]);
    assert.notEqual(r.history[1].runner?.assignmentId, r.history[2].runner?.assignmentId);
  });

  test('R3.P, R3.W: a paused wait keeps its deadline through Resume, Cancel stops it for good, and Resume racing ticks starts it once', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    const opens = h.at(300_000);
    const refusal = refuseFor(h, 300_000);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'paused');
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal(h.broker.requests.length, 1, 'Resume does not end the wait early');
    await h.engine.pause(run.id);
    refusal.on = false;
    h.advance(300_000);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.pending[0].selection], ['paused', { kind: 'waiting', notBefore: opens, reason: 'every login is out' }]);
    await Promise.all([h.engine.resume(run.id), h.engine.tick(), h.engine.tick()]);
    await h.engine.tick();
    await createEngine(h.deps).tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history.length, h.workload.steps.length], [1, 1]);

    const other = await h.start(wf);
    const again = refuseFor(h, 300_000);
    await h.engine.tick();
    await h.engine.cancel(other.id);
    again.on = false;
    h.advance(300_000);
    await createEngine(h.deps).tick();
    const cancelled = await h.getRun(other.id);
    assert.deepEqual([cancelled.status, cancelled.pending, cancelled.history.length], ['cancelled', [], 0]);
  });

  test('R4.C, R4.W: siblings stopped together each launch a fresh attempt on their own assignment, saved before it runs', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    const seen: Run[] = [];
    const { launch } = h.workload;
    h.workload.launch = async (ref, plan) => {
      seen.push((await h.store.runs.get(plan.runId))!);
      return launch(ref, plan);
    };
    await h.finishAt(run.id, 1, 1);
    await failUsage(h, run.id, 2, { resetAt: h.at(3_600_000) });
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(3).map((x) => [x.stepId, x.retry, x.runner?.account]), [
      ['a', { kind: 'fresh', of: 1, resumed: false }, 'claude-personal'],
      ['b', { kind: 'fresh', of: 2, resumed: false }, 'claude-personal'],
    ]);
    assert.deepEqual(h.broker.requests.slice(2).map((x) => x.key), [`${run.id}/3`, `${run.id}/4`]);
    assert.notEqual(r.history[3].runner?.assignmentId, r.history[4].runner?.assignmentId);
    assert.deepEqual(seen.map((s) => [s.history.length, s.history.at(-1)?.status, s.pending.length]), [[4, 'running', 1], [5, 'running', 0]], 'each launch saved first, its entry consumed');
  });

  test('R5.W, R5.D: two answered branches stopped together keep their own answers, each given once in a full prompt', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'ASK: Colour for A?');
    await h.finishAt(run.id, 2, 0, 'ASK: Colour for B?');
    await h.engine.tick();
    const [qa, qb] = (await h.getRun(run.id)).requests;
    await h.engine.answer(qa.id, { text: 'amber' });
    await h.engine.answer(qb.id, { text: 'blue' });
    await h.engine.tick();
    await h.finishAt(run.id, 3, 1);
    await failUsage(h, run.id, 4, { resetAt: h.at(3_600_000) });
    const r = await h.getRun(run.id);
    const answers = r.history.slice(5).map((x) => [x.stepId, continuedRequest(x), h.workload.launched(run.id, x.index)?.env?.WF_ANSWER]);
    assert.deepEqual(answers, [['a', qa.id, 'amber'], ['b', qb.id, 'blue']]);
    for (const [index, answer, other] of [[5, 'amber', 'blue'], [6, 'blue', 'amber']] as const) {
      const prompt = await h.promptOf(run.id, index);
      assert.equal(prompt.split(`Answer: ${answer}`).length - 1, 1, `step ${index} has its answer once`);
      assert.doesNotMatch(prompt, new RegExp(`Answer: ${other}`));
    }
  });

  test("R5.L: an entry without from names the step before the chain's first attempt, through every retry link", async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('x'), agentStep('r')], [edge('x', 'r')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'X done.');
    await h.engine.tick();
    const stored = await h.getRun(run.id);
    delete stored.history[1].from;
    await h.store.runs.put(stored);
    await failUsage(h, run.id, 1, { resetAt: h.at(1_000) });
    await failUsage(h, run.id, 2, { resetAt: h.at(1_000) });
    h.advance(2_000);
    await failUsage(h, run.id, 3, { resetAt: h.at(3_600_000) });
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.from, x.retry?.of]), [['x', undefined, undefined], ['r', undefined, undefined], ['r', undefined, 1], ['r', undefined, 2], ['r', undefined, 3]]);
    assert.deepEqual(h.fsm.composed.at(-1)?.previous, { stepName: 'X', messageArtifact: '0-x.md' });
  });

  test('R6.P, R6.S: a stale exit file cannot finish a fresh attempt, and after Cancel the source keeps its log, prompt and message', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'log.txt'), 'the first attempt log');
    await h.engine.pause(run.id);
    await failUsage(h, run.id, 0, { resetAt: h.at(3_600_000), output: 'half a review' });
    await writeFile(path.join(h.store.stepDir(run.id, 1), 'exit'), '0\n');
    await h.engine.resume(run.id);
    await h.engine.tick();
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[1].status, 'running', 'the leftover exit was removed before the launch');
    await h.engine.cancel(run.id);
    assert.equal(await h.engine.stepLog(run.id, 0), 'the first attempt log');
    assert.match(await h.engine.stepPrompt(run.id, 0), /do review/);
    assert.equal(await h.engine.artifact(run.id, messageArtifactName(0, 'REVIEW')), 'half a review');
  });

  test("a late Switch blocks the source's login for one lookup although its reset passed; the recheck lets it run there", async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow([agentStep('review')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await failUsage(h, run.id, 0, { resetAt: h.at(1_000) });
    h.advance(60_000);
    h.broker.outUntil.set('claude-personal', h.at(120_000)).set('chatgpt', h.at(120_000));
    await h.engine.resume(run.id);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests[1].blocked, [{ account: 'claude-work', until: h.at(300_000) }]);
    assert.equal(r.pending[0].selection?.kind === 'waiting' && r.pending[0].selection.notBefore, h.at(120_000));
    h.advance(120_000);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(h.broker.requests[2].blocked, undefined, 'the passed reset blocks nothing on a recheck');
    assert.equal(r.history[1].runner?.account, 'claude-work');
  });

  test('I7-2: a step with an error edge that no login can run for now takes the edge at once; a Wait the owner chose still waits', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [agentStep('second', { model: 'fable' }), agentStep('settle')],
      [edge('second', 'settle'), { ...edge('second', 'settle', onError), id: 'second->settle:error' }],
    );
    let run = await h.start(wf);
    h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'every login for fable is out', retryAt: h.at(5 * 86_400_000) });
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual(
      [r.status, r.history.map((x) => [x.stepId, x.status, x.error]), r.pending],
      ['running', [['second', 'failed', 'no runner: every login for fable is out'], ['settle', 'running', undefined]], []],
    );
    assert.equal(r.requests.length, 0);

    run = await h.start(wf);
    await h.engine.tick();
    h.claude.session = 'second-session';
    await choose(h, run.id, 0, 'wait', { resetAt: h.at(3_600_000) });
    h.advance(3_600_000);
    const later = h.at(600_000);
    h.broker.outUntil.set('claude-work', later);
    await h.engine.tick();
    r = await h.getRun(run.id);
    const [waiting] = r.pending;
    assert.deepEqual([r.status, r.history.length, waiting.retry], ['running', 1, { kind: 'wait', stepIndex: 0 }]);
    assert.equal(waiting.selection?.kind === 'waiting' && waiting.selection.notBefore, later, 'the broker said the login is still out');
  });

  test('I7-3: Switch now with no other login or fallback free waits for the same login, then resumes the session there; a fresh attempt elsewhere starts fresh', async () => {
    const h = await quotaHarness({ quotaAskAfterMs: 0 });
    const run = await h.start(await h.addWorkflow([agentStep('settle', { model: 'fable' })], []));
    await h.engine.tick();
    h.claude.session = 'settle-session';
    const reset = h.at(3_600_000);
    h.broker.outUntil.set('claude-personal', h.at(7_200_000)).set('chatgpt', h.at(86_400_000));
    await failUsage(h, run.id, 0, { resetAt: reset });
    let r = await h.getRun(run.id);
    await h.engine.answer(r.requests[0].id, { option: 'Switch now', text: '' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history.length, r.pending[0].selection?.kind === 'waiting' && r.pending[0].selection.notBefore], [1, reset], 'nothing else can run it before the reset');
    h.advance(3_600_000);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[1].runner?.account, r.history[1].runner?.model, r.history[1].retry], ['claude-work', 'fable', { kind: 'fresh', of: 0, resumed: true }]);
    assert.equal(h.claude.resumes.at(-1)?.session, 'settle-session');

    h.claude.session = 'second-session';
    h.broker.outUntil.delete('claude-personal');
    await failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) });
    r = await h.getRun(run.id);
    await h.engine.answer(r.requests.at(-1)!.id, { option: 'Switch now', text: '' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[2].runner?.account, r.history[2].retry], ['claude-personal', { kind: 'fresh', of: 1, resumed: false }], 'another login starts fresh');
    assert.doesNotMatch(h.workload.launched(run.id, 2)?.command ?? '', /--resume/);
  });

  test('R8-1: Switch now on a step with an error edge waits for the same login when nothing else is free, then resumes the session there; an unattended fresh attempt still takes the edge', async () => {
    const h = await quotaHarness({ quotaAskAfterMs: 0 });
    const wf = await h.addWorkflow(
      [agentStep('second', { model: 'fable' }), agentStep('settle')],
      [edge('second', 'settle'), { ...edge('second', 'settle', onError), id: 'second->settle:error' }],
    );
    let run = await h.start(wf);
    await h.engine.tick();
    h.claude.session = 'second-session';
    const reset = h.at(3_600_000);
    h.broker.outUntil.set('claude-personal', h.at(7_200_000)).set('chatgpt', h.at(86_400_000));
    await failUsage(h, run.id, 0, { resetAt: reset });
    let r = await h.getRun(run.id);
    await h.engine.answer(r.requests[0].id, { option: 'Switch now', text: '' });
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(
      [r.status, r.history.length, r.pending.map((p) => [p.retry, p.selection?.kind === 'waiting' && p.selection.notBefore])],
      ['running', 1, [[{ kind: 'fresh', stepIndex: 0 }, reset]]],
      'the owner chose to keep the step going, so it waits for the reset and does not take the error edge',
    );
    h.advance(3_600_000);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(
      [r.history.map((x) => x.stepId), r.history[1].runner?.account, r.history[1].runner?.model, r.history[1].retry],
      [['second', 'second'], 'claude-work', 'fable', { kind: 'fresh', of: 0, resumed: true }],
    );
    assert.equal(h.claude.resumes.at(-1)?.session, 'second-session');

    h.config.quotaAskAfterMs = 600_000;
    run = await h.start(wf);
    await h.engine.tick();
    await quiet(() => failUsage(h, run.id, 0, { resetAt: h.at(3_600_000) }));
    r = await h.getRun(run.id);
    assert.deepEqual(
      [r.requests.length, r.pending, r.history.map((x) => [x.stepId, x.status, x.retry])],
      [0, [], [['second', 'failed', undefined], ['second', 'failed', { kind: 'fresh', of: 0, resumed: false }], ['settle', 'running', undefined]]],
      'a short session asks nothing, and its fresh attempt takes the error edge when nothing can run it now',
    );
    assert.match(r.history[1].error ?? '', /^no runner: /);

    run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await h.finishAt(run.id, 0, 1, 'Stopped.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    r.pending = [restartEntry(r.history[0], 'fresh')];
    await h.store.runs.put(r);
    refuseFor(h, 3_600_000);
    await h.engine.resume(run.id);
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(
      [r.history.map((x) => [x.stepId, x.status, x.retry]), r.pending.map((p) => p.stepId)],
      [[['second', 'failed', undefined], ['second', 'failed', { kind: 'fresh', of: 0, resumed: false }]], ['settle']],
      'a fresh restart of an ordinary failure (a stopped sibling on Resume) is no quota choice, so it takes the edge too',
    );
  });

  test('I7-4: a long session whose retry the step limit stopped asks the quota question on Resume once the limit is raised; an answered Switch now is not asked again', async () => {
    let h = await quotaHarness({ maxStepsPerRun: 1, quotaAskAfterMs: 0 });
    let run = await h.start(await h.addWorkflow([agentStep('review')], []));
    await h.engine.tick();
    h.claude.session = 'review-session';
    await quiet(() => failUsage(h, run.id, 0, { resetAt: h.at(3_600_000) }));
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.requests.length, r.resumePoint?.pending], ['failed', 0, [{ stepId: 'review', retry: { kind: 'fresh', stepIndex: 0 } }]]);
    assert.match(r.error ?? '', /Retry stopped: step limit reached\.$/);
    h.config.maxStepsPerRun = 2;
    r = await h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt });
    assert.deepEqual([r.status, r.pending, r.requests.map((q) => [q.purpose, q.status, q.stepIndex])], ['waiting', [], [['quota', 'open', 0]]]);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history.length, 1, 'nothing runs before the answer');
    await h.engine.answer(r.requests[0].id, { option: 'Wait', text: '' });
    assert.deepEqual((await h.getRun(run.id)).pending.map((p) => p.retry), [{ kind: 'wait', stepIndex: 0 }]);

    h = await quotaHarness({ quotaAskAfterMs: 0 });
    run = await h.start(await h.addWorkflow([gateway('split', 'split'), agentStep('a'), agentStep('b')], [edge('split', 'a'), edge('split', 'b')], 'split'));
    await h.engine.tick();
    await quiet(() => failUsage(h, run.id, 1, { resetAt: h.at(3_600_000) }));
    await h.engine.pause(run.id);
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { option: 'Switch now', text: '' });
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint?.pending.map((p) => p.retry)], ['failed', [{ kind: 'fresh', stepIndex: 2 }, { kind: 'fresh', stepIndex: 1 }]]);
    r = await h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt });
    assert.deepEqual([r.status, r.pending.length, r.requests.filter((q) => q.status === 'open')], ['running', 2, []], 'the Switch now answer stands');
  });

  test('I7-5, C, S, L: a lookup lost in a restart is sent again with the context it was decided with; a sibling that rebinds the model later changes neither the launch nor its quota retry', async () => {
    const h = await quotaHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('sibling', 'true'), agentStep('review', { bindings: { model: 'reviewer' } })],
      [edge('split', 'sibling'), edge('split', 'review')],
      'split',
      [{ name: 'reviewer', type: 'model', default: 'opus' }],
    );
    let run = await h.start(wf);
    const lost = await loseLookup(h, run.id);
    const [entry] = lost.pending;
    assert.deepEqual([entry.selection?.kind, entry.selection?.kind === 'asking' && entry.selection.context?.vars.reviewer], ['asking', 'opus']);
    await h.finishAt(run.id, 1, 0, 'VARS: {"reviewer":"fable"}');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual([r.current.vars.reviewer, r.history[2].runner?.model, r.history[2].context.vars.reviewer], ['fable', 'opus', 'opus']);
    await failUsage(h, run.id, 2, { resetAt: h.at(3_600_000) });
    r = await h.getRun(run.id);
    assert.deepEqual([h.broker.requests.at(-1)?.model, r.history[3].runner?.model, r.history[3].retry], ['opus', 'opus', { kind: 'fresh', of: 2, resumed: false }]);

    run = await h.start(wf);
    const old = await loseLookup(h, run.id);
    const selection = old.pending[0].selection;
    if (selection?.kind === 'asking') delete selection.context;
    h.store.runs.items.set(run.id, old);
    await h.finishAt(run.id, 1, 0, 'VARS: {"reviewer":"no-such-model"}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'running', r.error);
    assert.deepEqual(
      [r.history[2].stepId, r.history[2].runner?.model, r.history[2].context.vars.reviewer], ['review', 'opus', 'no-such-model'],
      'a lookup saved without its context replays with the run context, and still with the model it asked for',
    );
  });

  test('I7-1: a Wait the owner chose survives a broker that is down at the reset; Resume resumes the session on the same login', async () => {
    const h = await quotaHarness();
    const run = await h.start(await h.addWorkflow([agentStep('settle', { model: 'fable' })], []));
    await h.engine.tick();
    h.claude.session = 'settle-session';
    await choose(h, run.id, 0, 'wait', { resetAt: h.at(3_600_000) });
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).pending[0].selection?.kind, 'waiting');
    h.advance(3_600_000);
    h.broker.down = new Error('broker: request for runner failed: fetch failed');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint?.pending.map((p) => p.retry)], ['failed', [{ kind: 'wait', stepIndex: 0 }]]);
    h.broker.down = undefined;
    await h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[1].retry, r.history[1].runner?.account, r.history[1].runner?.model], [{ kind: 'wait', of: 0, resumed: true }, 'claude-work', 'fable']);
  });

  test('U2.3: a permanent none, a refusal (400) and a broker that cannot be reached stay distinct, and none of them waits', async () => {
    const outcomes: string[] = [];
    for (const kind of ['none', '400', 'down'] as const) {
      const h = await quotaHarness();
      const wf = await h.addWorkflow([agentStep('review')], []);
      const run = await h.start(wf);
      if (kind === 'none') h.broker.answers.set(`${run.id}/0`, { kind: 'none', reason: 'no login runs opus' });
      const thrown = { '400': new BrokerRequestError('Invalid runner request: unknown model', ['unknown model']), down: new Error(`broker: request for runner ${run.id}/0 failed: fetch failed (ECONNREFUSED)`) };
      if (kind !== 'none') {
        h.broker.requestRunner = async () => {
          throw thrown[kind];
        };
      }
      await quiet(() => h.engine.tick());
      const r = await h.getRun(run.id);
      assert.deepEqual([r.status, r.pending], ['failed', []], kind);
      outcomes.push((r.error ?? '').replace(run.id, '<run>'));
    }
    assert.deepEqual(outcomes, [
      'no runner: no login runs opus',
      'broker refused step "REVIEW": Invalid runner request: unknown model',
      'broker: request for runner <run>/0 failed: fetch failed (ECONNREFUSED)',
    ]);
  });
});

describe('engine pending list and from (round 10)', () => {
  test('a new run has one pending entry for the initial step; its record has no from; the next record remembers it', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    assert.deepEqual(run.pending, [{ stepId: 'a' }]);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal('from' in r.history[0], false);
    assert.deepEqual(r.pending, []);
    await h.finishCurrent(run.id, 0, 'A did it.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history[1].from, 0);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'A');
    assert.match(await h.promptOf(run.id, 1), /A/);
  });

  test("a continuation's record has from = the asking record, which is its previous step", async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'A did it.');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    const id = (await h.getRun(run.id)).requests[0].id;
    await h.engine.answer(id, { text: 'yes' });
    assert.deepEqual((await h.getRun(run.id)).pending, [{ stepId: 'b', from: 1, answer: id }]);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[2].from, 1);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'B');
  });

  test('a paused run saved before round 10 with pendingStepId reads as one pending entry and dispatches it on resume', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    const { pending: _pending, joins: _joins, ...rest } = await h.getRun(run.id);
    const saved = { ...rest, status: 'paused', pauseRequested: true, pendingStepId: 'a', pendingAnswer: null };
    const migrated = await migrateRun(saved, h.store.artifactsDir(run.id));
    assert.deepEqual([migrated.pending, migrated.joins], [[{ stepId: 'a' }], {}]);
    await h.store.runs.put(migrated);
    await h.engine.resume(run.id);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['a', 'running']]);
    assert.deepEqual(h.broker.requests.map((x) => x.key), [`${run.id}/0`], 'an entry saved without a selection asks under the index key');
  });

  test('an entry saved before round 10 has no from: the previous step is the last finished record', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'A did it.');
    await h.engine.tick();
    // As migrated from a run saved before round 10: the entry has no from, the record no from either.
    const stored = await h.getRun(run.id);
    stored.history[1].status = 'succeeded';
    stored.history[1].messageArtifact = stored.history[0].messageArtifact;
    stored.history.pop();
    stored.pending = [{ stepId: 'b' }];
    await h.store.runs.put(stored);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal('from' in r.history[1], false);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'A');
  });
});

describe('engine gateways, one step at a time (round 10)', () => {
  /** plan -> split -> a, b -> join -> solve. */
  async function teamSolve(h: Harness, edges: Edge[] = [edge('a', 'join'), edge('b', 'join')]) {
    return h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), codexStep('b'), gateway('join', 'join'), agentStep('solve')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), ...edges, edge('join', 'solve')],
    );
  }

  test('a split leaves a gateway record, queues every branch in edge order, and each branch names the step before the split', async () => {
    const h = await harness({ maxParallel: 1 });
    const run = await h.start(await teamSolve(h));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'The plan.');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    const split = r.history[1];
    assert.deepEqual(
      [split.kind, split.status, split.exitCode, split.from, split.runner, split.prompt, split.startedAt === split.finishedAt],
      ['split', 'succeeded', 0, 0, undefined, undefined, true],
    );
    assert.equal(h.workload.launched(run.id, 1), undefined, 'a gateway opens no window');
    assert.equal(h.broker.requests.length, 2, 'a gateway never asks the broker');
    // One step at a time: A runs, B waits.
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status, x.from]), [['plan', 'succeeded', undefined], ['split', 'succeeded', 0], ['a', 'running', 1]]);
    assert.deepEqual(r.pending, [{ stepId: 'b', from: 1 }]);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'PLAN');
    await rejectsWithStatus(h.engine.stepPrompt(run.id, 1), 404);
    assert.equal(await h.engine.stepLog(run.id, 1), '');

    await h.finishAt(run.id, 2, 0, 'Idea A.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.joins, { join: { 'a->join:always': 2 } }, 'the join has one arrival');
    assert.equal(r.history[3].stepId, 'b');
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'PLAN');
    assert.ok(!r.pending.some((p) => p.stepId === 'join' || p.stepId === 'solve'));
  });

  test('a join fires once every branch arrived: its record, its message in incoming-edge order, and the step after it', async () => {
    const h = await harness({ maxParallel: 1 });
    // B's edge comes first among the join's incoming edges, so its message comes first.
    const run = await h.start(await teamSolve(h, [edge('b', 'join'), edge('a', 'join')]));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'The plan.');
    await h.engine.tick();
    await h.finishAt(run.id, 2, 0, 'Idea A.\nOUTCOME: bold');
    await h.engine.tick();
    await h.finishAt(run.id, 3, 0, 'Idea B.');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    const join = r.history[4];
    assert.deepEqual([join.kind, join.status, join.from, join.joined, join.messageArtifact], ['join', 'succeeded', 3, [3, 2], '4-join.md']);
    assert.deepEqual(r.joins, {});
    const message = await readFile(path.join(h.store.artifactsDir(run.id), '4-join.md'), 'utf8');
    assert.equal(message, '## B (#3, outcome none)\n\nIdea B.\n\n## A (#2, outcome bold)\n\nIdea A.\nOUTCOME: bold\n');
    assert.deepEqual(r.history[5].stepId, 'solve');
    assert.equal(r.history[5].from, 4);
    const input = h.fsm.composed.at(-1);
    assert.deepEqual(input?.previous, { stepName: 'Join', messageArtifact: '4-join.md' });
    assert.deepEqual(input?.context.artifacts.map((a) => [a.name, a.producedBy.stepIndex]), [
      ['0-plan.md', 0], ['2-a.md', 2], ['3-b.md', 3], ['4-join.md', 4],
    ]);
  });

  test('a branch that reached the join by an error edge without a message has an empty body under its heading', async () => {
    const h = await harness({ maxParallel: 1 });
    const run = await h.start(await teamSolve(h, [edge('a', 'join', onError), edge('b', 'join')]));
    await h.engine.tick();
    h.broker.answers.set(`${run.id}/2`, { kind: 'none', reason: 'no room' });
    await h.finishAt(run.id, 0, 0, 'The plan.');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['plan', 'succeeded'], ['split', 'succeeded'], ['a', 'failed'], ['b', 'running']]);
    await h.finishAt(run.id, 3, 0, 'Idea B.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    const message = await readFile(path.join(h.store.artifactsDir(run.id), '4-join.md'), 'utf8');
    assert.equal(message, '## A (#2, outcome none)\n\n\n\n## B (#3, outcome none)\n\nIdea B.\n');
  });

  test('a branch that ends without reaching the join leaves the run stuck once nothing is left', async () => {
    const h = await harness({ maxParallel: 1 });
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('solve'), agentStep('end')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join', on('ok')), edge('b', 'end', on('stop')), edge('join', 'solve')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'Plan.');
    await h.engine.tick();
    await h.finishAt(run.id, 2, 0, 'A.');
    await h.engine.tick();
    await h.finishAt(run.id, 3, 0, 'B.\nOUTCOME: stop');
    await h.engine.tick();
    await h.finishAt(run.id, 4, 0, 'End.');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'stuck: join "Join" waits for "B"');
    assert.deepEqual([r.pending, r.joins], [[], {}]);
  });

  test('a branch that ends on a step with no outgoing edge ends only that branch; the run is done once the other ends', async () => {
    const h = await harness({ maxParallel: 1 });
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), agentStep('b')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'Plan.');
    await h.engine.tick();
    await h.finishAt(run.id, 2, 0, 'A.');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'running');
    await h.finishAt(run.id, 3, 0, 'B.');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'done');
  });

  test('gateways count toward maxStepsPerRun', async () => {
    const h = await harness({ maxStepsPerRun: 1, maxParallel: 1 });
    const run = await h.start(await teamSolve(h));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'Plan.');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step limit reached');
    assert.equal(r.history.length, 1);
  });
});

describe('engine parallel steps (round 10)', () => {
  /** plan -> split -> a, b -> join -> solve; started, with Plan finished and the branches dispatched. */
  async function branched(h: Harness, edges: Edge[] = [edge('a', 'join'), edge('b', 'join')], extra: Step[] = []) {
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), codexStep('b'), gateway('join', 'join'), agentStep('solve'), ...extra],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), ...edges, edge('join', 'solve')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'The plan.');
    await quiet(() => h.engine.tick());
    return run;
  }

  test('when Plan succeeds, A and B run in two windows of the session within one tick, each with Plan as previous', async () => {
    const h = await harness();
    const run = await branched(h);
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]), [['plan', 'succeeded'], ['split', 'succeeded'], ['a', 'running'], ['b', 'running']]);
    assert.deepEqual([h.workload.launched(run.id, 2)?.label, h.workload.launched(run.id, 3)?.label], ['2-a', '3-b']);
    assert.deepEqual(h.broker.requests.map((q) => q.key), [`${run.id}/0`, `${run.id}/2`, `${run.id}/3`]);
    assert.deepEqual(h.fsm.composed.slice(-2).map((c) => c.previous?.stepName), ['PLAN', 'PLAN']);
    assert.equal(r.status, 'running');
  });

  test('A finished while B runs: the join has one arrival, Solve is not pending, the run is running', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'Idea A.');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.joins, { join: { 'a->join:always': 2 } });
    assert.deepEqual(r.pending, []);
    assert.equal(r.status, 'running');
    assert.equal(r.history[3].status, 'running');
  });

  test('A and B finished in the same tick: both finish first, the join fires, Solve runs with the join as previous', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 3, 0, 'Idea B.\nOUTCOME: wild');
    await h.finishAt(run.id, 2, 0, 'Idea A.');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]).slice(2), [['a', 'succeeded'], ['b', 'succeeded'], ['join', 'succeeded'], ['solve', 'running']]);
    assert.deepEqual(r.history[4].joined, [2, 3]);
    const message = await readFile(path.join(h.store.artifactsDir(run.id), '4-join.md'), 'utf8');
    assert.equal(message, '## A (#2, outcome none)\n\nIdea A.\n\n## B (#3, outcome wild)\n\nIdea B.\nOUTCOME: wild\n');
    assert.deepEqual(h.fsm.composed.at(-1)?.previous, { stepName: 'Join', messageArtifact: '4-join.md' });
  });

  test('A fails with no error edge while B runs: the run fails, B is stopped and reported cancelled', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 1, 'Broke.');
    const { logged } = await capture(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step exited 1');
    assert.deepEqual([r.history[2].status, r.history[2].error], ['failed', undefined]);
    assert.deepEqual([r.history[3].status, r.history[3].error], ['failed', 'run failed: step exited 1']);
    assert.ok(r.history[3].finishedAt);
    const bAssignment = r.history[3].runner?.assignmentId;
    assert.deepEqual(h.broker.reports.filter((x) => x.assignmentId === bAssignment).map((x) => x.report.status), ['cancelled']);
    assert.deepEqual([h.workload.stops.length, h.workload.live(run.id)], [1, []]);
    assert.deepEqual([r.pending, r.joins], [[], {}]);
    assert.deepEqual(logged, [`[engine] run ${run.id}: run failed: step exited 1; marked 1 running step(s) failed`]);
  });

  test('A fails and B succeeded in the same tick: B finishes first and keeps its result, only then the run fails (C5)', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await h.finishAt(run.id, 3, 0, 'Idea B.');
    const { logged } = await capture(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step exited 1');
    assert.deepEqual([r.history[2].status, r.history[2].exitCode], ['failed', 1]);
    assert.deepEqual([r.history[3].status, r.history[3].exitCode, r.history[3].error], ['succeeded', 0, undefined]);
    const bAssignment = r.history[3].runner?.assignmentId;
    assert.deepEqual(h.broker.reports.filter((x) => x.assignmentId === bAssignment).map((x) => x.report.status), ['succeeded']);
    assert.deepEqual(h.workload.stops, [], 'nothing was left to stop');
    assert.deepEqual(logged, [`[engine] run ${run.id}: run failed: step exited 1`]);
  });

  test('a join whose message cannot be read or written fails the run with that reason, stops the siblings and dispatches nothing after it', async () => {
    // Real filesystem faults: a directory where a branch message, or the join's own message, should be a file.
    const faults = [
      ['read', messageArtifactName(2, 'A')],
      ['write', messageArtifactName(5, 'Join')],
    ];
    for (const [fault, blocked] of faults) {
      const h = await harness();
      const run = await branched(h, [edge('a', 'join'), edge('b', 'join'), edge('split', 'c')], [agentStep('c')]);
      await h.finishAt(run.id, 2, 0, 'Idea A.');
      await h.engine.tick();
      const target = path.join(h.store.artifactsDir(run.id), blocked);
      await rm(target, { force: true });
      await mkdir(target, { recursive: true });
      await h.finishAt(run.id, 3, 0, 'Idea B.');
      const { logged } = await capture(() => h.engine.tick());
      const r = await h.getRun(run.id);
      assert.equal(r.status, 'failed', fault);
      assert.match(r.error ?? '', /^join "Join": could not write its message: EISDIR/, fault);
      assert.deepEqual([r.history[4].stepId, r.history[4].status, r.history[4].error], ['c', 'failed', `run failed: ${r.error}`], fault);
      assert.ok(!r.history.some((x) => x.stepId === 'join' || x.stepId === 'solve'), fault);
      assert.deepEqual([r.pending, r.joins], [[], {}], fault);
      assert.deepEqual([h.workload.stops.length, h.workload.live(run.id)], [1, []], fault);
      assert.deepEqual(logged, [`[engine] run ${run.id}: run failed: ${r.error}; marked 1 running step(s) failed`], fault);
    }
  });

  test('a serial step that fails leaves nothing to stop; its log is still served', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([scriptStep('a', 'exit 1')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 1, 'the log');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.deepEqual(h.workload.stops, []);
    assert.equal(await h.engine.stepLog(run.id, 0), 'the log');
  });

  test("A's broker answer is none: with an error edge it is taken and B keeps running; without one the run fails and B stops", async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), codexStep('b'), agentStep('rescue')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), edge('a', 'rescue', onError)],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    h.broker.answers.set(`${run.id}/2`, { kind: 'none', reason: 'no room' });
    await h.finishAt(run.id, 0, 0, 'Plan.');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status]).slice(2), [['a', 'failed'], ['b', 'running'], ['rescue', 'running']]);

    // Without an error edge: B (dispatched first here) is stopped when A's dispatch fails the run.
    const h2 = await harness();
    const wf2 = await h2.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), codexStep('b')],
      [edge('plan', 'split'), edge('split', 'b'), edge('split', 'a')],
    );
    const second = await h2.start(wf2);
    await h2.engine.tick();
    h2.broker.answers.set(`${second.id}/3`, { kind: 'none', reason: 'no room' });
    await h2.finishAt(second.id, 0, 0, 'Plan.');
    await quiet(() => h2.engine.tick());
    r = await h2.getRun(second.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'no runner: no room');
    assert.deepEqual(r.history.map((x) => [x.stepId, x.status, x.error]).slice(2), [
      ['b', 'failed', 'run failed: no runner: no room'],
      ['a', 'failed', 'no runner: no room'],
    ]);
  });

  test('A asks while B runs: running; when B finishes the run waits; the answer continues A on its session', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'Check it.\nASK: Does it work?');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'running');
    assert.deepEqual(r.requests.map((q) => [q.stepName, q.status]), [['A', 'open']]);
    await h.finishAt(run.id, 3, 0, 'Idea B.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    assert.deepEqual(r.joins, { join: { 'b->join:always': 3 } });
    const answered = await h.engine.answer(r.requests[0].id, { text: 'yes' });
    assert.equal(answered.status, 'running');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[4].stepId, r.history[4].from, continuedRequest(r.history[4])], ['a', 2, r.requests[0].id]);
    assert.equal(r.status, 'running');
  });

  test('A and B both ask: two open requests and one hook call each; answering one keeps the other open', async () => {
    const h = await harness({ onRequest: 'notify' });
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'ASK: First?');
    await h.finishAt(run.id, 3, 0, 'ASK: Second?');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    assert.deepEqual(r.requests.map((q) => q.status), ['open', 'open']);
    assert.deepEqual(h.notified.map((n) => n.env.WF_REQUEST_TITLE), ['First?', 'Second?']);
    await h.engine.answer(r.requests[0].id, { text: 'one' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'running');
    assert.deepEqual(r.requests.map((q) => q.status), ['answered', 'open']);
    assert.equal(h.notified.length, 2, 'no hook call on a tick that raised nothing');
    await h.engine.answer(r.requests[1].id, { text: 'two' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.filter((x) => x.status === 'running').map((x) => x.stepId), ['a', 'b']);
  });

  test('an open request is answered while B still runs: the continuation dispatches next tick beside B', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'ASK: Go?');
    await h.engine.tick();
    const id = (await h.getRun(run.id)).requests[0].id;
    const answered = await h.engine.answer(id, { text: 'go' });
    assert.equal(answered.status, 'running');
    assert.deepEqual(answered.pending, [{ stepId: 'a', from: 2, answer: id }]);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.filter((x) => x.status === 'running').map((x) => x.stepId), ['b', 'a']);
  });

  test('declining a request while B runs fails the run and stops B', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'ASK: Go?');
    await h.engine.tick();
    const id = (await h.getRun(run.id)).requests[0].id;
    const declined = await quiet(() => h.engine.decline(id));
    assert.equal(declined.status, 'failed');
    assert.equal(declined.error, 'request declined: Go?');
    assert.equal(declined.history[3].error, 'run failed: request declined: Go?');
    assert.deepEqual(h.workload.live(run.id), []);
  });

  test('cancel cancels every open request and clears pending entries and join arrivals', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 2, 0, 'ASK: First?');
    await h.finishAt(run.id, 3, 0, 'ASK: Second?');
    await h.engine.tick();
    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(r.requests.map((q) => q.status), ['cancelled', 'cancelled']);
    assert.deepEqual([r.pending, r.joins], [[], {}]);
  });

  test('maxParallel 1: B is dispatched only after A finishes, and runs in the cwd A set', async () => {
    const h = await harness({ maxParallel: 1 });
    const moved = path.join(h.projectDir, 'worktree');
    await mkdir(moved);
    const run = await branched(h);
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => x.stepId), ['plan', 'split', 'a']);
    await h.finishAt(run.id, 2, 0, `VARS: {"cwd": "${moved}"}`);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history[3].stepId, 'b');
    assert.equal(h.workload.launched(run.id, 3)?.cwd, moved);
  });

  test('variables from parallel steps merge in finish order: the last writer wins', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.finishAt(run.id, 3, 0, 'VARS: {"x": "from B"}');
    await h.engine.tick();
    await h.finishAt(run.id, 2, 0, 'VARS: {"x": "from A"}');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).current.vars.x, 'from A');
  });

  test('pause with A and B running: nothing new starts, gateways included; paused with Join pending once both finish; resume fires Join and dispatches Solve', async () => {
    const h = await harness();
    const run = await branched(h);
    await h.engine.pause(run.id);
    await h.finishAt(run.id, 2, 0, 'A.');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'running');
    await h.finishAt(run.id, 3, 0, 'B.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'paused');
    assert.deepEqual(r.pending.map((p) => p.stepId), ['join']);
    await h.engine.resume(run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(4).map((x) => [x.stepId, x.status]), [['join', 'succeeded'], ['solve', 'running']]);
  });

  test('a pause requested while a request opens with nothing else left: waiting, pause refused; the answer runs then pauses', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    await rejectsWithStatus(h.engine.pause(run.id), 409);
    r = await h.engine.answer(r.requests[0].id, { text: 'yes' });
    assert.equal(r.status, 'running');
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'paused');
  });

  test('a capacity retry waiting for its deadline does not hold back a pending sibling', async () => {
    let time = Date.now();
    const h = await harness({ now: () => time });
    h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), codexStep('a'), agentStep('b'), agentStep('c')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), edge('split', 'c')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'Plan.');
    h.config.maxParallel = 2;
    await h.engine.tick();
    // A and B run; C waits for a free slot.
    const dir = await h.finishAt(run.id, 2, 1);
    await writeFile(path.join(dir, 'log.txt'), capacityLog);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(2).map((x) => [x.stepId, x.status]), [['a', 'failed'], ['b', 'running'], ['c', 'running']]);
    assert.deepEqual(r.pending.map((p) => [p.stepId, capacity(p)?.attempt]), [['a', 1]]);
    assert.equal(r.status, 'running');
    await h.finishAt(run.id, 3, 0, 'B.');
    time += 30_000;
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[5].stepId, capacityLink(r.history[5].retry)?.attempt], ['a', 1]);
  });
  test('a future retry at the head of the queue does not block a ready sibling behind it', async () => {
    let time = Date.now();
    const h = await harness({ now: () => time });
    h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    const wf = await h.addWorkflow([codexStep('a'), agentStep('c')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    const dir = await h.finishAt(run.id, 0, 1);
    await writeFile(path.join(dir, 'log.txt'), capacityLog);
    await h.engine.tick();
    const stored = await h.getRun(run.id);
    const [retry] = stored.pending;
    const due = capacity(retry)?.notBefore;
    assert.ok(due && Date.parse(due) > time, 'the retry waits for a deadline ahead');
    // The retry heads the queue; C, ready, comes after it.
    stored.pending = [retry, { stepId: 'c' }];
    await h.store.runs.put(stored);
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(1).map((x) => [x.stepId, x.status]), [['c', 'running']]);
    assert.deepEqual(r.pending.map((p) => p.stepId), ['a']);
    time = Date.parse(due) + 1;
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(1).map((x) => [x.stepId, x.status]), [['c', 'running'], ['a', 'running']]);
    assert.deepEqual(r.pending, []);
  });

  test('S5-4: a sibling that cannot be confirmed stopped keeps the run going with the reason; it ends when that is confirmed', async () => {
    let time = Date.parse('2026-12-15T09:00:00.000Z');
    const h = await harness({ now: () => time });
    const run = await branched(h);
    await h.finishAt(run.id, 2, 1, 'Broke.');
    const { stop } = h.workload;
    h.workload.stop = async () => ({ kind: 'unknown', reason: 'ps failed' });
    const { logged } = await capture(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.ending?.kind, r.ending?.reason, r.history[3].status], ['running', 'failure', 'step exited 1', 'running']);
    const { knowledge, intent } = r.history[3].attempt!;
    assert.deepEqual([knowledge.kind, knowledge.kind === 'unknown' && knowledge.reason, intent.kind], ['unknown', 'ps failed', 'stop']);
    assert.deepEqual(logged, [], 'it has not ended');
    for (const op of [h.engine.cancel(run.id), h.engine.pause(run.id), h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt })]) await rejectsWithStatus(op, 409);
    const b = r.history[3].runner?.assignmentId;
    assert.deepEqual(h.broker.reports.filter((x) => x.assignmentId === b), [], 'a runner that may still work is not given back');

    h.workload.stop = stop;
    time += 120_000;
    const after = await capture(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.ending, r.history[3].error], ['failed', 'step exited 1', undefined, 'run failed: step exited 1']);
    assert.deepEqual(after.logged, [`[engine] run ${run.id}: run failed: step exited 1; marked 1 running step(s) failed`]);
    assert.deepEqual(h.broker.reports.filter((x) => x.assignmentId === b).map((x) => x.report.status), ['cancelled']);
  });

  test('a run from before attempts had a supervisor ends as soon as nothing runs and stays closed', async () => {
    for (const how of ['failure', 'cancel'] as const) {
      const h = await harness();
      const run = await h.start(await h.addWorkflow([agentStep('a')], []));
      await h.engine.tick();
      await asLegacy(h, run.id);
      if (how === 'failure') await writeFile(path.join(h.store.stepDir(run.id, 0), 'last.md'), 'Broke.');
      else await writeFile(path.join(h.store.stepDir(run.id, 0), 'last.md'), 'ASK: Go?');
      await writeFile(path.join(h.store.stepDir(run.id, 0), 'exit'), how === 'failure' ? '1' : '0');
      await quiet(() => h.engine.tick());
      if (how === 'cancel') await h.engine.cancel(run.id);
      const ended = await h.getRun(run.id);
      assert.equal(ended.status, how === 'failure' ? 'failed' : 'cancelled');
      await rejectsWithStatus(h.engine.resume(run.id, { expectedUpdatedAt: ended.updatedAt }), 409);
    }
  });

  test('step and edge ids named like Object properties keep their arrivals in the run, across reloads and runs', async () => {
    const h = await harness();
    const special = (from: string, id: string): Edge => ({ id, from, to: 'constructor', rule: { kind: 'always' } });
    const wf = await h.addWorkflow(
      [agentStep('plan'), gateway('split', 'split'), agentStep('a'), codexStep('b'), gateway('constructor', 'join', 'Join'), agentStep('solve')],
      [edge('plan', 'split'), edge('split', 'a'), edge('split', 'b'), special('a', '__proto__'), special('b', 'toString'), edge('constructor', 'solve')],
    );
    const first = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(first.id, 0, 0, 'Plan.');
    await h.engine.tick();
    await h.finishAt(first.id, 2, 0, 'A.');
    await h.engine.tick();
    let r = await h.getRun(first.id);
    assert.equal(r.status, 'running');
    assert.deepEqual(Object.keys(r.joins), ['constructor']);
    assert.ok(Object.hasOwn(r.joins.constructor, '__proto__'), 'the arrival is an own key of the reloaded run');
    assert.equal(Object.hasOwn(Object, '__proto__') || Object.hasOwn(Object, 'toString'), false, 'nothing is written on Object');
    // An independent run sees no arrival of the first one.
    const second = await h.start(wf);
    assert.deepEqual((await h.getRun(second.id)).joins, {});
    await h.finishAt(first.id, 3, 0, 'B.');
    await h.engine.tick();
    r = await h.getRun(first.id);
    assert.deepEqual(r.history.slice(4).map((x) => [x.stepId, x.status, x.joined]), [['constructor', 'succeeded', [2, 3]], ['solve', 'running', undefined]]);
    assert.deepEqual(r.joins, {});
  });

  test('a pending join that does not name one finished record per incoming edge fails the run with that reason', async () => {
    for (const joined of [undefined, [2], [2, 9]]) {
      const h = await harness({ maxParallel: 1 });
      const run = await branched(h);
      await h.finishAt(run.id, 2, 0, 'A.');
      await h.engine.tick();
      const stored = await h.getRun(run.id);
      stored.history[3].status = 'succeeded';
      stored.joins = {};
      stored.pending = [{ stepId: 'join', from: 3, ...(joined ? { joined } : {}) }];
      await h.store.runs.put(stored);
      await quiet(() => h.engine.tick());
      const r = await h.getRun(run.id);
      assert.equal(r.status, 'failed', JSON.stringify(joined));
      assert.match(r.error ?? '', /^join "Join": its pending entry does not name one finished record per incoming edge/);
      assert.ok(!r.history.some((x) => x.stepId === 'join'));
    }
  });
});

describe('engine pause, resume, cancel', () => {
  test('pause takes effect at the step boundary and resume dispatches the pending step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();

    let r = await h.engine.pause(run.id);
    assert.equal(r.pauseRequested, true);
    assert.equal(r.status, 'running', 'running step is not interrupted');

    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'running');
    assert.equal(r.history[0].status, 'running');

    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'paused');
    assert.deepEqual(r.pending.map((p) => p.stepId), ['b']);
    assert.equal(r.history.length, 1);
    assert.equal(r.history[0].status, 'succeeded');

    await h.engine.tick();
    assert.equal(h.workload.steps.length, 1, 'paused run is not dispatched');
    await rejectsWithStatus(h.engine.pause(run.id), 409);

    r = await h.engine.resume(run.id);
    assert.equal(r.status, 'running');
    assert.equal(r.pauseRequested, false);
    assert.deepEqual(r.pending.map((p) => p.stepId), ['b']);
    assert.equal(h.workload.steps.length, 1, 'resume does not dispatch by itself');

    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].stepId, 'b');
    assert.equal(h.workload.steps.length, 2);
  });

  test('pause before the first dispatch, and resume withdrawing a pending pause', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.pause(run.id);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'paused');
    assert.equal(h.workload.steps.length, 0);
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 1);

    // A pause requested during a step can be withdrawn before the boundary.
    await h.engine.pause(run.id);
    const r = await h.engine.resume(run.id);
    assert.equal(r.pauseRequested, false);
    assert.equal(r.status, 'running');
    await h.finishCurrent(run.id, 0);
    await h.engine.tick();
    assert.equal(h.workload.steps.length, 2);
  });

  test('cancel stops the running step, fails the running step and stops the run', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    assert.equal(h.workload.live(run.id).length, 1);

    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(r.pending, []);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].error, 'cancelled');
    assert.ok(r.history[0].finishedAt);
    assert.deepEqual([h.workload.stops.length, h.workload.live(run.id)], [1, []]);
    assert.deepEqual(await h.getRun(run.id), r);

    // Even if the step's exit lands later, a cancelled run is never advanced.
    h.workload.finishStep(h.store.stepDir(run.id, 0), 0);
    await h.engine.tick();
    assert.deepEqual(await h.getRun(run.id), r);
    assert.equal(h.workload.steps.length, 1);

    await rejectsWithStatus(h.engine.cancel(run.id), 409);
    await rejectsWithStatus(h.engine.resume(run.id), 409);
    await rejectsWithStatus(h.engine.pause(run.id), 409);
  });

  test('cancel works on a paused run and unknown runs are 404', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.pause(run.id);
    await h.engine.tick();
    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.equal(r.pauseRequested, false);
    await rejectsWithStatus(h.engine.pause('missing'), 404);
    await rejectsWithStatus(h.engine.resume('missing'), 404);
    await rejectsWithStatus(h.engine.cancel('missing'), 404);
    await rejectsWithStatus(h.engine.stepLog('missing', 0), 404);
    await rejectsWithStatus(h.engine.stepPrompt('missing', 0), 404);
  });
});

describe('engine script steps and limits', () => {
  test('script steps never ask the broker, get no prompt, and report through their log', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [scriptStep('check', 'npm test\necho "OUTCOME: green"'), agentStep('ship'), agentStep('fix')],
      [edge('check', 'ship', on('green')), edge('check', 'fix', on('red'))],
    );
    const run = await h.start(wf, 'ship it');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const rec = r.history[0];
    assert.equal(rec.kind, 'script');
    assert.equal(rec.runner, undefined);
    assert.equal(rec.prompt, undefined);
    assert.deepEqual(rec.protocol, { outcomes: ['green', 'red'], outcomeRequired: true, artifactsDir: h.store.artifactsDir(run.id) });
    assert.equal(h.broker.requests.length, 0);
    assert.equal(h.claude.commands.length + h.codex.commands.length, 0);
    assert.equal(h.fsm.composed.length, 0);
    assert.equal(h.scripts.calls.length, 1);
    assert.equal(h.scripts.calls[0].source, 'npm test\necho "OUTCOME: green"');
    const stepDir = h.store.stepDir(run.id, 0);
    assert.equal(h.scripts.calls[0].inv.promptFile, path.join(stepDir, 'prompt.md'));
    assert.ok(!existsSync(path.join(stepDir, 'prompt.md')), 'no prompt for scripts');
    assert.match(h.workload.steps[0].command, /script\.sh/);
    assert.equal(h.workload.steps[0].env?.WF_RUN_ID, run.id);
    assert.equal(h.workload.steps[0].env?.WF_REQUEST, 'ship it');

    await h.finishCurrent(run.id, 0, '12 passing\nOUTCOME: green\nVARS: {"tests": 12}\n');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history[0].report, { outcome: 'green', vars: { tests: '12' } });
    assert.equal(await h.engine.artifact(run.id, '0-check.md'), '12 passing\nOUTCOME: green\nVARS: {"tests": 12}');
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, tests: '12' });
    assert.equal(r.history[1].stepId, 'ship');
    assert.equal(h.broker.requests.length, 1);
    assert.deepEqual(h.broker.reports, [], 'a script step is never reported');
  });

  test('a run that would exceed maxStepsPerRun fails with "step limit reached"', async () => {
    const h = await harness({ maxStepsPerRun: 2 });
    const wf = await h.addWorkflow([agentStep('loop')], [edge('loop', 'loop')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history.length, 2);
    await h.finishCurrent(run.id, 0);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step limit reached');
    assert.deepEqual(r.pending, []);
    assert.equal(r.history.length, 2);
    assert.equal(h.workload.steps.length, 2);
  });
});

describe('engine recovery and robustness', () => {
  test('after a restart a running step with an exit file is processed', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf, 'go');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"k": "v"}');

    // Simulate a server restart: a new engine over the same store, sessions and files.
    const restarted = createEngine(h.deps);
    await restarted.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'succeeded');
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, k: 'v' });
    assert.deepEqual(r.current.artifacts.map((a) => a.name), ['0-a.md']);
    assert.equal(r.history[1].stepId, 'b');
    assert.equal(r.history[1].status, 'running');
  });

  const threeSteps = (h: Harness, rescue: boolean) =>
    h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('rescue')], [edge('a', 'b'), ...(rescue ? [edge('a', 'rescue', onError)] : [])]);

  test('S5-5: after a restart, a step that died without a result is lost: it has no exit code, and the error says what to check', async () => {
    const h = await harness();
    const run = await h.start(await threeSteps(h, false));
    await h.engine.tick();
    const restarted = createEngine(h.deps);
    await restarted.tick();
    assert.equal((await h.getRun(run.id)).history[0].status, 'running');

    h.workload.loseRun(run.id);
    await quiet(() => restarted.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history[0].status, r.history[0].exitCode], ['failed', 'failed', undefined]);
    assert.match(r.error ?? '', /^lost: this step ended without a result, because its main command is gone\. Something that it started can still run/);
    assert.deepEqual([r.resumePoint?.pending, r.failedStep], [[{ stepId: 'a', retry: { kind: 'fresh', stepIndex: 0 } }], 0]);
  });

  test('a lost step follows the error edge when present', async () => {
    const h = await harness();
    const run = await h.start(await threeSteps(h, true));
    await h.engine.tick();
    h.workload.loseRun(run.id);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual([r.history[0].exitCode, r.history[1].stepId, r.history[1].status], [undefined, 'rescue', 'running']);
  });

  test('S5-5: a command that really exits 137 keeps its code', async () => {
    const h = await harness();
    const run = await h.start(await threeSteps(h, false));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 137, 'killed');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.error, r.history[0].exitCode, r.history[0].error], ['step exited 137', 137, undefined]);
  });

  test('a step from before attempts had a supervisor: a failed scan cannot take the error edge, two clean scans establish loss without a code', async () => {
    for (const rescue of [false, true]) {
      const h = await harness();
      const run = await h.start(await threeSteps(h, rescue));
      await h.engine.tick();
      await asLegacy(h, run.id);
      let time = Date.now();
      let readable = false;
      const restarted = createEngine({ ...h.deps, now: () => time, legacy: createLegacyWorkload(async () => {
        if (!readable) throw new Error('ps failed');
        return [];
      }) });
      await restarted.tick();
      const waiting = await h.getRun(run.id);
      assert.deepEqual([waiting.history.length, waiting.history[0].status, waiting.history[0].attempt?.knowledge.kind], [1, 'running', 'unknown']);
      readable = true;
      time += 60_000;
      await quiet(() => restarted.tick());
      const r = await h.getRun(run.id);
      assert.deepEqual([r.history[0].status, r.history[0].exitCode], ['failed', undefined]);
      assert.match(r.history[0].error ?? '', /lost:.*where Rails cannot see it/);
      if (rescue) assert.deepEqual([r.history[1].stepId, r.history[1].attempt?.host], ['rescue', 'supervised'], 'the next step has a supervisor');
      else assert.equal(r.status, 'failed');
    }
  });

  test('a step from before attempts had a supervisor: its exit file is applied, and Cancel waits for process evidence', async () => {
    let time = Date.now();
    const h = await harness({ now: () => time });
    let run = await h.start(await threeSteps(h, false));
    await h.engine.tick();
    await asLegacy(h, run.id);
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'last.md'), 'A.');
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'exit'), '0');
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history.map((x) => [x.stepId, x.status]), [['a', 'succeeded'], ['b', 'running']]);

    run = await h.start(await threeSteps(h, false));
    await h.engine.tick();
    await asLegacy(h, run.id);
    const stop = h.legacy.stop;
    h.legacy.stop = async () => ({ kind: 'unknown', reason: 'cannot list' });
    const { value } = await capture(() => h.engine.cancel(run.id));
    assert.deepEqual([value.status, value.ending?.kind, value.history[0].status], ['running', 'cancel', 'running']);
    h.legacy.stop = stop;
    time += 5000;
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history[0].error], ['cancelled', 'cancelled']);
  });

  test('a run that fails does not stop the pass: it is failed with its error and the others advance', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const bad = await h.start(wf);
    const good = await h.start(wf);
    // Corrupt the bad run's snapshot so dispatch throws.
    const b = await h.getRun(bad.id);
    b.pending = [{ stepId: 'ghost' }];
    await h.store.runs.put(b);

    await assert.doesNotReject(h.engine.tick());
    const rb = await h.getRun(bad.id);
    assert.equal(rb.status, 'failed');
    assert.equal(rb.error, 'step ghost not found in workflow');
    const rg = await h.getRun(good.id);
    assert.equal(rg.status, 'running');
    assert.equal(rg.history.length, 1);
  });

  test('a store that cannot read one run does not stop the tick', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const bad = await h.start(wf);
    const good = await h.start(wf);
    h.store.runs.failOn = bad.id;
    const origError = console.error;
    console.error = () => {};
    try {
      await assert.doesNotReject(h.engine.tick());
    } finally {
      console.error = origError;
    }
    assert.equal((await h.getRun(good.id)).history.length, 1);
  });

  test('a running run with neither a pending nor a running step nor an open request is done', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    const stored = await h.getRun(run.id);
    stored.pending = [];
    await h.store.runs.put(stored);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'done');
    assert.equal(r.error, undefined);
  });

  test('a launch that is refused marks the step and run failed', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    h.workload.terminal = 'broken';
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.history[0].status, 'failed');
    assert.match(r.error ?? '', /^could not start step: the fake terminal cannot be run$/);
  });

  test('the step record is saved before the step is launched', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    let seen: Run | undefined;
    const { launch } = h.workload;
    h.workload.launch = async (ref, plan) => {
      seen = await h.store.runs.get(plan.runId);
      return launch(ref, plan);
    };
    await h.engine.tick();
    assert.ok(seen);
    assert.equal(seen.history.length, 1);
    assert.equal(seen.history[0].status, 'running');
    assert.deepEqual(seen.pending, []);
  });

  test('concurrent ticks do not dispatch the same step twice', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await h.start(wf);
    await Promise.all([h.engine.tick(), h.engine.tick(), h.engine.tick()]);
    assert.equal(h.workload.steps.length, 1);
    const tick = h.engine.tick;
    await tick(); // unbound call, as with setInterval(engine.tick)
    assert.equal(h.workload.steps.length, 1);
  });

  test('a pause issued while a tick waits for the broker returns at once, is not lost and lets nothing start', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const requestRunner = h.broker.requestRunner.bind(h.broker);
    h.broker.requestRunner = async (req) => {
      entered();
      await gate;
      return requestRunner(req);
    };

    const ticking = h.engine.tick();
    await inside;
    const paused = await h.engine.pause(run.id);
    assert.equal(paused.pauseRequested, true);
    release();
    await ticking;
    const r = await h.getRun(run.id);
    assert.equal(r.pauseRequested, true);
    assert.deepEqual([r.history, h.workload.steps], [[], []]);
  });
});

describe('engine logs, prompts and attach', () => {
  test('stepLog returns the tail of log.txt', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    assert.equal(await h.engine.stepLog(run.id, 0), '', 'missing log is empty');
    const log = 'x'.repeat(30_000) + 'END';
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'log.txt'), log);
    const tail = await h.engine.stepLog(run.id, 0);
    assert.equal(tail.length, 20_000);
    assert.ok(tail.endsWith('END'));
    assert.equal(await h.engine.stepLog(run.id, 0, 5), 'xxEND');
    await rejectsWithStatus(h.engine.stepLog(run.id, 7), 404);
  });

  test('stepLog does not start with a broken UTF-8 sequence', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'log.txt'), 'ééé');
    assert.equal(await h.engine.stepLog(run.id, 0, 3), 'é');
  });

  test('stepPrompt returns the prompt as sent; 404 for script steps and unknown steps', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), scriptStep('s', 'true')], [edge('a', 's')]);
    const run = await h.start(wf, 'the request');
    await h.engine.tick();
    const sent = await h.promptOf(run.id, 0);
    assert.equal(await h.engine.stepPrompt(run.id, 0), sent);
    assert.ok(sent.includes('the request'));

    // Without the file, the stored prompt is rendered again.
    await rm(path.join(h.store.stepDir(run.id, 0), 'prompt.md'));
    assert.equal(await h.engine.stepPrompt(run.id, 0), sent);

    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();
    await rejectsWithStatus(h.engine.stepPrompt(run.id, 1), 404);
    await rejectsWithStatus(h.engine.stepPrompt(run.id, 2), 404);
    await rejectsWithStatus(h.engine.stepPrompt(run.id, -1), 404);
  });

  test('message artifact names use a slug of the step name', () => {
    assert.equal(slug('Review Code!'), 'review-code');
    assert.equal(slug('  Plan & Implement v2 '), 'plan-implement-v2');
    assert.equal(slug('CI'), 'ci');
    assert.equal(slug('---'), 'step');
    assert.equal(stepLabel(3, 'Write PR'), '3-write-pr');
    assert.equal(messageArtifactName(3, 'Write PR'), '3-write-pr.md');
  });
});

describe('engine requests: a step that asks', () => {
  const ASK_WORKS = 'Rotate the device and check the layout.\nASK: {"title": "Does it work?", "options": ["works", "broken"]}';

  /** Starts a two-step run (a -> b) whose first step asks with `message`; returns it waiting. */
  async function asked(h: Harness, message = ASK_WORKS, steps = [agentStep('a'), agentStep('b')]) {
    const wf = await h.addWorkflow(steps, [edge(steps[0].id, steps[1].id)]);
    const run = await h.start(wf, 'ship the screen');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, message);
    await h.engine.tick();
    return h.getRun(run.id);
  }

  test('ASK makes the run wait with an open request; vars apply, the outcome is ignored, nothing transitions', async () => {
    const h = await harness();
    const r = await asked(h, 'Check it.\nOUTCOME: done\nVARS: {"build": "42"}\nASK: {"title": "Does it work?", "options": ["works", "broken"], "to": "qa"}');

    assert.equal(r.status, 'waiting');
    assert.deepEqual(r.pending, []);
    assert.equal(r.history.length, 1);
    const rec = r.history[0];
    assert.equal(rec.status, 'succeeded');
    assert.equal(rec.report?.outcome, 'done');
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, build: '42' });
    assert.equal(r.requests.length, 1);
    const req = r.requests[0];
    assert.equal(rec.asked, req.id);
    assert.deepEqual(req, {
      id: req.id,
      runId: r.id,
      stepIndex: 0,
      stepName: 'A',
      to: 'qa',
      title: 'Does it work?',
      options: ['works', 'broken'],
      status: 'open',
      createdAt: req.createdAt,
    });

    // A waiting run is left alone by the tick.
    await h.engine.tick();
    assert.deepEqual(await h.getRun(r.id), r);
    assert.equal(h.workload.steps.length, 1);
  });

  test('a step that may not ask: an ASK line is ignored, the run goes on, and the record keeps the flag', async () => {
    const h = await harness();
    const r = await asked(h, 'Done.\nASK: Does it work?', [agentStep('a', { ask: false }), agentStep('b')]);
    assert.equal(r.status, 'running');
    assert.deepEqual(r.requests, []);
    assert.equal(r.history[0].asked, undefined);
    assert.equal(r.history[0].protocol.ask, false);
    assert.equal(r.history.length, 2, 'b is dispatched');
    assert.equal(r.history[1].stepId, 'b');
    assert.ok(!(await h.promptOf(r.id, 0)).includes('ASK'), 'the prompt says nothing about asking');
  });

  test('a step that may not ask takes the edge of its OUTCOME, or fails without one, like a step without ASK', async () => {
    const steps = [agentStep('a', { ask: false }), agentStep('b'), agentStep('c')];
    const edges = [edge('a', 'b', on('done')), edge('a', 'c', on('redo'))];
    const h = await harness();
    const wf = await h.addWorkflow(steps, edges);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'OUTCOME: done\nASK: q');
    await h.engine.tick();
    const done = await h.getRun(run.id);
    assert.equal(done.status, 'running');
    assert.equal(done.history[1].stepId, 'b');

    const h2 = await harness();
    const wf2 = await h2.addWorkflow(steps, edges);
    const run2 = await h2.start(wf2);
    await h2.engine.tick();
    await h2.finishCurrent(run2.id, 0, 'ASK: q');
    await h2.engine.tick();
    const failed = await h2.getRun(run2.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /no edge for outcome \(none\)/);
    assert.deepEqual(failed.requests, []);
  });

  test('a script step may always ask: a stale ask: false is ignored', async () => {
    const h = await harness();
    const r = await asked(h, 'ASK: q', [scriptStep('s', 'deploy.sh', { ask: false }), agentStep('b')]);
    assert.equal(r.status, 'waiting');
    assert.equal(r.requests.length, 1);
    assert.equal('ask' in r.history[0].protocol, false);
    assert.equal('WF_ASK' in (h.workload.steps[0].env ?? {}), false);
  });

  test('an agent step that may not ask is launched with WF_ASK=0; an asking step gets no WF_ASK', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a', { ask: false }), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    assert.equal(h.workload.launched(run.id, 0)?.env?.WF_ASK, '0');
    await h.finishCurrent(run.id, 0, 'Done.');
    await h.engine.tick();
    assert.equal('WF_ASK' in (h.workload.launched(run.id, 1)?.env ?? {}), false);
  });

  test('a step that asks and exits non-zero raises no request and transitions as usual', async () => {
    const h = await harness();
    const r = await asked(h, 'ASK: Should I retry?');
    assert.equal(r.status, 'waiting', 'sanity: exit 0 asks');

    const h2 = await harness();
    const wf = await h2.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h2.start(wf);
    await h2.engine.tick();
    await h2.finishCurrent(run.id, 1, 'ASK: Should I retry?');
    await h2.engine.tick();
    const failed = await h2.getRun(run.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'step exited 1');
    assert.deepEqual(failed.requests, []);
    assert.equal(failed.history[0].asked, undefined);
  });

  test('the adapter session is recorded for every finished agent step; a failing read is not an error', async () => {
    const h = await harness();
    h.claude.session = 'sess-1';
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), scriptStep('c', 'true')], [edge('a', 'b'), edge('b', 'c')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();
    h.claude.sessionError = 'log is gone';
    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();
    const [a, b, c] = (await h.getRun(run.id)).history;
    assert.equal(a.session, 'sess-1');
    assert.ok(!('session' in b));
    assert.equal(b.error, undefined);
    assert.ok(!('session' in c));
  });

  test('answer validates option and text; unknown ids are 404 and closed requests 409', async () => {
    const h = await harness();
    const r = await asked(h);
    const id = r.requests[0].id;
    await rejectsWithStatus(h.engine.answer(id, { text: ' ' }), 400);
    await rejectsWithStatus(h.engine.answer(id, { option: 'maybe', text: 'x' }), 400);
    await rejectsWithStatus(h.engine.answer('missing', { option: 'works', text: '' }), 404);
    assert.equal((await h.getRun(r.id)).status, 'waiting', 'a rejected answer changes nothing');

    const answered = await h.engine.answer(id, { option: 'BROKEN', text: 'Overlaps on rotate.' });
    assert.equal(answered.status, 'running');
    assert.deepEqual(answered.pending.map((p) => [p.stepId, p.answer]), [['a', id]]);
    assert.equal(answered.requests[0].status, 'answered');
    assert.deepEqual(answered.requests[0].answer, { option: 'broken', text: 'Overlaps on rotate.', by: 'user', at: answered.requests[0].answer?.at });
    assert.deepEqual(await h.getRun(r.id), answered);
    await rejectsWithStatus(h.engine.answer(id, { option: 'works', text: '' }), 409);

    const h2 = await harness();
    const free = await asked(h2, 'ASK: What should the button say?');
    await rejectsWithStatus(h2.engine.answer(free.requests[0].id, { text: '   ' }), 400);
    await rejectsWithStatus(h2.engine.answer(free.requests[0].id, { option: 'x', text: 'Save' }), 400);
    const ok = await h2.engine.answer(free.requests[0].id, { text: 'Save' });
    assert.deepEqual(ok.requests[0].answer?.text, 'Save');
  });

  test('the answer resumes the asking session: pinned runner, answer + protocol prompt, answer env', async () => {
    const h = await harness();
    h.claude.session = 'thread-9';
    const r = await asked(h, ASK_WORKS, [agentStep('a', { effort: 'high' }), agentStep('b')]);
    const asking = r.history[0];
    assert.equal(asking.session, 'thread-9');
    const requestId = r.requests[0].id;
    await h.engine.answer(requestId, { option: 'broken', text: 'Overlaps on rotate.' });
    await h.engine.tick();

    const after = await h.getRun(r.id);
    assert.equal(after.status, 'running');
    assert.ok(after.pending.every((p) => p.answer === undefined));
    assert.equal(after.history.length, 2);
    const rec = after.history[1];
    assert.equal(rec.stepId, 'a');
    assert.deepEqual(
      [rec.runner?.harness, rec.runner?.account, rec.runner?.model, rec.runner?.effort, rec.runner?.driver],
      ['claude', 'claude-work', 'opus', 'high', 'batch'],
    );
    assert.equal(rec.runner?.reason, 'pinned: claude on claude-work, as the earlier attempt');
    assert.deepEqual(rec.continues, { request: requestId, resumed: true });
    assert.deepEqual(h.broker.requests[1], { key: `${r.id}/1`, model: 'opus', effort: 'high', pin: { harness: 'claude', account: 'claude-work' } });

    const stepDir = h.store.stepDir(r.id, 1);
    assert.deepEqual(h.claude.resumes.map((x) => [x.session, x.runner.assignmentId]), [['thread-9', rec.runner?.assignmentId]]);
    const launched = h.workload.launched(r.id, 1);
    assert.equal(
      launched?.command,
      `fake-claude account=claude-work env=[] args=[--model 'claude-opus-5-5' --effort high] --resume thread-9 < "${path.join(stepDir, 'prompt.md')}" | tee "${path.join(stepDir, 'log.txt')}"`,
    );
    const request = after.requests[0];
    assert.equal(request.status, 'answered');
    assert.equal(launched?.env?.WF_ANSWER, 'Overlaps on rotate.');
    assert.equal(launched?.env?.WF_ANSWER_OPTION, 'broken');
    assert.equal(launched?.env?.WF_REQUEST_TITLE, 'Does it work?');
    assert.deepEqual(JSON.parse(launched?.env?.WF_REQUEST_JSON ?? ''), request);
    assert.equal(launched?.env?.WF_RUN_ID, r.id);

    assert.deepEqual(rec.prompt?.sections.map((s) => s.kind), ['answer', 'protocol']);
    const composed = h.fsm.composed.at(-1);
    assert.equal(composed?.resumed, true);
    assert.deepEqual(composed?.answer, { request, answer: request.answer, askedAt: { stepIndex: 0, messageArtifact: '0-a.md' } });
    const prompt = await h.promptOf(r.id, 1);
    assert.match(prompt, /Chosen option: broken/);
    assert.match(prompt, /Answer: Overlaps on rotate\./);

    // The continuation reports as usual and the run moves on, with a runner of its own choosing.
    await h.finishCurrent(r.id, 0, 'Fixed the overlap.\nOUTCOME: done');
    await h.engine.tick();
    const moved = await h.getRun(r.id);
    assert.equal(moved.history[2].stepId, 'b');
    assert.equal(moved.history[2].continues, undefined);
    assert.equal(moved.history[2].runner?.reason, 'preferred: claude on claude-work');
    assert.ok(!('pin' in h.broker.requests[2]));
  });

  test("a continuation pins the asking attempt's harness and account and keeps its model and effort", async () => {
    for (const path_ of ['resumed', 'fresh'] as const) {
      const h = await harness();
      if (path_ === 'resumed') h.claude.session = 'sess-1';
      const steps = [agentStep('a', { needs: ['resume'], bindings: { model: 'which', effort: 'how' } }), agentStep('b')];
      const variables: VariableDef[] = [
        { name: 'which', type: 'model', default: 'opus' },
        { name: 'how', type: 'effort', default: 'max' },
      ];
      const wf = await h.addWorkflow(steps, [edge('a', 'b')], 'a', variables);
      const run = await h.start(wf);
      // The work login was out, so the asking attempt ran on the personal one; a fresh request would get the work login.
      h.answer(`${run.id}/0`, { model: 'opus', effort: 'max', personal: true, needs: ['resume'] }, (a) => {
        a.runner.reason = 'work accounts exhausted; using personal account claude-personal';
      });
      await h.engine.tick();
      // The asking report rebinds the model and effort; the continuation still runs what asked.
      await h.finishCurrent(run.id, 0, 'VARS: {"which": "gpt-6-luna", "how": "low"}\nASK: Ready?');
      await h.engine.tick();
      const waiting = await h.getRun(run.id);
      assert.equal(waiting.status, 'waiting', path_);

      await h.engine.answer(waiting.requests[0].id, { text: 'yes' });
      await h.engine.tick();
      const after = await h.getRun(run.id);
      assert.equal(after.status, 'running', `${path_}: ${after.error ?? ''}`);
      assert.deepEqual(
        h.broker.requests[1],
        { key: `${run.id}/1`, model: 'opus', effort: 'max', needs: ['resume'], pin: { harness: 'claude', account: 'claude-personal' } },
        path_,
      );
      const rec = after.history[1];
      assert.deepEqual(
        [rec.runner?.harness, rec.runner?.account, rec.runner?.model, rec.runner?.effort],
        ['claude', 'claude-personal', 'opus', 'max'],
        path_,
      );
      assert.deepEqual(rec.continues, { request: waiting.requests[0].id, resumed: path_ === 'resumed' }, path_);
      assert.equal(h.claude.resumes.length, path_ === 'resumed' ? 1 : 0, path_);

      // The next dispatch of a step reads the rebound variables as usual, and is not pinned.
      await h.finishCurrent(run.id, 0, 'OUTCOME: done');
      await h.engine.tick();
      assert.equal((await h.getRun(run.id)).history[2].stepId, 'b', path_);
      assert.ok(!('pin' in h.broker.requests[2]), path_);
    }
  });

  test('a migrated interactive step whose old attempt ran in batch on codex continues and retries on codex', async () => {
    for (const path_ of ['continuation', 'retry'] as const) {
      let time = Date.now();
      const h = await harness({ now: () => time });
      h.codex.session = 'codex-thread';
      const wf = await h.addWorkflow([agentStep('a', { needs: ['interactive'] }), agentStep('b')], [edge('a', 'b')]);
      const run = await h.start(wf);
      await h.engine.tick();
      // As server/migrations.ts leaves an attempt that ran on the codex fallback in batch.
      const stored = await h.getRun(run.id);
      stored.history[0].runner = {
        assignmentId: 'legacy',
        harness: 'codex',
        kind: 'codex',
        account: 'chatgpt',
        model: 'gpt-6-astra',
        harnessModel: 'gpt-6-astra',
        driver: 'batch',
        reason: 'claude quota exceeded, using codex',
      };
      await h.store.runs.put(stored);
      if (path_ === 'continuation') {
        await h.finishCurrent(run.id, 0, 'ASK: Ready?');
        await h.engine.tick();
        await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'yes' });
      } else {
        h.codex.failure = { kind: 'capacity', message: 'Selected model is at capacity.' };
        await h.finishCurrent(run.id, 1);
        await h.engine.tick();
        h.codex.failure = undefined;
        time += 30_000;
      }
      await h.engine.tick();

      const r = await h.getRun(run.id);
      assert.equal(r.status, 'running', `${path_}: ${r.error ?? ''}`);
      assert.deepEqual(h.broker.requests[1], { key: `${run.id}/1`, model: 'gpt-6-astra', pin: { harness: 'codex', account: 'chatgpt' } }, path_);
      assert.deepEqual([r.history[1].runner?.kind, r.history[1].runner?.driver], ['codex', 'batch'], path_);
      assert.equal(h.codex.resumes.at(-1)?.session, 'codex-thread', path_);
    }
  });

  test('a continuation of a legacy record without a runner is dispatched fresh, without a pin', async () => {
    const h = await harness();
    h.claude.session = 'sess-1';
    const r = await asked(h);
    const stored = await h.getRun(r.id);
    delete stored.history[0].runner;
    await h.store.runs.put(stored);
    await h.engine.answer(r.requests[0].id, { option: 'works', text: '' });
    await h.engine.tick();
    const after = await h.getRun(r.id);
    assert.equal(after.status, 'running', after.error);
    assert.deepEqual(h.broker.requests[1], { key: `${r.id}/1`, model: 'opus' });
    assert.deepEqual(after.history[1].continues, { request: r.requests[0].id, resumed: false });
    assert.equal(h.claude.resumes.length, 0, 'a session is never resumed without knowing its login');
  });

  test('without a session or a resume template the continuation starts fresh with every section and the answer after previous', async () => {
    for (const setup of ['no session', 'no template'] as const) {
      const h = await harness();
      if (setup === 'no template') {
        h.claude.session = 'sess-1';
        // A runner whose driver cannot continue a session.
        const decide = h.broker.decide.bind(h.broker);
        h.broker.decide = (request) => {
          const assignment = decide(request);
          if (assignment.kind === 'runner') delete assignment.runner.command.resume;
          return assignment;
        };
      }
      const r = await asked(h);
      await h.engine.answer(r.requests[0].id, { option: 'works', text: '' });
      await h.engine.tick();
      const rec = (await h.getRun(r.id)).history[1];
      assert.deepEqual(rec.continues, { request: r.requests[0].id, resumed: false }, setup);
      assert.equal(h.claude.resumes.length, 0, setup);
      assert.equal(h.workload.launched(r.id, 1)?.command, claudeCommand(h.store.stepDir(r.id, 1)), setup);
      assert.deepEqual(rec.prompt?.sections.map((s) => s.kind), ['project', 'request', 'task', 'previous', 'answer', 'variables', 'artifacts', 'protocol'], setup);
      const composed = h.fsm.composed.at(-1);
      assert.equal(composed?.resumed, false);
      assert.deepEqual(composed?.previous, { stepName: 'A', messageArtifact: '0-a.md' });
    }
  });

  test('a step that asks and moves cwd gets a fresh continuation in the new directory', async () => {
    const h = await harness();
    await mkdir(path.join(h.projectDir, 'wt'));
    h.claude.session = 'sess-1';
    const r = await asked(h, 'VARS: {"cwd": "wt"}\nASK: Which branch?');
    await h.engine.answer(r.requests[0].id, { text: 'main' });
    await h.engine.tick();
    const rec = (await h.getRun(r.id)).history[1];
    assert.equal(rec.continues?.resumed, false);
    assert.equal(rec.context.vars.cwd, path.join(h.projectDir, 'wt'));
    assert.equal(h.claude.resumes.length, 0);
  });

  test('a script continuation re-runs the script with the answer environment', async () => {
    const h = await harness();
    const r = await asked(h, 'ASK: {"title": "Deploy to which env?", "options": ["staging", "prod"]}', [scriptStep('s', 'deploy.sh'), agentStep('b')]);
    assert.equal(r.status, 'waiting');
    await h.engine.answer(r.requests[0].id, { option: 'Prod', text: 'go' });
    await h.engine.tick();
    const rec = (await h.getRun(r.id)).history[1];
    assert.equal(rec.kind, 'script');
    assert.equal(rec.runner, undefined);
    assert.deepEqual(rec.continues, { request: r.requests[0].id, resumed: false });
    assert.equal(rec.prompt, undefined);
    assert.deepEqual(h.scripts.calls.map((c) => c.source), ['deploy.sh', 'deploy.sh']);
    const env = h.workload.launched(r.id, 1)?.env;
    assert.equal(env?.WF_ANSWER, 'go');
    assert.equal(env?.WF_ANSWER_OPTION, 'prod');
    assert.equal(env?.WF_REQUEST_TITLE, 'Deploy to which env?');
    assert.equal(h.broker.requests.length, 0);
  });

  test('a continuation that asks again raises a second request; the first stays answered', async () => {
    const h = await harness();
    const r = await asked(h);
    await h.engine.answer(r.requests[0].id, { option: 'broken', text: '' });
    await h.engine.tick();
    await h.finishCurrent(r.id, 0, 'ASK: {"title": "And now?", "options": ["works", "broken"]}');
    await h.engine.tick();
    const again = await h.getRun(r.id);
    assert.equal(again.status, 'waiting');
    assert.deepEqual(again.requests.map((q) => [q.title, q.status, q.stepIndex]), [
      ['Does it work?', 'answered', 0],
      ['And now?', 'open', 1],
    ]);
    assert.equal(again.history[1].asked, again.requests[1].id);
    await h.engine.answer(again.requests[1].id, { option: 'works', text: '' });
    await h.engine.tick();
    const third = (await h.getRun(r.id)).history[2];
    assert.match(third.runner?.reason ?? '', /^pinned: claude on claude-work/);
    assert.equal(continuedRequest(third), again.requests[1].id);
  });

  test('decline cancels the request and fails the run; it needs an open request on a waiting run', async () => {
    const h = await harness();
    const r = await asked(h);
    const id = r.requests[0].id;
    await rejectsWithStatus(h.engine.decline('missing'), 404);
    const declined = await h.engine.decline(id);
    assert.equal(declined.status, 'failed');
    assert.equal(declined.error, 'request declined: Does it work?');
    assert.equal(declined.requests[0].status, 'cancelled');
    assert.deepEqual(declined.pending, []);
    assert.deepEqual(await h.getRun(r.id), declined);
    await rejectsWithStatus(h.engine.decline(id), 409);
    await rejectsWithStatus(h.engine.answer(id, { option: 'works', text: '' }), 409);
  });

  test('cancel closes the open request; pause and resume answer 409 while the run waits', async () => {
    const h = await harness();
    const r = await asked(h);
    await assert.rejects(h.engine.pause(r.id), (err: unknown) => err instanceof EngineError && err.status === 409 && /answer the open request/.test(err.message));
    await assert.rejects(h.engine.resume(r.id), (err: unknown) => err instanceof EngineError && err.status === 409 && /answer the open request/.test(err.message));
    const cancelled = await h.engine.cancel(r.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.requests[0].status, 'cancelled');
    assert.ok(cancelled.pending.every((p) => p.answer === undefined));
    await rejectsWithStatus(h.engine.answer(r.requests[0].id, { option: 'works', text: '' }), 409);
  });

  test('a pause requested during the asking step holds the answered run before its continuation', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await h.finishCurrent(run.id, 0, 'ASK: Which colour?');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.pauseRequested, true);

    await h.engine.answer(r.requests[0].id, { text: 'blue' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'paused');
    assert.deepEqual(r.pending.map((p) => [p.stepId, p.answer]), [['a', r.requests[0].id]]);
    assert.equal(r.history.length, 1);

    await h.engine.resume(run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history.length, 2);
    assert.equal(continuedRequest(r.history[1]), r.requests[0].id);
  });

  test('continuations count toward maxStepsPerRun', async () => {
    const h = await harness({ maxStepsPerRun: 1 });
    const r = await asked(h);
    await h.engine.answer(r.requests[0].id, { option: 'works', text: '' });
    await h.engine.tick();
    const failed = await h.getRun(r.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'step limit reached');
    assert.ok(failed.pending.every((p) => p.answer === undefined));
    assert.equal(failed.history.length, 1);
  });

  test('onRequest runs after the save with the request environment; without it nothing runs', async () => {
    const h = await harness({ onRequest: 'notify-me' });
    const r = await asked(h);
    const req = r.requests[0];
    assert.equal(h.notified.length, 1);
    const call = h.notified[0];
    assert.equal(call.command, 'notify-me');
    assert.deepEqual(call.env, {
      WF_RUN_ID: r.id,
      WF_REQUEST_ID: req.id,
      WF_REQUEST_TITLE: 'Does it work?',
      WF_STEP_NAME: 'A',
      WF_WORKFLOW_NAME: 'wf',
    });
    assert.equal(call.stored?.requests[0]?.id, req.id, 'the store already has the request');
    await h.engine.tick();
    assert.equal(h.notified.length, 1, 'announced once');

    const quiet = await harness();
    await asked(quiet);
    assert.equal(quiet.notified.length, 0);
  });

  test('a failing onRequest hook does not fail the run', async () => {
    const h = await harness({ onRequest: 'notify-me' });
    h.failNotify('boom');
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    let r: Run;
    try {
      r = await asked(h);
    } finally {
      console.error = original;
    }
    assert.equal(r.status, 'waiting');
    assert.equal(h.notified.length, 1);
    assert.equal(errors.length, 1);
  });

  test('requests lists requests across runs newest first, filtered by status', async () => {
    const h = await harness();
    const first = await asked(h);
    await new Promise((res) => setTimeout(res, 5));
    const wf2 = await h.addWorkflow([agentStep('x')], []);
    const run2 = await h.start(wf2);
    await h.engine.tick();
    await h.finishCurrent(run2.id, 0, 'ASK: Second?');
    await h.engine.tick();
    await h.engine.answer(first.requests[0].id, { option: 'works', text: '' });

    const open = await h.engine.requests('open');
    assert.deepEqual(open.map((s) => s.request.title), ['Second?']);
    assert.deepEqual(open[0], {
      request: (await h.getRun(run2.id)).requests[0],
      workflowName: 'wf',
      contextName: 'proj',
      runStatus: 'waiting',
      messageArtifact: '0-x.md',
    });
    assert.deepEqual((await h.engine.requests('answered')).map((s) => [s.request.title, s.runStatus]), [['Does it work?', 'running']]);
    await h.engine.decline(open[0].request.id);
    assert.deepEqual((await h.engine.requests('all')).map((s) => [s.request.title, s.request.status]), [
      ['Second?', 'cancelled'],
      ['Does it work?', 'answered'],
    ]);
    await rejectsWithStatus(h.engine.requests('closed' as 'all'), 400);
  });
});

test('Plannotator keeps a revision and resumes the asking step once after a restart', async () => {
  const h = await harness();
  const wf = await h.addWorkflow([scriptStep('review', 'review')], []);
  const published: string[][] = [];
  let messages: Awaited<ReturnType<ReviewInbox['read']>> = [];
  const reviews: ReviewInbox = {
    async publish(_run, _request, files) {
      published.push(await Promise.all(files.map((f) => readFile(f, 'utf8'))));
      return { threadId: 'thread-1', messageId: 'ask-1' };
    },
    async read() { return messages; },
    async withdraw() { assert.fail('a sent answer must not be withdrawn'); },
    async url() { return 'http://localhost:9999/#thread=thread-1'; },
  };
  const engine = createEngine({ ...h.deps, reviews, fsm: createFsm() });
  const run = await engine.start({ workflowId: wf.id, contextId: 'ctx1', request: 'Review the plan' });
  await engine.tick();
  const plan = path.join(h.store.artifactsDir(run.id), 'plan.md');
  await writeFile(plan, '# First revision');
  await h.finishCurrent(run.id, 0, 'Review the **plan**.\nASK: {"title":"Proceed?","options":["Yes","Revise"],"document":"plan.md"}');
  await engine.tick();
  await writeFile(plan, '# Second revision');
  await engine.syncReviews();
  assert.deepEqual(published, [['Review the **plan**.', '# First revision']]);
  const waiting = await h.getRun(run.id);
  assert.equal(waiting.status, 'waiting');
  const q = {
    state: 'picked', key: 'q1', kind: 'single', choices: [{ label: 'Yes' }, { label: 'Revise' }],
    answer: { selected: ['Revise'] }, sent_reply_id: null as string | null,
  };
  messages = [
    { id: 'ask-1', author: { kind: 'agent' }, reply_to: null, body: '', questions: [q] },
    { id: 'early', author: { kind: 'person' }, reply_to: 'ask-1', body: 'Keep the RTL exception.' },
    { id: 'unrelated', author: { kind: 'person' }, reply_to: 'another-branch', body: 'Unrelated reply.' },
  ];
  const restarted = createEngine({ ...h.deps, reviews });
  await restarted.syncReviews();
  assert.equal((await h.getRun(run.id)).status, 'waiting');
  q.state = 'sent';
  q.sent_reply_id = 'sent';
  messages.push({ id: 'sent', author: { kind: 'person' }, reply_to: 'ask-1', body: 'Page size: use 20.' });
  await Promise.all([restarted.syncReviews(), restarted.syncReviews()]);
  await restarted.syncReviews();
  const answered = await h.getRun(run.id);
  assert.equal(answered.pending.length, 1);
  assert.equal(answered.requests[0].answer?.option, 'Revise');
  assert.equal(answered.requests[0].answer?.text, 'Keep the RTL exception.\n\nPage size: use 20.');
  await restarted.tick();
  assert.equal(continuedRequest((await h.getRun(run.id)).history[1]), waiting.requests[0].id);
  assert.equal(published.length, 1);
});

test('answering in Rails during publication withdraws the Inbox question and queues only one continuation', async () => {
  const h = await harness();
  const wf = await h.addWorkflow([scriptStep('review', 'review')], []);
  const withdrawn: string[][] = [];
  let directAnswer = false;
  const reviews: ReviewInbox = {
    async publish(_run, request) {
      if (!directAnswer) {
        directAnswer = true;
        await engine.answer(request.id, { text: 'Direct answer' });
      }
      return { threadId: 'thread', messageId: 'ask' };
    },
    async read() {
      return [{ id: 'ask', author: { kind: 'agent' }, reply_to: null, body: '', questions: [
        { state: 'open', kind: 'text', key: 'q1', choices: [], answer: null, sent_reply_id: null },
      ] }];
    },
    async withdraw(_request, keys) { withdrawn.push(keys); },
    async url() { return 'http://localhost:9999/#thread=thread'; },
  };
  const engine = createEngine({ ...h.deps, reviews, fsm: createFsm() });
  const run = await engine.start({ workflowId: wf.id, contextId: 'ctx1', request: 'Review' });
  await engine.tick();
  await h.finishCurrent(run.id, 0, 'Review the brief.\nASK: What would you change?');
  await engine.tick();
  await engine.syncReviews();
  await engine.syncReviews();
  await engine.syncReviews();
  const saved = await h.getRun(run.id);
  assert.equal(saved.pending.length, 1);
  assert.equal(saved.requests[0].answer?.text, 'Direct answer');
  assert.deepEqual(withdrawn, [['ask/q1']]);
  assert.equal(saved.requests[0].review?.settled, true);
});

describe('engine quota questions (unit 3)', () => {
  const START = Date.parse('2026-12-14T16:26:08.477Z');
  const RESETS_AT = 1797280200;
  const RESET = '2026-12-14T20:30:00.000Z';
  const MIN = 60_000;
  const realClaude = createHarnessAdapters().get('claude');

  async function askHarness(opts: Parameters<typeof harness>[0] = {}) {
    let time = START;
    const h = await harness({ ...opts, now: () => time });
    for (const [model, fallback] of [['opus', 'gpt-6-astra'], ['fable', 'gpt-6-astra'], ['gpt-6-astra', 'opus']]) h.broker.fallbacks.set(model, fallback);
    h.claude.readFailure = realClaude.readFailure!;
    h.claude.readSession = realClaude.readSession;
    h.claude.readSessionTokens = realClaude.readSessionTokens!;
    return { ...h, advance: (ms: number) => { time += ms; }, now: () => time, iso: (ms = 0) => new Date(time + ms).toISOString() };
  }
  type AskHarness = Awaited<ReturnType<typeof askHarness>>;

  async function end(
    h: AskHarness, runId: string, index: number,
    opts: { ms: number; session?: string; limit?: boolean; resetsAt?: number | null; output?: string; tick?: boolean; tokens?: { input: number; output: number } },
  ) {
    h.advance(opts.ms);
    const log = claudeLog(opts.session as string, {
      ...(opts.limit ? { limit: { resetsAt: opts.resetsAt === undefined ? RESETS_AT : opts.resetsAt } } : { text: opts.output }),
      ...(opts.tokens ? { tokens: opts.tokens } : {}),
    });
    await writeFile(path.join(h.store.stepDir(runId, index), 'log.txt'), log);
    const dir = await h.finishAt(runId, index, opts.limit ? 1 : 0, opts.output);
    if (opts.tick !== false) await h.engine.tick();
  }

  const quotaOf = (r: Run) => r.requests.filter((q) => q.purpose === 'quota');
  const settle = () => agentStep('settle', { name: 'Settle design', model: 'fable', effort: 'xhigh' });
  const settleTitle = (minutes: string) =>
    `Settle design used ${minutes} on fable with claude-work. Wait until 20:30 UTC on 14 Dec to try this session again, switch now to a fresh session with the files, or stop the whole run?`;

  test('U3.1, U3.2, Q2.T, Q4.T: Settle design worked 33 minutes, so it asks; its sibling goes on; nothing retries until the owner chooses', async () => {
    const h = await askHarness({ onRequest: 'notify' });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('notes', 'notes'), settle(), gateway('join', 'join'), agentStep('done')],
      [edge('split', 'notes'), edge('split', 'settle'), edge('notes', 'join'), edge('settle', 'join'), edge('join', 'done')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history.map((r) => [r.stepName, r.startedAt]), [
      ['Split', new Date(START).toISOString()], ['NOTES', new Date(START).toISOString()], ['Settle design', new Date(START).toISOString()],
    ], 'every stamp reads the injected clock');
    await writeFile(path.join(h.store.stepDir(run.id, 1), 'log.txt'), 'Notes.\nVARS: {"shared":"sibling"}');
    h.workload.finishStep(h.store.stepDir(run.id, 1), 0);
    await end(h, run.id, 2, {
      ms: 33 * MIN + 2_137, session: 'settle-design-0001', limit: true, tokens: { input: 9000, output: 700 },
      output: 'Half done.\nVARS: {"shared":"wrong"}\nOUTCOME: ok\nASK: ignore this partial request',
    });

    const r = await h.getRun(run.id);
    const failed = r.history[2];
    assert.deepEqual(failed.failure, { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: RESET });
    assert.deepEqual([failed.runner?.model, failed.runner?.account, failed.session, failed.report], ['fable', 'claude-work', 'settle-design-0001', { vars: {} }]);
    assert.deepEqual(failed.tokens, { input: 9000, output: 700 });
    assert.equal(failed.finishedAt, new Date(START + 33 * MIN + 2_137).toISOString());
    assert.equal(r.current.vars.shared, 'sibling', 'a partial VARS never overwrites a sibling');
    const [question] = quotaOf(r);
    assert.deepEqual(
      { title: question.title, options: question.options, to: question.to, stepIndex: question.stepIndex, status: question.status },
      { title: settleTitle('33 minutes'), options: ['Wait', 'Switch now', 'Stop'], to: 'user', stepIndex: 2, status: 'open' },
    );
    assert.equal(r.requests.length, 1, "the partial ASK raised no request");
    assert.equal(failed.asked, question.id);
    assert.deepEqual(r.pending, [], 'no retry until the owner chooses');
    assert.deepEqual(Object.values(r.joins), [{ 'notes->join:always': 1 }], 'the sibling arrived at the join');
    assert.equal(r.status, 'waiting');
    assert.deepEqual(h.broker.requests.map((q) => q.key), [`${run.id}/2`], 'no lookup for another attempt');
    const report = h.broker.reports.find((x) => x.assignmentId === failed.runner?.assignmentId)?.report;
    assert.deepEqual([report?.status, report?.failure], ['failed', { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT }]);
    assert.deepEqual(h.notified.map((n) => [n.env.WF_REQUEST_ID, n.stored?.requests.length]), [[question.id, 1]], 'announced once, after the save');

    await h.engine.tick();
    await h.engine.tick();
    const again = await h.getRun(run.id);
    assert.equal(again.requests.length, 1, 'later ticks open no second question');
    assert.equal(again.history.length, 3);
    assert.equal(h.notified.length, 1);
  });

  test('U3.2, Q1.T: one millisecond under the threshold switches by itself; equality asks', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow([agentStep('review', { name: 'Review' })], []);
    const short = await h.start(wf);
    await h.engine.tick();
    await end(h, short.id, 0, { ms: 600_000 - 1, session: 'review-0002', limit: true });
    let r = await h.getRun(short.id);
    assert.equal(r.requests.length, 0);
    assert.deepEqual([r.history[1]?.retry, r.history[1]?.runner?.account], [{ kind: 'fresh', of: 0, resumed: false }, 'claude-personal']);

    const long = await h.start(wf);
    await h.engine.tick();
    await end(h, long.id, 0, { ms: 600_000, session: 'review-0003', limit: true });
    r = await h.getRun(long.id);
    assert.equal(quotaOf(r).length, 1);
    assert.match(quotaOf(r)[0].title, /^Review used 10 minutes on opus with claude-work\. /);
    assert.equal(r.history.length, 1);
  });

  test('U3.2, Q3.S, Q3.P: a short resumed turn adds its session\'s earlier time; the wait for an answer or a reset never counts', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow([agentStep('plan', { name: 'Plan' })], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 8 * MIN, session: 'plan-s', output: 'Which page size?\nASK: Page size?' });
    let r = await h.getRun(run.id);
    h.advance(3 * 3_600_000);
    await h.engine.answer(r.requests[0].id, { text: '20' });
    await h.engine.tick();
    await end(h, run.id, 1, { ms: 3 * MIN, session: 'plan-s', limit: true });
    r = await h.getRun(run.id);
    assert.equal(r.history[1].continues?.resumed, true);
    assert.match(quotaOf(r)[0].title, /^Plan used 11 minutes on opus with claude-work\. Wait until 20:30 UTC on 14 Dec to try this session again/);

    await h.engine.answer(quotaOf(r)[0].id, { option: 'Wait', text: '' });
    h.advance(Date.parse(RESET) - h.now());
    await h.engine.tick();
    await end(h, run.id, 2, { ms: 1 * MIN, session: 'plan-s', limit: true, resetsAt: RESETS_AT + 3_600 });
    r = await h.getRun(run.id);
    assert.deepEqual(r.history[2].retry, { kind: 'wait', of: 1, resumed: true });
    assert.match(quotaOf(r)[1].title, /^Plan used 12 minutes .* Wait until 21:30 UTC on 14 Dec /);
  });

  test('Q3.L, Q3.T: attempts without a token count alone, and sibling sessions that end together stay apart', async () => {
    const h = await askHarness();
    const lone = await h.start(await h.addWorkflow([agentStep('lone', { name: 'Lone' })], []));
    await h.engine.tick();
    await end(h, lone.id, 0, { ms: 6 * MIN, limit: true });
    await end(h, lone.id, 1, { ms: 6 * MIN, limit: true });
    let r = await h.getRun(lone.id);
    assert.equal(r.history[0].session, undefined);
    assert.equal(r.requests.length, 0, 'two token-less attempts of 6 minutes are not one session of 12');
    assert.deepEqual(r.history.map((x) => x.retry?.of), [undefined, 0, 1]);

    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), scriptStep('after', 'true')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'after')],
      'split',
    );
    const pair = await h.start(wf);
    await h.engine.tick();
    h.advance(8 * MIN);
    for (const [index, session] of [[1, 'a-session'], [2, 'b-session']] as const) {
      await writeFile(path.join(h.store.stepDir(pair.id, index), 'log.txt'), claudeLog(session, { limit: { resetsAt: RESETS_AT } }));
      await h.finishAt(pair.id, index, 1);
    }
    await h.engine.tick();
    r = await h.getRun(pair.id);
    assert.equal(r.requests.length, 0, 'two sessions of 8 minutes each switch by themselves');
    assert.deepEqual(r.history.slice(3).map((x) => [x.stepId, x.retry]), [
      ['a', { kind: 'fresh', of: 1, resumed: false }], ['b', { kind: 'fresh', of: 2, resumed: false }],
    ]);
  });

  test('U3.2: a resumed turn that saved no token asks, says the time is unknown and that Wait starts again with the files', async () => {
    const h = await askHarness();
    const run = await h.start(await h.addWorkflow([agentStep('plan', { name: 'Plan' })], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 1 * MIN, session: 'plan-s', output: 'ASK: Go on?' });
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'yes' });
    await h.engine.tick();
    await end(h, run.id, 1, { ms: 1 * MIN, limit: true, resetsAt: null });
    const r = await h.getRun(run.id);
    assert.equal(r.history[1].continues?.resumed, true);
    assert.equal(r.history[1].session, undefined);
    const check = new Date(Date.parse(r.history[1].finishedAt!) + 300_000).toISOString().slice(11, 16);
    assert.equal(quotaOf(r)[0].title,
      `Plan used an unknown time on opus with claude-work. No session token was saved, so Wait to check again at ${check} UTC on 14 Dec (no reset time is known) starts again on claude-work with the files, switch now to a fresh session with the files, or stop the whole run?`);
  });

  test('U3.2: a step that may not ask and an answered continuation each ask once; the choice keeps the workflow answer, never the note', async () => {
    const h = await askHarness();
    const quiet = await h.start(await h.addWorkflow([agentStep('silent', { name: 'Silent', ask: false })], []));
    await h.engine.tick();
    await end(h, quiet.id, 0, { ms: 12 * MIN, session: 'silent-s', limit: true });
    assert.equal(quotaOf(await h.getRun(quiet.id)).length, 1, 'ask: false still asks the owner about quota');

    const run = await h.start(await h.addWorkflow([agentStep('plan', { name: 'Plan' })], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 11 * MIN, session: 'plan-s', output: 'ASK: {"title":"Size?","options":["10","20"]}' });
    const asked = (await h.getRun(run.id)).requests[0];
    await h.engine.answer(asked.id, { option: '20', text: 'twenty' });
    await h.engine.tick();
    await end(h, run.id, 1, { ms: 1 * MIN, session: 'plan-s', limit: true });
    let r = await h.getRun(run.id);
    assert.equal(quotaOf(r).length, 1);
    await h.engine.answer(quotaOf(r)[0].id, { option: 'switch NOW', text: 'my private note' });
    r = await h.getRun(run.id);
    assert.deepEqual(quotaOf(r)[0].answer && [quotaOf(r)[0].answer!.option, quotaOf(r)[0].answer!.text], ['Switch now', 'my private note']);
    assert.deepEqual(r.pending, [{ stepId: 'plan', from: 0, answer: asked.id, retry: { kind: 'fresh', stepIndex: 1 } }]);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([continuedRequest(r.history[2]), r.history[2].retry], [asked.id, { kind: 'fresh', of: 1, resumed: false }]);
    const prompt = await h.promptOf(run.id, 2);
    assert.match(prompt, /Chosen option: 20/);
    assert.doesNotMatch(prompt, /my private note|Switch now/);
    assert.equal(h.workload.launched(run.id, 2)?.env?.WF_ANSWER, 'twenty');
    assert.equal(quotaOf(r).length, 1, 'still one question');
  });

  async function unsaved(h: AskHarness, runId: string, fn: () => Promise<void>): Promise<Run> {
    const before = structuredClone(h.store.runs.items.get(runId)!);
    await fn();
    const lost = structuredClone(h.store.runs.items.get(runId)!);
    h.store.runs.items.set(runId, before);
    return lost;
  }

  test('Q2.C, Q3.C, Q3.D, Q4.C: an exit Rails did not save is read once after a restart, to the same decision; a saved question opens no second one', async () => {
    const h = await askHarness();
    const run = await h.start(await h.addWorkflow([agentStep('review', { name: 'Review' })], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 33 * MIN, session: 'review-s', limit: true, tick: false });
    const lost = await unsaved(h, run.id, () => h.engine.tick());
    assert.match(quotaOf(lost)[0]?.title ?? '', /^Review used 33 minutes /);
    assert.equal((await h.getRun(run.id)).history[0].status, 'running', 'the restart finds the exit unprocessed');

    h.advance(1 * MIN);
    const restarted = createEngine(h.deps);
    await restarted.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.history.length, 1);
    assert.deepEqual(r.history[0].failure, { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: RESET });
    assert.equal(r.requests.length, 1);
    assert.match(quotaOf(r)[0].title, /^Review used 33 minutes /, 'downtime after the exit adds no work');

    const lookups = h.broker.requests.length;
    const again = createEngine(h.deps);
    await again.tick();
    await again.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.requests.length, r.history.length, r.pending, h.broker.requests.length], [1, 1, [], lookups]);
  });

  test('downtime past the quota threshold cannot change a two-minute refusal to a long session', async () => {
    const h = await askHarness();
    const run = await h.start(await h.addWorkflow([agentStep('review')], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 2 * MIN, session: 'short', limit: true, tick: false });
    const stopped = h.iso();
    h.advance(13 * MIN);
    await createEngine(h.deps).tick();
    const saved = await h.getRun(run.id);
    assert.equal(saved.history[0].finishedAt, stopped);
    assert.equal(quotaOf(saved).length, 0);
    assert.equal(saved.history[1]?.runner?.account, 'claude-personal');
  });

  test('Q2.W, Q3.W, Q4.D: ticks that overlap classify one exit once and count its tokens once', async () => {
    const h = await askHarness();
    const run = await h.start(await h.addWorkflow([agentStep('review', { name: 'Review' })], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 20 * MIN, session: 'review-s', limit: true, tick: false, tokens: { input: 5000, output: 300 } });
    await Promise.all([h.engine.tick(), h.engine.tick(), h.engine.syncReviews(), h.engine.tick()]);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual([r.requests.length, r.history.length, r.pending.length], [1, 1, 0]);
    assert.deepEqual(r.history[0].tokens, { input: 5000, output: 300 });
    assert.equal(h.broker.reports.filter((x) => x.report.failure?.kind === 'usage_limit').length, 1);
  });

  test('Q2.L: a Claude exit without a structured usage limit is an ordinary failure and takes its error edge', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow([agentStep('review', { name: 'Review' }), scriptStep('fix', 'true')], [edge('review', 'fix', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    h.advance(30 * MIN);
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'log.txt'), `${CLAUDE_LIMIT_TEXT}\nError: something else\n`);
    await h.finishAt(run.id, 0, 1);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].failure, undefined);
    assert.deepEqual([r.requests.length, r.history[1]?.stepId], [0, 'fix']);
  });

  test('Q2.P: Pause keeps the failure and holds its fresh attempt; a limit that exits after Cancel queues nothing', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow([agentStep('review', { name: 'Review' })], []);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.engine.pause(run.id);
    await end(h, run.id, 0, { ms: 3 * MIN, session: 'review-s', limit: true });
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history.length, r.history[0].failure?.kind], ['paused', 1, 'usage_limit']);
    assert.deepEqual(r.pending.map((e) => e.retry), [{ kind: 'fresh', stepIndex: 0 }]);
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history[1]?.retry?.of, 0);

    const late = await h.start(wf);
    await h.engine.tick();
    await h.engine.cancel(late.id);
    h.advance(30 * MIN);
    const dir = h.store.stepDir(late.id, 0);
    await writeFile(path.join(dir, 'log.txt'), claudeLog('late-s', { limit: { resetsAt: RESETS_AT } }));
    h.workload.finishStep(dir, 1);
    await h.engine.tick();
    r = await h.getRun(late.id);
    assert.deepEqual([r.status, r.history[0].error, r.history[0].failure, r.pending, r.requests], ['cancelled', 'cancelled', undefined, [], []]);
  });

  test('Q4.P, Q4.W: two limits that end together open two linked questions; Pause holds a choice; Cancel closes what is open', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), scriptStep('c', 'c'), gateway('join', 'join'), scriptStep('after', 'true')],
      [edge('split', 'a'), edge('split', 'b'), edge('split', 'c'), edge('a', 'join'), edge('b', 'join'), edge('c', 'join'), edge('join', 'after')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    h.advance(12 * MIN);
    for (const [index, session] of [[1, 'a-s'], [2, 'b-s']] as const) {
      await writeFile(path.join(h.store.stepDir(run.id, index), 'log.txt'), claudeLog(session, { limit: { resetsAt: RESETS_AT } }));
      await h.finishAt(run.id, index, 1);
    }
    await h.engine.tick();
    let r = await h.getRun(run.id);
    const [qa, qb] = quotaOf(r);
    assert.notEqual(qa.id, qb.id);
    assert.deepEqual([r.history[1].asked, r.history[2].asked, qa.stepIndex, qb.stepIndex], [qa.id, qb.id, 1, 2]);
    assert.deepEqual([r.status, r.history[3].status], ['running', 'running'], 'the sibling still runs');

    await h.engine.pause(run.id);
    h.advance(Date.parse(RESET) - h.now() + 1);
    await h.engine.answer(qa.id, { option: 'Wait', text: '' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history.length, r.pending.map((e) => e.retry)], [4, [{ kind: 'wait', stepIndex: 1 }]], 'a due Wait does not launch while paused');

    await h.engine.cancel(run.id);
    r = await h.getRun(run.id);
    assert.deepEqual(r.requests.map((q) => q.status), ['answered', 'cancelled']);
    assert.deepEqual([r.status, r.pending, r.history[3].error], ['cancelled', [], 'cancelled']);
  });

  test("Q4.S: a step's own question with the same words is no quota question: Stop goes to the step, and it may be declined", async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow([agentStep('plan', { name: 'Plan' })], []);
    const run = await h.start(wf);
    await h.engine.tick();
    const ask = 'ASK: {"title":"Wait, switch now or stop the whole run?","options":["Wait","Switch now","Stop"]}';
    await end(h, run.id, 0, { ms: 30 * MIN, session: 'plan-s', output: ask });
    let r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].purpose, r.requests[0].options], [undefined, ['Wait', 'Switch now', 'Stop']]);
    await h.engine.answer(r.requests[0].id, { option: 'Stop', text: '' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, continuedRequest(r.history[1])], ['running', r.requests[0].id]);

    const other = await h.start(wf);
    await h.engine.tick();
    await end(h, other.id, 0, { ms: 1 * MIN, session: 'plan-t', output: ask });
    await quiet(() => h.engine.decline((h.store.runs.items.get(other.id)!).requests[0].id));
    assert.equal((await h.getRun(other.id)).status, 'failed');
  });

  async function longLimit(h: AskHarness, wf?: Workflow) {
    const run = await h.start(wf ?? await h.addWorkflow([settle()], []));
    await h.engine.tick();
    const index = (await h.getRun(run.id)).history.find((x) => x.stepId === 'settle')!.index;
    await end(h, run.id, index, { ms: 33 * MIN, session: 'settle-design-0001', limit: true });
    const question = quotaOf(await h.getRun(run.id))[0];
    assert.ok(question, 'Settle design asks');
    return { run, question, index };
  }

  test('U3.3, Q5.S: Wait tries only the old login at the reset and resumes the session; the note never reaches a step', async () => {
    const h = await askHarness();
    const { run, question } = await longLimit(h);
    await h.engine.answer(question.id, { option: 'wait', text: 'take your time' });
    let r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].status, r.requests[0].answer?.option, r.requests[0].answer?.text, r.status], ['answered', 'Wait', 'take your time', 'running']);
    assert.deepEqual(r.pending, [{
      stepId: 'settle', retry: { kind: 'wait', stepIndex: 0 },
      selection: { kind: 'waiting', notBefore: RESET, reason: `wait for claude-work to reset at ${RESET}` },
    }]);
    h.advance(Date.parse(RESET) - h.now() - 1);
    await h.engine.tick();
    assert.deepEqual([(await h.getRun(run.id)).history.length, h.broker.requests.length], [1, 1], 'nothing asks before the reset');
    h.advance(1);
    await h.engine.tick();
    r = await h.getRun(run.id);
    const { key, ...asked } = h.broker.requests[1];
    assert.match(key, new RegExp(`^${run.id}/1/`), 'a lookup after a wait asks under a new key');
    assert.deepEqual(asked, { model: 'fable', effort: 'xhigh', pin: { harness: 'claude', account: 'claude-work' } });
    assert.deepEqual([r.history[1].retry, r.history[1].runner?.account], [{ kind: 'wait', of: 0, resumed: true }, 'claude-work']);
    assert.deepEqual(h.claude.resumes.map((x) => x.session), ['settle-design-0001']);
    assert.doesNotMatch(await h.promptOf(run.id, 1), /take your time/);
    assert.equal(h.workload.launched(run.id, 1)?.env?.WF_ANSWER, undefined);
  });

  test('U3.3, Q5.T: Switch now asks at once for a fresh session on another login; a late Switch still skips the spent login; a late Wait is due now', async () => {
    const h = await askHarness();
    const now = await longLimit(h);
    await h.engine.answer(now.question.id, { option: 'Switch now', text: '' });
    await h.engine.tick();
    let r = await h.getRun(now.run.id);
    assert.deepEqual(h.broker.requests.at(-1), { key: `${now.run.id}/1`, model: 'fable', effort: 'xhigh', blocked: [{ account: 'claude-work', until: RESET }] });
    assert.deepEqual([r.history[1].retry, r.history[1].runner?.account], [{ kind: 'fresh', of: 0, resumed: false }, 'claude-personal']);
    assert.doesNotMatch(h.workload.launched(now.run.id, 1)?.command ?? '', /--resume/);

    const late = await longLimit(h);
    h.advance(Date.parse(RESET) - h.now() + 60_000);
    await h.engine.answer(late.question.id, { option: 'Switch now', text: '' });
    await h.engine.tick();
    r = await h.getRun(late.run.id);
    assert.deepEqual(h.broker.requests.at(-1)?.blocked, [{ account: 'claude-work', until: h.iso(300_000) }]);
    assert.equal(r.history[1].runner?.account, 'claude-personal');

    const wait = await longLimit(h);
    h.advance(10 * 3_600_000);
    await h.engine.answer(wait.question.id, { option: 'Wait', text: '' });
    await h.engine.tick();
    r = await h.getRun(wait.run.id);
    assert.deepEqual([r.history[1]?.retry, r.history[1]?.runner?.account], [{ kind: 'wait', of: 0, resumed: true }, 'claude-work']);
  });

  test('U3.4, Q5.C, Q5.D: only one of the three choices answers; the answer and its attempt are saved together; a second answer conflicts', async () => {
    const h = await askHarness();
    const { run, question } = await longLimit(h);
    await rejectsWithStatus(h.engine.answer(question.id, { text: 'please wait' }), 400);
    await rejectsWithStatus(h.engine.answer(question.id, { option: 'Maybe', text: '' }), 400);
    await rejectsWithStatus(h.engine.decline(question.id), 409);
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('disk full'); };
    await assert.rejects(h.engine.answer(question.id, { option: 'Wait', text: 'a note' }), /disk full/);
    h.store.runs.put = put;
    let r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].status, r.pending, r.status], ['open', [], 'waiting'], 'neither the answer nor its attempt was saved');

    const saves: Run[] = [];
    h.store.runs.put = async (saved) => { saves.push(structuredClone(saved)); await put(saved); };
    await h.engine.answer(question.id, { option: 'Wait', text: 'a note' });
    h.store.runs.put = put;
    assert.ok(saves.length > 0);
    assert.ok(saves.every((x) => (x.requests[0].status === 'answered') === (x.pending.length === 1)), 'no save holds the answer without its attempt');
    r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].status, r.pending.map((e) => e.retry)], ['answered', [{ kind: 'wait', stepIndex: 0 }]]);
    await rejectsWithStatus(h.engine.answer(question.id, { option: 'Switch now', text: '' }), 409);
    r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].answer?.option, r.requests[0].answer?.text, r.pending.length], ['Wait', 'a note', 1]);
  });

  test('Q5.P: a choice made while a pause is requested waits for Resume', async () => {
    const h = await askHarness();
    const run = await h.start(await h.addWorkflow([settle()], []));
    await h.engine.tick();
    await h.engine.pause(run.id);
    await end(h, run.id, 0, { ms: 33 * MIN, session: 'settle-s', limit: true });
    let r = await h.getRun(run.id);
    assert.equal(r.status, 'waiting');
    await h.engine.answer(quotaOf(r)[0].id, { option: 'Switch now', text: '' });
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history.length, r.pending.length], ['paused', 1, 1]);
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history[1]?.retry, { kind: 'fresh', of: 0, resumed: false });
  });

  async function interruptedStop(h: AskHarness, questionId: string) {
    const put = h.store.runs.put.bind(h.store.runs);
    const { stop } = h.workload;
    h.workload.stop = async (ref) => {
      h.store.runs.put = async () => { throw new Error('rails died'); };
      return stop(ref);
    };
    const { value } = await capture(() => h.engine.answer(questionId, { option: 'Stop', text: '' }));
    assert.deepEqual([value.status, value.ending?.kind], ['running', 'cancel'], 'the answer and the decision are saved');
    h.store.runs.put = put;
    h.workload.stop = stop;
    return createEngine(h.deps);
  }

  /** A Stop as Rails saved it before runs had an ending, when it died before it stopped anything. */
  async function olderStop(h: AskHarness, runId: string, questionId: string) {
    const run = await h.getRun(runId);
    const question = run.requests.find((q) => q.id === questionId)!;
    Object.assign(question, { status: 'answered', answer: { option: 'Stop', text: '' }, answeredAt: h.iso() });
    Object.assign(run, { status: 'running', pauseRequested: true });
    await h.store.runs.put(run);
    return createEngine(h.deps);
  }

  async function stopScene(h: AskHarness) {
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), settle(), scriptStep('rescue', 'true'), scriptStep('after', 'true')],
      [edge('split', 'a'), edge('split', 'b'), edge('split', 'settle'), edge('a', 'rescue', onError), edge('b', 'after')],
      'split',
    );
    return longLimit(h, wf);
  }

  test('U3.3, Q6.C, Q6.T: a Stop cut off after the kill ends cancelled on restart, before a dead sibling or a finished one can queue work', async () => {
    const h = await askHarness();
    const { run, question } = await stopScene(h);
    const restarted = await interruptedStop(h, question.id);
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.ending?.kind, r.requests[0].answer?.option, r.history.filter((x) => x.status === 'running').length], ['running', 'cancel', 'Stop', 2]);
    h.workload.finishStep(h.store.stepDir(run.id, 2), 0);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.pending, r.joins, r.history.length], ['cancelled', [], {}, 4]);
    assert.deepEqual(r.history.slice(1, 3).map((x) => [x.stepId, x.status, x.error]), [['a', 'failed', 'cancelled'], ['b', 'failed', 'cancelled']]);
    const stopped = new Set([r.history[1].runner?.assignmentId, r.history[2].runner?.assignmentId]);
    const reports = h.broker.reports.filter((x) => stopped.has(x.assignmentId)).map((x) => x.report.status);
    assert.ok(reports.length >= 2 && reports.every((status) => status === 'cancelled'), `the siblings are reported cancelled, never failed: ${reports}`);
    await restarted.tick();
    assert.equal((await h.getRun(run.id)).history.length, 4, 'no rescue ever launches');
  });

  test('Q6.P, Q6.S: Stop overrides Pause and clears queued work and other questions; an unfinished Stop ends before Resume, Pause, an answer or a tick act', async () => {
    const h = await askHarness();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('plan'), agentStep('other'), settle()],
      [edge('split', 'plan'), edge('split', 'other'), edge('split', 'settle')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await end(h, run.id, 1, { ms: 1 * MIN, session: 'plan-s', output: 'ASK: Plan size?' });
    await end(h, run.id, 2, { ms: 1 * MIN, session: 'other-s', output: 'ASK: Other size?' });
    await h.engine.pause(run.id);
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: '3' });
    await end(h, run.id, 3, { ms: 31 * MIN, session: 'settle-s', limit: true });
    let r = await h.getRun(run.id);
    assert.deepEqual([r.pending.length, r.requests.map((q) => q.status)], [1, ['answered', 'open', 'open']]);
    await h.engine.answer(quotaOf(r)[0].id, { option: 'Stop', text: 'enough' });
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.pending, r.pauseRequested, r.requests.map((q) => q.status)], ['cancelled', [], false, ['answered', 'cancelled', 'answered']]);

    for (const act of ['resume', 'pause', 'answer', 'tick'] as const) {
      const again = await longLimit(h, await h.addWorkflow([settle(), agentStep('side')], [], 'settle'));
      const side = await h.getRun(again.run.id);
      const restarted = await olderStop(h, again.run.id, again.question.id);
      if (act === 'resume') await rejectsWithStatus(restarted.resume(again.run.id), 409);
      if (act === 'pause') await rejectsWithStatus(restarted.pause(again.run.id), 409);
      if (act === 'answer') await rejectsWithStatus(restarted.answer(again.question.id, { option: 'Wait', text: '' }), 409);
      await restarted.tick();
      r = await h.getRun(again.run.id);
      assert.deepEqual([r.status, r.history.length, r.pending], ['cancelled', side.history.length, []], act);
    }
  });

  test('Q6.W: Cancel racing Stop has one terminal effect, whichever takes the lock first', async () => {
    const h = await askHarness();
    for (const first of ['stop', 'cancel'] as const) {
      const { run, question } = await stopScene(h);
      const stop = () => h.engine.answer(question.id, { option: 'Stop', text: '' });
      const cancel = () => h.engine.cancel(run.id);
      const hold = holdKill(h);
      const winner = first === 'stop' ? stop() : cancel();
      await hold.entered;
      const loser = first === 'stop' ? cancel() : stop();
      hold.release();
      const [won, lost] = await Promise.allSettled([winner, loser]);
      assert.equal(won.status, 'fulfilled', first);
      if (first === 'stop') assert.equal(lost.status === 'fulfilled' && lost.value.id, run.id, 'it is being cancelled already');
      else assert.equal(lost.status === 'rejected' && (lost.reason as EngineError).status, 409, first);
      const r = await h.getRun(run.id);
      assert.deepEqual(
        [r.status, r.requests[0].status, r.requests[0].answer?.option],
        first === 'stop' ? ['cancelled', 'answered', 'Stop'] : ['cancelled', 'cancelled', undefined],
        first,
      );
      const ids = new Set(r.history.slice(1, 3).map((x) => x.runner?.assignmentId));
      assert.deepEqual(h.broker.reports.filter((x) => ids.has(x.assignmentId)).map((x) => x.report.status), ['cancelled', 'cancelled'], `${first}: each sibling is reported once, cancelled`);
    }
  });

  test('Q6.D: a Stop whose steps cannot be confirmed stopped stays cancelled and waits; repeated cleanup changes nothing', async () => {
    const h = await askHarness();
    const { run, question } = await stopScene(h);
    const { stop } = h.workload;
    h.workload.stop = async () => ({ kind: 'unknown', reason: 'ps failed' });
    const answered = await h.engine.answer(question.id, { option: 'Stop', text: '' });
    assert.deepEqual([answered.status, answered.ending?.kind, answered.requests[0].answer?.option], ['running', 'cancel', 'Stop']);
    await rejectsWithStatus(h.engine.resume(run.id), 409);
    h.workload.stop = stop;
    h.advance(120_000);
    const restarted = createEngine(h.deps);
    await restarted.tick();
    const saved = await h.getRun(run.id);
    assert.deepEqual([saved.status, saved.error], ['cancelled', undefined]);
    await restarted.tick();
    await rejectsWithStatus(restarted.cancel(run.id), 409);
    assert.deepEqual(await h.getRun(run.id), saved);
  });

  function withInbox(h: AskHarness) {
    const inbox = {
      published: [] as { id: string; files: string[] }[],
      withdrawn: [] as string[][],
      messages: [] as Awaited<ReturnType<ReviewInbox['read']>>,
      failPublish: undefined as string | undefined,
      hold: undefined as Promise<void> | undefined,
    };
    const reviews: ReviewInbox = {
      async publish(_run, request, files) {
        inbox.published.push({ id: request.id, files });
        const failure = inbox.failPublish;
        inbox.failPublish = undefined;
        if (failure) throw new Error(failure);
        return { threadId: 'thread', messageId: `ask-${request.id}` };
      },
      async read() {
        await inbox.hold;
        return inbox.messages;
      },
      async withdraw(_request, keys) { inbox.withdrawn.push(keys); },
      async url() { return 'http://localhost:9999/#thread=thread'; },
    };
    h.engine = createEngine({ ...h.deps, reviews });
    return inbox;
  }

  function picked(request: Request, label: string, state = 'sent') {
    const ask = `ask-${request.id}`;
    return [
      { id: ask, author: { kind: 'agent' }, reply_to: null, body: '', questions: [{
        state, kind: 'single', key: 'q1', choices: request.options.map((l) => ({ label: l })),
        answer: state === 'open' ? null : { selected: [label] }, sent_reply_id: state === 'open' ? null : `reply-${request.id}`,
      }] },
      ...(state === 'open' ? [] : [{ id: `reply-${request.id}`, author: { kind: 'person' }, reply_to: ask,
        body: `Answered 1 question.\n\n## Answers to your questions\n\n1 of 1 question answered.\n\n### Q1. ${request.title}\nAnswer: ${label}` }]),
    ];
  }

  test('Q7.C, Q7.D, Q7.T: each quota question publishes alone with no files, again under its own ID after a failure; one reply queues once', async () => {
    const h = await askHarness({ onRequest: 'notify' });
    const inbox = withInbox(h);
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b')], [edge('split', 'a'), edge('split', 'b')], 'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    h.advance(12 * MIN);
    for (const [index, session] of [[1, 'a-s'], [2, 'b-s']] as const) {
      await writeFile(path.join(h.store.stepDir(run.id, index), 'log.txt'), claudeLog(session, { limit: { resetsAt: RESETS_AT } }));
      await h.finishAt(run.id, index, 1);
    }
    await h.engine.tick();
    const [qa, qb] = quotaOf(await h.getRun(run.id));
    assert.deepEqual(h.notified.map((n) => n.env.WF_REQUEST_ID), [qa.id, qb.id]);
    inbox.failPublish = 'Inbox is down';
    await h.engine.syncReviews();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.requests.map((q) => [q.review?.error, q.review?.messageId]), [['Inbox is down', undefined], [undefined, `ask-${qb.id}`]]);
    await h.engine.syncReviews();
    assert.deepEqual(inbox.published, [{ id: qa.id, files: [] }, { id: qb.id, files: [] }, { id: qa.id, files: [] }]);
    assert.equal(existsSync(path.join(h.store.stepDir(run.id, 1), 'review')), false, 'no review files are made');

    inbox.messages = picked(qa, 'Switch now');
    await h.engine.syncReviews();
    await Promise.all([h.engine.syncReviews(), h.engine.syncReviews()]);
    r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].answer?.option, r.requests[0].review?.settled, r.pending.map((e) => e.retry)], ['Switch now', true, [{ kind: 'fresh', stepIndex: 1 }]]);
  });

  test('Q7.T: a quota question closed in the tick that raised it is never announced', async () => {
    const h = await askHarness({ onRequest: 'notify' });
    const wf = await h.addWorkflow([gateway('split', 'split'), agentStep('a'), agentStep('b')], [edge('split', 'a'), edge('split', 'b')], 'split');
    const run = await h.start(wf);
    await h.engine.tick();
    h.advance(12 * MIN);
    await writeFile(path.join(h.store.stepDir(run.id, 1), 'log.txt'), claudeLog('a-s', { limit: { resetsAt: RESETS_AT } }));
    await h.finishAt(run.id, 1, 1);
    await h.finishAt(run.id, 2, 1);
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.requests.map((q) => q.status)], ['failed', ['cancelled']]);
    assert.deepEqual(h.notified, []);
  });

  test('Q5.W, Q7.W: a Rails answer and an Inbox reply race for one question; whichever lands first acts, once', async () => {
    const h = await askHarness();
    const inbox = withInbox(h);
    const first = await longLimit(h);
    await h.engine.syncReviews();
    let release!: () => void;
    inbox.hold = new Promise((resolve) => { release = resolve; });
    inbox.messages = picked(first.question, 'Stop');
    const sync = h.engine.syncReviews();
    await h.engine.answer(first.question.id, { option: 'Switch now', text: '' });
    release();
    await sync;
    inbox.hold = undefined;
    let r = await h.getRun(first.run.id);
    assert.deepEqual([r.status, r.requests[0].answer?.option, r.pending.map((e) => e.retry)], ['running', 'Switch now', [{ kind: 'fresh', stepIndex: 0 }]]);

    const second = await longLimit(h);
    await h.engine.syncReviews();
    inbox.messages = picked(second.question, 'Wait');
    const put = h.store.runs.put.bind(h.store.runs);
    let saving!: () => void;
    let saved!: () => void;
    const inLock = new Promise<void>((resolve) => { saving = resolve; });
    const gate = new Promise<void>((resolve) => { saved = resolve; });
    h.store.runs.put = async (item) => {
      if (item.id === second.run.id) {
        h.store.runs.put = put;
        saving();
        await gate;
      }
      await put(item);
    };
    const imported = h.engine.syncReviews();
    await inLock;
    const stop = h.engine.answer(second.question.id, { option: 'Stop', text: '' });
    await new Promise((resolve) => setImmediate(resolve));
    saved();
    const [, railsStop] = await Promise.allSettled([imported, stop]);
    assert.equal(railsStop.status === 'rejected' && (railsStop.reason as EngineError).status, 409);
    r = await h.getRun(second.run.id);
    assert.deepEqual([r.status, r.requests[0].status, r.requests[0].answer?.option, r.requests[0].review?.settled], ['running', 'answered', 'Wait', true]);
    assert.deepEqual(r.pending, [{
      stepId: 'settle', retry: { kind: 'wait', stepIndex: second.index },
      selection: { kind: 'waiting', notBefore: RESET, reason: `wait for claude-work to reset at ${RESET}` },
    }]);
  });

  test('Q7.P, Q7.S: a closed quota question is withdrawn and a late reply does nothing; a reply that is not one exact pick shows an error', async () => {
    const h = await askHarness();
    const inbox = withInbox(h);
    const { run, question } = await longLimit(h);
    await h.engine.syncReviews();
    inbox.messages = picked(question, 'Stop').map((m) => m.questions
      ? { ...m, questions: m.questions.map((q) => ({ ...q, choices: [{ label: 'Stop' }, { label: 'Wait' }, { label: 'Switch now' }] })) }
      : m);
    await h.engine.syncReviews();
    let r = await h.getRun(run.id);
    assert.match(r.requests[0].review?.error ?? '', /Choose exactly one of Wait, Switch now, Stop/);
    assert.deepEqual([r.status, r.requests[0].status], ['waiting', 'open'], 'the Rails form stays');

    inbox.messages = picked(question, 'Wait', 'open');
    await h.engine.answer(question.id, { option: 'Wait', text: '' });
    await h.engine.syncReviews();
    assert.deepEqual(inbox.withdrawn, [[`ask-${question.id}/q1`]]);
    inbox.messages = picked(question, 'Stop');
    await h.engine.syncReviews();
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.requests[0].answer?.option, r.pending.length, r.requests[0].review?.settled], ['running', 'Wait', 1, true]);
  });

  for (const channel of ['Rails', 'Inbox']) test(channel + ' Stop saves only the answer and final cancellation', async () => {
    const h = await askHarness();
    const inbox = withInbox(h);
    const { run, question } = await stopScene(h);
    if (channel === 'Inbox') await h.engine.syncReviews();
    const put = h.store.runs.put.bind(h.store.runs);
    const statuses: string[] = [];
    h.store.runs.put = async stored => {
      statuses.push(stored.status);
      if (statuses.length > 2) throw new Error('unexpected write after cancellation');
      await put(stored);
    };
    if (channel === 'Inbox') {
      inbox.messages = picked(question, 'Stop');
      await h.engine.syncReviews();
    } else await h.engine.answer(question.id, { option: 'Stop', text: '' });
    assert.deepEqual(statuses, ['running', 'cancelled']);
    assert.equal((await h.getRun(run.id)).status, 'cancelled');
  });

  test('U3.3: an Inbox Stop cancels the run as a Rails Stop does', async () => {
    const h = await askHarness();
    const inbox = withInbox(h);
    const { run, question } = await stopScene(h);
    await h.engine.syncReviews();
    inbox.messages = picked(question, 'Stop');
    await h.engine.syncReviews();
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.requests[0].answer?.option, r.requests[0].review?.settled, r.pending], ['cancelled', 'Stop', true, []]);
    assert.deepEqual(h.workload.live(run.id), []);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).history.length, 4);
  });

  test('Q6.S: an Inbox reply to another question of a run with an unfinished Stop ends the Stop first; nothing is queued', async () => {
    const h = await askHarness();
    withInbox(h);
    const wf = await h.addWorkflow([gateway('split', 'split'), agentStep('a'), agentStep('b')], [edge('split', 'a'), edge('split', 'b')], 'split');
    const run = await h.start(wf);
    await h.engine.tick();
    h.advance(12 * MIN);
    for (const [index, session] of [[1, 'a-s'], [2, 'b-s']] as const) {
      await writeFile(path.join(h.store.stepDir(run.id, index), 'log.txt'), claudeLog(session, { limit: { resetsAt: RESETS_AT } }));
      await h.finishAt(run.id, index, 1);
    }
    await h.engine.tick();
    await h.engine.syncReviews();
    const [qa, qb] = quotaOf(await h.getRun(run.id));
    await olderStop(h, run.id, qb.id);
    const inbox = withInbox(h);
    inbox.messages = picked(qa, 'Switch now');
    await h.engine.syncReviews();
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(
      [r.status, r.requests.map((q) => [q.status, q.answer?.option]), r.pending],
      ['cancelled', [['cancelled', undefined], ['answered', 'Stop']], []],
    );
  });

  test('Q1.S, Q1.D: zero always asks, and a saved question stays as asked when the threshold changes', async () => {
    const h = await askHarness({ quotaAskAfterMs: 0 });
    const run = await h.start(await h.addWorkflow([agentStep('review', { name: 'Review' })], []));
    await h.engine.tick();
    await end(h, run.id, 0, { ms: 0, session: 'review-s', limit: true });
    const asked = structuredClone(quotaOf(await h.getRun(run.id))[0]);
    assert.match(asked.title, /^Review used less than a minute on opus/);
    const later = createEngine({ ...h.deps, config: { ...h.config, quotaAskAfterMs: 36_000_000 } });
    await later.tick();
    await later.tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(quotaOf(r), [asked]);
    assert.deepEqual([r.pending, r.history.length], [[], 1]);
  });
});

describe('engine resume after a failure (unit 4)', () => {
  const START = Date.parse('2026-12-15T09:00:00.000Z');

  async function clocked(opts: Parameters<typeof harness>[0] = {}) {
    let time = START;
    const h = await harness({ ...opts, now: () => time });
    return { ...h, advance: (ms: number) => { time += ms; }, iso: (ms = 0) => new Date(time + ms).toISOString() };
  }
  type Clocked = Awaited<ReturnType<typeof clocked>>;

  const freshOf = (stepIndex: number) => ({ kind: 'fresh' as const, stepIndex });

  async function branches(h: Clocked, ids: string[], opts: { codex?: string[]; join?: boolean } = {}) {
    const join = opts.join ?? true;
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), ...ids.map((id) => (opts.codex?.includes(id) ? codexStep(id) : agentStep(id))),
        ...(join ? [gateway('join', 'join'), agentStep('solve')] : [])],
      [...ids.map((id) => edge('split', id)), ...(join ? [...ids.map((id) => edge(id, 'join')), edge('join', 'solve')] : [])],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    return run;
  }

  async function line(h: Clocked, extra: { steps?: Step[]; edges?: Edge[] } = {}) {
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('c'), ...(extra.steps ?? [])], [edge('a', 'b'), edge('b', 'c'), ...(extra.edges ?? [])]);
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'A.\nVARS: {"tries":"1"}');
    await h.engine.tick();
    return run;
  }

  async function resumed(h: Clocked, runId: string, engine = h.engine) {
    const back = await engine.resume(runId, { expectedUpdatedAt: (await h.getRun(runId)).updatedAt });
    assert.deepEqual([back.status, back.error, back.resumePoint, back.pauseRequested], ['running', undefined, undefined, false]);
    return h.getRun(runId);
  }

  test('U4.2, F1.D, F2.D: an unhandled exit keeps its inputs and counters; Resume queues one fresh attempt; failing again saves a new point', async () => {
    const h = await clocked();
    const run = await line(h);
    await h.finishAt(run.id, 1, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.pending, r.joins], ['failed', 'step exited 1', [], {}]);
    assert.deepEqual(r.resumePoint, { pending: [{ stepId: 'b', from: 0, retry: freshOf(1) }], joins: {}, reopen: [] });

    const launches = h.workload.steps.length;
    r = await resumed(h, run.id);
    assert.deepEqual(r.pending, [{ stepId: 'b', from: 0, retry: freshOf(1) }]);
    assert.equal(h.workload.steps.length, launches, 'Resume itself launches nothing');
    assert.deepEqual([r.history.length, r.current.vars.tries], [2, '1'], 'the history and the counters stay');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[2].stepId, r.history[2].retry, r.history[2].from, r.history[2].status], ['b', { kind: 'fresh', of: 1, resumed: false }, 0, 'running']);
    assert.equal(h.fsm.composed.at(-1)?.previous?.stepName, 'A');

    await h.finishAt(run.id, 2, 1, 'Broke again.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint, { pending: [{ stepId: 'b', from: 0, retry: freshOf(2) }], joins: {}, reopen: [] });
    await resumed(h, run.id);
  });

  test('a failure before the first launch resumes only for a run created under supervision', async () => {
    const h = await clocked();
    const { id } = await h.start(await h.addWorkflow([agentStep('a')], []));
    h.broker.answers.set(id + '/0', { kind: 'none', reason: 'no room' });
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.history[0].attempt, undefined);
    assert.deepEqual(failed.resumePoint?.pending, [{ stepId: 'a', retry: freshOf(0) }]);
    const old = structuredClone(failed);
    delete old.execution;
    await h.store.runs.put(old);
    const shown = { expectedUpdatedAt: failed.updatedAt };
    await assert.rejects(createEngine(h.deps).resume(id, shown), /supervised/);
    assert.deepEqual(await h.getRun(id), old);
    await h.store.runs.put(failed);
    const restarted = createEngine(h.deps);
    await restarted.resume(id, shown);
    await restarted.tick();
    assert.equal((await h.getRun(id)).history[1].attempt?.host, 'supervised');
    assert.equal(h.workload.steps.length, 1);
  });

  test('U4.2: a recorded launch failure, a permanent refusal, an unmatched success and a failed continuation each save their source', async () => {
    let h = await clocked();
    let run = await line(h);
    await h.finishAt(run.id, 1, 0, 'B.');
    h.workload.terminal = 'broken';
    await quiet(() => h.engine.tick());
    h.workload.terminal = 'ready';
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.history[2].error], ['failed', 'could not start step: the fake terminal cannot be run', 'could not start step: the fake terminal cannot be run']);
    assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'c', from: 1, retry: freshOf(2) }]);
    await resumed(h, run.id);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history[3].retry, { kind: 'fresh', of: 2, resumed: false });

    h = await clocked();
    run = await line(h);
    h.broker.answers.set(`${run.id}/2`, { kind: 'none', reason: 'no room' });
    await h.finishAt(run.id, 1, 0, 'B.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.error, r.history[2].runner, r.resumePoint?.pending], ['no runner: no room', undefined, [{ stepId: 'c', from: 1, retry: freshOf(2) }]]);
    await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[3].status, r.history[3].runner?.account, h.broker.requests.at(-1)?.key], ['running', 'claude-work', `${run.id}/3`]);

    h = await clocked();
    run = await h.start(await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('c'), agentStep('d')], [edge('a', 'b'), edge('b', 'c', on('yes')), edge('b', 'd', on('no'))]));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'A.');
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'B.\nOUTCOME: maybe');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.error, r.history[1].status, r.resumePoint?.pending], ['no edge for outcome maybe', 'succeeded', [{ stepId: 'b', from: 0, retry: freshOf(1) }]]);
    await resumed(h, run.id);
    await h.engine.tick();
    assert.deepEqual((await h.getRun(run.id)).history[2].retry, { kind: 'fresh', of: 1, resumed: false });
    assert.match(await h.promptOf(run.id, 2), /succeeded but no edge matched its outcome/);

    h = await clocked();
    run = await h.start(await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'ASK: Size?');
    await h.engine.tick();
    const asked = (await h.getRun(run.id)).requests[0];
    await h.engine.answer(asked.id, { text: '20' });
    await h.engine.tick();
    await h.finishAt(run.id, 1, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'a', from: 0, answer: asked.id, retry: freshOf(1) }]);
    await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([continuedRequest(r.history[2]), r.history[2].retry], [asked.id, { kind: 'fresh', of: 1, resumed: false }]);
    assert.equal(h.fsm.composed.at(-1)?.answer?.answer.text, '20', 'the fresh attempt carries the answer');
  });

  test('U4.2, F1.P, F5.S: handled errors, a decline, an error outside a step, a bad point, a live attempt, a live session, a spent budget and ended runs never resume', async () => {
    let h = await clocked();
    let run = await line(h, { steps: [scriptStep('rescue', 'true')], edges: [edge('b', 'rescue', onError)] });
    await h.finishAt(run.id, 1, 1);
    await h.engine.tick();
    assert.deepEqual([(await h.getRun(run.id)).status, (await h.getRun(run.id)).history[2].stepId], ['running', 'rescue']);

    h = await clocked();
    run = await h.start(await h.addWorkflow([agentStep('a')], []));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'ASK: Go?');
    await h.engine.tick();
    const declined = (await h.getRun(run.id)).requests[0].id;
    await quiet(() => h.engine.decline(declined));
    let r = await h.getRun(run.id);
    assert.equal(r.resumePoint, null);
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt }), /cannot resume this failed run: its failure is not safe to resume: request declined/);

    h = await clocked();
    run = await line(h);
    h.answer(`${run.id}/2`, { model: 'opus' }, (a) => { a.runner.effort = 'max'; });
    await h.finishAt(run.id, 1, 0, 'B.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.match(r.error ?? '', /does not fit its request/);
    assert.equal(r.resumePoint, null);
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: r.updatedAt }), /cannot resume this failed run: its failure is not safe to resume: broker gave step "C"/);

    h = await clocked({ maxStepsPerRun: 2 });
    run = await line(h);
    await h.finishAt(run.id, 1, 1);
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    const shown = { expectedUpdatedAt: failed.updatedAt };
    await assert.rejects(h.engine.resume(run.id, shown), /cannot resume this failed run: it has used its 2 steps/);
    h.config.maxStepsPerRun = 30;
    const working = structuredClone(failed);
    working.history[1].attempt!.lifecycle = { kind: 'running', claimedAt: failed.createdAt, orphaned: false };
    await h.store.runs.put(working);
    await assert.rejects(h.engine.resume(run.id, shown), /cannot resume this failed run/);
    await h.store.runs.put(failed);
    await asLegacy(h, run.id);
    const old = await h.getRun(run.id);
    old.history[1].exitCode = 137;
    await h.store.runs.put(old);
    await assert.rejects(h.engine.resume(run.id, shown), /predates supervised execution/);
    assert.deepEqual(await h.getRun(run.id), old);
    await h.store.runs.put(failed);
    const bad = structuredClone(failed);
    bad.resumePoint!.pending[0].stepId = 'gone';
    await h.store.runs.put(bad);
    await assert.rejects(h.engine.resume(run.id, shown), /its saved recovery point queues step "gone"/);
    assert.deepEqual(await h.getRun(run.id), bad, 'a refusal changes nothing');
    await h.store.runs.put(failed);
    await resumed(h, run.id);

    h = await clocked({ maxStepsPerRun: 1 });
    run = await line(h);
    assert.deepEqual([(await h.getRun(run.id)).error, (await h.getRun(run.id)).resumePoint], ['step limit reached', null]);
    h = await clocked();
    run = await line(h);
    await h.engine.cancel(run.id);
    await assert.rejects(h.engine.resume(run.id), /cannot resume a cancelled run/);
    const done = await h.start(await h.addWorkflow([scriptStep('only', 'true')], []));
    await h.engine.tick();
    await h.finishCurrent(done.id, 0);
    await h.engine.tick();
    await assert.rejects(h.engine.resume(done.id), /cannot resume a done run/);
  });

  test('U4.3, F2.T, F2.W, F3.W, F4.D, F5.T, F6.C: siblings of a failure apply once, the point keeps each, and a reloaded Resume restores them for the next tick', async () => {
    const h = await clocked({ maxParallel: 5 });
    const run = await branches(h, ['e', 'f', 'l', 'k', 'q', 'w', 'u'], { codex: ['w'] });
    await h.finishAt(run.id, 1, 0, 'Early.');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.deepEqual(r.history.map((x) => x.stepId), ['split', 'e', 'f', 'l', 'k', 'q', 'w']);

    h.advance(60_000);
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await h.finishAt(run.id, 3, 0, 'Late.');
    await h.finishAt(run.id, 5, 0, 'Pick.\nASK: Which one?');
    h.codex.failure = { kind: 'capacity', message: capacityMessage };
    await h.finishAt(run.id, 6, 1);
    const { logged } = await capture(() => h.engine.tick());
    h.codex.failure = undefined;
    r = await h.getRun(run.id);
    const [question] = r.requests;
    assert.deepEqual([r.status, r.error, r.pending, r.joins, question.status], ['failed', 'step exited 1', [], {}, 'cancelled']);
    assert.deepEqual([r.history[4].status, r.history[4].error], ['failed', 'run failed: step exited 1'], 'k was stopped');
    assert.deepEqual(logged, [`[engine] run ${run.id}: run failed: step exited 1; marked 1 running step(s) failed`]);
    assert.deepEqual(h.notified, [], 'a question closed in the same tick is never announced');
    const point = {
      pending: [
        { stepId: 'f', from: 0, retry: freshOf(2) },
        { stepId: 'k', from: 0, retry: freshOf(4) },
        { stepId: 'u', from: 0 },
        { stepId: 'w', from: 0, retry: { stepIndex: 6, attempt: 1, maxAttempts: 3, notBefore: h.iso(30_000) } },
      ],
      joins: { join: { 'e->join:always': 1, 'l->join:always': 3 } },
      reopen: [question.id],
    };
    assert.deepEqual(r.resumePoint, point);

    const launches = h.workload.steps.length;
    const restarted = createEngine(h.deps);
    r = await resumed(h, run.id, restarted);
    assert.deepEqual([r.pending, r.joins], [point.pending, point.joins]);
    const reissued = r.requests[1];
    assert.deepEqual([r.requests.length, reissued.status, reissued.title, reissued.stepIndex, reissued.answer, reissued.purpose], [2, 'open', question.title, 5, undefined, undefined]);
    assert.notEqual(reissued.id, question.id);
    assert.deepEqual([r.history[5].asked, r.requests[0].status], [reissued.id, 'cancelled']);
    assert.equal(h.workload.steps.length, launches, 'nothing launches before a tick');
    await assert.rejects(restarted.answer(question.id, { text: 'old' }), /is cancelled/);

    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(7).map((x) => [x.stepId, x.retry, x.from]), [
      ['f', { kind: 'fresh', of: 2, resumed: false }, 0], ['k', { kind: 'fresh', of: 4, resumed: false }, 0], ['u', undefined, 0],
    ]);
    assert.deepEqual([r.status, r.pending.map((p) => p.stepId)], ['running', ['w']], 'the delayed retry keeps the run running');
    h.advance(30_000);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[10].stepId, capacityLink(r.history[10].retry)?.of], ['w', 6]);
    for (const index of [7, 8, 9, 10]) await h.finishAt(run.id, index, 0, `${r.history[index].stepName} done.`);
    await restarted.answer(reissued.id, { text: 'the first' });
    await restarted.tick();
    await h.finishAt(run.id, 11, 0, 'Q done.');
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.filter((x) => x.stepId === 'q').map((x) => [x.index, continuedRequest(x)]), [[5, undefined], [11, reissued.id]], 'the asking step never runs again');
    const joins = r.history.filter((x) => x.stepId === 'join');
    assert.equal(joins.length, 1, 'the join fires once');
    assert.deepEqual(joins[0].joined, [1, 7, 3, 8, 11, 10, 9]);
    const message = await readFile(path.join(h.store.artifactsDir(run.id), joins[0].messageArtifact!), 'utf8');
    assert.deepEqual(message.split('\n').filter((l) => l.startsWith('## ')), [
      '## E (#1, outcome none)', '## F (#7, outcome none)', '## L (#3, outcome none)', '## K (#8, outcome none)',
      '## Q (#11, outcome none)', '## W (#10, outcome none)', '## U (#9, outcome none)',
    ]);
    assert.equal(r.history.at(-1)?.stepId, 'solve');
  });

  test('F1.T: the first failure in history order names the run, whatever its siblings did later', async () => {
    const h = await clocked();
    const run = await branches(h, ['a', 'b', 'c'], { join: false });
    await h.finishAt(run.id, 3, 0, 'C.');
    await h.finishAt(run.id, 2, 2, 'B broke.');
    await h.finishAt(run.id, 1, 3, 'A broke.');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(run.id);
    assert.equal(r.error, 'step exited 3');
    assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'a', from: 0, retry: freshOf(1) }, { stepId: 'b', from: 0, retry: freshOf(2) }]);
  });

  test('F1.C, R25-F3: Rails dies before it saves the failure; nothing was killed, and the restart reaches the same end', async () => {
    const h = await clocked();
    const run = await aFailsWhileBRuns(h);
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('rails died'); };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint, r.history.map((x) => x.status)], ['running', undefined, ['succeeded', 'running', 'running']]);
    assert.equal(h.workload.live(run.id).length, 1, 'B is not stopped before the failure is saved');
    await quiet(() => createEngine(h.deps).tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.history[2].error], ['failed', 'step exited 1', 'run failed: step exited 1']);
    assert.deepEqual(r.resumePoint?.pending, bothAgain);
  });

  test('F1.W: a failure and a Cancel take the lock in turn; each order ends in one terminal state', async () => {
    for (const first of ['failure', 'cancel'] as const) {
      const h = await clocked();
      const run = await branches(h, ['a', 'b'], { join: false });
      await h.finishAt(run.id, 1, 1, 'Broke.');
      const hold = holdKill(h);
      const winner = first === 'failure' ? quiet(() => h.engine.tick()) : h.engine.cancel(run.id);
      await hold.entered;
      const loser = first === 'failure' ? h.engine.cancel(run.id) : quiet(() => h.engine.tick());
      hold.release();
      const [won, lost] = await Promise.allSettled([winner, loser]);
      assert.equal(won.status, 'fulfilled', first);
      const r = await h.getRun(run.id);
      if (first === 'failure') {
        assert.equal(lost.status === 'rejected' && (lost.reason as EngineError).status, 409);
        assert.deepEqual([r.status, r.resumePoint?.pending.length], ['failed', 2]);
      } else {
        // A's real exit stays, but Cancel takes no transition for it.
        assert.deepEqual([r.status, r.resumePoint, r.history[1].status, r.history[1].exitCode], ['cancelled', undefined, 'failed', 1]);
        await assert.rejects(h.engine.resume(run.id), /cannot resume a cancelled run/);
      }
    }
  });

  test('F2.P, F2.S: a paused run keeps its queue through a failure; Cancel cannot take it; workflow edits never retarget it', async () => {
    const h = await clocked({ maxParallel: 2 });
    const run = await branches(h, ['a', 'b', 'c'], { join: false });
    await h.engine.pause(run.id);
    await h.finishAt(run.id, 1, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.pauseRequested], ['failed', false]);
    assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'a', from: 0, retry: freshOf(1) }, { stepId: 'b', from: 0, retry: freshOf(2) }, { stepId: 'c', from: 0 }]);
    await rejectsWithStatus(h.engine.cancel(run.id), 409);

    const saved = await h.store.workflows.get(r.workflowId);
    await h.store.workflows.put({ ...saved!, steps: saved!.steps.map((s) => ({ ...s, dispatch: 'edited' })), version: 2 });
    r = await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(3).map((x) => x.stepId), ['a', 'b']);
    assert.ok(h.fsm.composed.slice(-2).every((c) => c.step.dispatch.startsWith(`do ${c.step.id}\n`)), 'the snapshot dispatch, with the retry note');
  });

  test('F2.C: a lookup saved before a crash is kept by the point and sent first, unchanged, after Resume', async () => {
    const h = await clocked();
    const wf = await h.addWorkflow([gateway('split', 'split'), agentStep('a'), agentStep('b')], [edge('split', 'a'), edge('split', 'b')], 'split');
    const run = await h.start(wf);
    const saved = await loseLookup(h, run.id, (request) => request.key === `${run.id}/2`);
    assert.ok(saved.pending[0]?.selection?.kind === 'asking');
    const reserved = saved.pending[0].selection.request;

    await h.finishAt(run.id, 1, 1, 'Broke.');
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'a', from: 0, retry: freshOf(1) }, { stepId: 'b', from: 0, selection: { kind: 'asking', request: reserved, context: saved.current } }]);
    await resumed(h, run.id, restarted);
    await restarted.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.slice(-2).map((q) => q.key), [reserved.key, `${run.id}/3`], 'the saved lookup goes first, then the fresh attempt');
    assert.deepEqual(r.history.slice(2).map((x) => [x.index, x.stepId]), [[2, 'b'], [3, 'a']]);
    assert.deepEqual(r.history[2].runner?.model, reserved.model);
  });

  test('F3.C, F3.D, F5.W: a complete join restores once; a lost tick rewrites its file at the same index; a second Resume restores nothing', async () => {
    const h = await clocked();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), agentStep('c'), gateway('join', 'join'), agentStep('solve')],
      [edge('split', 'a'), edge('split', 'b'), edge('split', 'c'), edge('a', 'join'), edge('b', 'join'), edge('join', 'solve')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'Idea A.');
    await h.finishAt(run.id, 2, 0, 'Idea B.');
    await h.finishAt(run.id, 3, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint, { pending: [{ stepId: 'c', from: 0, retry: freshOf(3) }, { stepId: 'join', from: 2, joined: [1, 2] }], joins: {}, reopen: [] });
    const failedAt = r.updatedAt;

    const [first, second] = await Promise.allSettled([h.engine.resume(run.id, { expectedUpdatedAt: failedAt }), h.engine.resume(run.id, { expectedUpdatedAt: failedAt })]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status === 'rejected' && (second.reason as EngineError).status, 409);
    assert.equal((await h.engine.resume(run.id)).status, 'running', 'a bodyless Resume of a running run does nothing');
    r = await h.getRun(run.id);
    assert.equal(r.pending.filter((p) => p.stepId === 'join').length, 1);

    const before = structuredClone(h.store.runs.items.get(run.id)!);
    await h.engine.tick();
    h.store.runs.items.set(run.id, before);
    const file = path.join(h.store.artifactsDir(run.id), '5-join.md');
    await writeFile(file, 'stale');
    await createEngine(h.deps).tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.filter((x) => x.stepId === 'join').map((x) => [x.index, x.joined]), [[5, [1, 2]]]);
    assert.equal(await readFile(file, 'utf8'), '## A (#1, outcome none)\n\nIdea A.\n\n## B (#2, outcome none)\n\nIdea B.\n');
  });

  test('F3.S: a join visited again restores only the arrivals of its current visit', async () => {
    const h = await clocked();
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('check'), scriptStep('finish', 'true')],
      [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'check'), edge('check', 'split', on('again')), edge('check', 'finish', on('done'))],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'A1.');
    await h.finishAt(run.id, 2, 0, 'B1.');
    await h.engine.tick();
    await h.finishAt(run.id, 4, 0, 'OUTCOME: again');
    await h.engine.tick();
    await h.finishAt(run.id, 6, 0, 'A2.');
    await h.finishAt(run.id, 7, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint?.joins, { join: { 'a->join:always': 6 } });
    await resumed(h, run.id);
    await h.engine.tick();
    await h.finishAt(run.id, 8, 0, 'B2.');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history.filter((x) => x.stepId === 'join').map((x) => x.joined), [[1, 2], [6, 8]]);
  });

  test('F3.T: in both completion orders the join keeps edge order, with edges named like Object properties, across a reload', async () => {
    for (const late of ['x', 'y'] as const) {
      const h = await clocked();
      const wf = await h.addWorkflow(
        [gateway('split', 'split'), agentStep('x'), agentStep('y'), gateway('j', 'join'), scriptStep('after', 'true')],
        [edge('split', 'x'), edge('split', 'y'), { ...edge('x', 'j'), id: '__proto__' }, { ...edge('y', 'j'), id: 'constructor' }, edge('j', 'after')],
        'split',
      );
      const run = await h.start(wf);
      await h.engine.tick();
      const [ok, broke] = late === 'x' ? [2, 1] : [1, 2];
      await h.finishAt(run.id, ok, 0, `${ok === 1 ? 'X' : 'Y'} ok.`);
      await h.engine.tick();
      await h.finishAt(run.id, broke, 1, 'Broke.');
      await quiet(() => h.engine.tick());
      const saved = JSON.parse(JSON.stringify(await h.getRun(run.id))) as Run;
      h.store.runs.items.set(run.id, saved);
      const arrival = late === 'x' ? 'constructor' : '__proto__';
      assert.ok(Object.hasOwn(saved.resumePoint!.joins.j, arrival), `${late}: ${arrival} is an own key`);
      assert.equal(saved.resumePoint!.joins.j[arrival], ok);
      await resumed(h, run.id, createEngine(h.deps));
      await h.engine.tick();
      await h.finishAt(run.id, 3, 0, 'Again ok.');
      await h.engine.tick();
      const r = await h.getRun(run.id);
      const join = r.history.find((x) => x.stepId === 'j')!;
      assert.deepEqual(join.joined, late === 'x' ? [3, 2] : [1, 3], late);
      const message = await readFile(path.join(h.store.artifactsDir(run.id), join.messageArtifact!), 'utf8');
      assert.deepEqual(message.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.slice(3, 4)), ['X', 'Y'], late);
    }
  });

  test('F4.C, F5.C: Rails dies while it saves a Resume; the run stays failed with its point, and the next Resume issues one set of new IDs', async () => {
    const h = await clocked();
    const run = await branches(h, ['a', 'b'], { join: false });
    await h.finishAt(run.id, 1, 0, 'ASK: Go?');
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('rails died'); };
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: failed.updatedAt }), /rails died/);
    assert.deepEqual(await h.getRun(run.id), failed, 'the old failed file, never a half restored one');
    const writes: Run[] = [];
    h.store.runs.put = async (saved: Run) => { writes.push(structuredClone(saved)); return put(saved); };
    const r = await resumed(h, run.id, createEngine(h.deps));
    h.store.runs.put = put;
    assert.deepEqual(writes.map((w) => [w.status, w.resumePoint, w.requests.length, w.pending.length]), [['running', undefined, 2, 1]]);
    assert.deepEqual(r.requests.map((q) => q.status), ['cancelled', 'open']);
    assert.equal(r.history[1].asked, r.requests[1].id);
  });

  test('F4.P, F1.D: a second failure reopens only the questions it closed; questions an earlier failure closed stay closed', async () => {
    const h = await clocked();
    const run = await branches(h, ['a', 'b'], { join: false });
    await h.finishAt(run.id, 1, 0, 'ASK: Go?');
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await resumed(h, run.id);
    const [first, second] = r.requests;
    await h.engine.tick();
    await h.finishAt(run.id, 3, 1, 'Broke again.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint, { pending: [{ stepId: 'b', from: 0, retry: freshOf(3) }], joins: {}, reopen: [second.id] });
    r = await resumed(h, run.id);
    assert.deepEqual(r.requests.map((q) => [q.id === first.id, q.id === second.id, q.status]), [[true, false, 'cancelled'], [false, true, 'cancelled'], [false, false, 'open']]);
  });

  test('F4.T, F4.D: an ordinary and a quota question restore apart; a script that asked never runs again; each answer acts as before', async () => {
    const h = await clocked({ quotaAskAfterMs: 0, onRequest: 'notify' });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('s', 'ask'), agentStep('b'), scriptStep('c', 'exit 1')],
      [edge('split', 's'), edge('split', 'b'), edge('split', 'c')],
      'split',
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishAt(run.id, 1, 0, 'ASK: {"title":"Size?","options":["10","20"]}');
    h.claude.failure = { kind: 'usage_limit', message: usageMessage, resetAt: h.iso(3_600_000) };
    await h.finishAt(run.id, 2, 1);
    await h.finishAt(run.id, 3, 1);
    await quiet(() => h.engine.tick());
    h.claude.failure = undefined;
    let r = await h.getRun(run.id);
    assert.deepEqual(r.requests.map((q) => [q.stepIndex, q.purpose, q.status]), [[1, undefined, 'cancelled'], [2, 'quota', 'cancelled']]);
    const scripts = h.scripts.calls.length;
    r = await resumed(h, run.id);
    const [plain, quota] = r.requests.slice(2);
    assert.deepEqual([plain.stepIndex, plain.purpose, plain.options, plain.title], [1, undefined, ['10', '20'], 'Size?']);
    assert.deepEqual([quota.stepIndex, quota.purpose, quota.options, quota.title], [2, 'quota', ['Wait', 'Switch now', 'Stop'], r.requests[1].title]);
    assert.deepEqual(h.notified.map((n) => [n.env.WF_REQUEST_ID, n.stored?.status]), [[plain.id, 'running'], [quota.id, 'running']], 'announced once each, after the save');
    await h.engine.answer(quota.id, { option: 'Switch now', text: '' });
    await h.engine.answer(plain.id, { option: '20', text: '' });
    r = await h.getRun(run.id);
    assert.deepEqual(r.pending.map((p) => [p.stepId, p.retry, p.answer]), [
      ['c', freshOf(3), undefined], ['b', freshOf(2), undefined], ['s', undefined, plain.id],
    ]);
    await h.engine.tick();
    assert.equal(h.scripts.calls.length, scripts + 2, 'c and the continuation of s run; s itself never runs again');
  });

  function heldInbox(h: Clocked) {
    const inbox = { published: [] as string[], withdrawn: [] as string[][], messages: [] as Awaited<ReturnType<ReviewInbox['read']>>, hold: undefined as Promise<void> | undefined, entered: () => {} };
    const reviews: ReviewInbox = {
      async publish(_run, request) {
        inbox.published.push(request.id);
        inbox.entered();
        await inbox.hold;
        return { threadId: 'thread', messageId: `ask-${request.id}` };
      },
      async read() { return inbox.messages; },
      async withdraw(_request, keys) { inbox.withdrawn.push(keys); },
      async url() { return 'http://localhost:9999/#thread=thread'; },
    };
    h.engine = createEngine({ ...h.deps, reviews });
    return inbox;
  }

  test('F4.W, F4.S: a publication in flight lands on the old ID only; a reply on the old thread never answers the new question', async () => {
    const h = await clocked();
    const inbox = heldInbox(h);
    const run = await branches(h, ['a', 'b'], { join: false });
    await h.finishAt(run.id, 1, 0, 'ASK: {"title":"Go?","options":["yes","no"]}');
    await h.engine.tick();
    const old = (await h.getRun(run.id)).requests[0];

    let release!: () => void;
    inbox.hold = new Promise((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { inbox.entered = resolve; });
    const sync = h.engine.syncReviews();
    await entered;
    await h.finishAt(run.id, 2, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    let r = await resumed(h, run.id);
    const fresh = r.requests[1];
    release();
    await sync;
    r = await h.getRun(run.id);
    assert.deepEqual([r.requests[0].review?.messageId, r.requests[0].status], [`ask-${old.id}`, 'cancelled']);
    assert.deepEqual([fresh.review, r.requests[1].review], [{}, {}], 'no thread existed when it was asked again, and the old delivery never reaches it');

    inbox.hold = undefined;
    inbox.messages = [
      { id: `ask-${old.id}`, author: { kind: 'agent' }, reply_to: null, body: '', questions: [{ state: 'sent', kind: 'single', key: 'q1', choices: [{ label: 'yes' }, { label: 'no' }], answer: { selected: ['yes'] }, sent_reply_id: 'reply-old' }] },
      { id: 'reply-old', author: { kind: 'person' }, reply_to: `ask-${old.id}`, body: 'yes' },
    ];
    await h.engine.syncReviews();
    r = await h.getRun(run.id);
    assert.deepEqual(inbox.published, [old.id, fresh.id]);
    assert.deepEqual([r.requests[0].status, r.requests[1].status, r.requests[1].review?.messageId], ['cancelled', 'open', `ask-${fresh.id}`]);
    assert.deepEqual(r.pending.map((p) => p.stepId), ['b'], 'no continuation was queued');
  });

  test('a missing recovery point cannot be inferred from the last exit', async () => {
    const h = await clocked();
    const run = await line(h);
    await h.finishAt(run.id, 1, 1);
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    delete failed.resumePoint;
    await h.store.runs.put(failed);
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: failed.updatedAt }), /no saved recovery point/);
    assert.deepEqual(await h.getRun(run.id), failed);
  });

  test('F6.W, F6.S, F6.P: Resume checks the version it was given inside the lock; an older one changes nothing', async () => {
    const h = await clocked();
    const run = await branches(h, ['a', 'b'], { join: false });
    await h.engine.pause(run.id);
    const shownPaused = (await h.getRun(run.id)).updatedAt;
    await h.finishAt(run.id, 1, 1, 'Broke.');
    const hold = holdKill(h);
    const failing = quiet(() => h.engine.tick());
    await hold.entered;
    const refused = rejectsWithStatus(h.engine.resume(run.id, { expectedUpdatedAt: shownPaused }), 409);
    hold.release();
    await Promise.all([failing, refused]);
    const failed = await h.getRun(run.id);
    assert.equal(failed.status, 'failed');
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: shownPaused }), /changed since the version you saw/);
    assert.deepEqual(await h.getRun(run.id), failed, 'nothing changed');
    await resumed(h, run.id);
  });

  test('F6.D, F6.T: a duplicate confirmation conflicts even after the next attempt fails at once; saves in one millisecond are new versions', async () => {
    const h = await clocked();
    const run = await line(h);
    await h.finishAt(run.id, 1, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    const shown = (await h.getRun(run.id)).updatedAt;
    h.broker.answers.set(`${run.id}/2`, { kind: 'none', reason: 'no room' });
    const back = await h.engine.resume(run.id, { expectedUpdatedAt: shown });
    await quiet(() => h.engine.tick());
    const again = await h.getRun(run.id);
    assert.deepEqual([again.status, again.error, again.resumePoint?.pending], ['failed', 'no runner: no room', [{ stepId: 'b', from: 0, retry: freshOf(2) }]]);
    assert.ok(Date.parse(shown) < Date.parse(back.updatedAt) && Date.parse(back.updatedAt) < Date.parse(again.updatedAt), `${shown} < ${back.updatedAt} < ${again.updatedAt}`);
    assert.equal(Date.parse(back.updatedAt) - Date.parse(shown), 1, 'one millisecond past the last version');
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: shown }), /changed since the version you saw/);
    await assert.rejects(h.engine.resume(run.id, { expectedUpdatedAt: back.updatedAt }), /changed since the version you saw/);
    assert.deepEqual(await h.getRun(run.id), again);
    await h.engine.resume(run.id, { expectedUpdatedAt: again.updatedAt });
  });

  async function opusAndFable(h: Clocked) {
    const run = await h.start(await h.addWorkflow([gateway('split', 'split'), agentStep('o'), agentStep('s', { model: 'fable' })], [edge('split', 'o'), edge('split', 's')], 'split'));
    await h.engine.tick();
    return run;
  }

  test('R25-F1: Resume sends the lookup saved for an Opus retry again unchanged, and the Fable step asks under the next key', async () => {
    const h = await clocked();
    const run = await opusAndFable(h);
    h.advance(60_000);
    h.claude.failure = { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: h.iso(3_600_000) };
    await h.finishAt(run.id, 1, 1);
    h.broker.afterDecide = (request) => {
      if (request.key !== `${run.id}/3`) return;
      h.broker.afterDecide = undefined;
      h.claude.failure = undefined; // the limit was only O's
      throw new Error('connection reset');
    };
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    const lost = h.broker.requests.at(-1)!;
    assert.deepEqual([failed.status, lost.key, lost.model], ['failed', `${run.id}/3`, 'opus'], 'the reply to the Opus retry is lost');
    assert.equal(failed.resumePoint?.pending.find((p) => p.stepId === 'o')?.selection?.kind, 'asking', 'the point keeps the lookup that was sent');
    const sent = h.broker.requests.length;
    h.config.quotaAskAfterMs = 0;
    await resumed(h, run.id, createEngine(h.deps));
    await h.engine.tick();
    const r = await h.getRun(run.id);
    const after = h.broker.requests.slice(sent);
    assert.deepEqual(after[0], lost, 'the first lookup after Resume is the saved one, unchanged');
    assert.deepEqual([after[1]?.key, after[1]?.model], [`${run.id}/4`, 'fable'], 'the Fable step asks under the next key');
    assert.deepEqual(r.history.slice(3).map((x) => [x.stepId, x.runner?.model]), [['o', 'opus'], ['s', 'fable']]);
    assert.deepEqual(r.requests, [], 'no quota question replaces a lookup that was sent');
  });

  test('R25-F1: a retry that waits for a login keeps its place on Resume, so another step never gets its refusal', async () => {
    const h = await clocked();
    const run = await opusAndFable(h);
    h.advance(60_000);
    const decide = h.broker.decide.bind(h.broker);
    h.broker.decide = (request) => (request.model === 'opus' ? { kind: 'none', reason: 'every login for opus is out', retryAt: h.iso(3_600_000) } : decide(request));
    h.claude.failure = { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: h.iso(3_600_000) };
    await h.finishAt(run.id, 1, 1);
    await quiet(() => h.engine.tick());
    h.claude.failure = undefined;
    assert.equal((await h.getRun(run.id)).pending.find((p) => p.stepId === 'o')?.selection?.kind, 'waiting', 'the Opus retry waits for a login');
    await h.finishAt(run.id, 2, 1, 'S broke.');
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    assert.deepEqual([failed.status, failed.resumePoint?.pending.map((p) => [p.stepId, p.selection?.kind])], ['failed', [['s', undefined], ['o', 'waiting']]]);
    const sent = h.broker.requests.length;
    h.config.quotaAskAfterMs = 0;
    await resumed(h, run.id, createEngine(h.deps));
    await h.engine.tick();
    const r = await h.getRun(run.id);
    const [asked] = h.broker.requests.slice(sent);
    assert.deepEqual(r.pending.filter((p) => p.stepId === 's'), [], 'the Fable step is not held by the Opus refusal');
    assert.deepEqual([r.history[3]?.stepId, r.history[3]?.status, r.history[3]?.runner?.model], ['s', 'running', 'fable'], 'the Fable step starts again, on fable');
    assert.notEqual(asked?.key, `${run.id}/3`, 'under a key the Opus retry never used');
    assert.equal(r.pending.find((p) => p.stepId === 'o')?.selection?.kind, 'waiting', 'the Opus retry still waits');
    assert.deepEqual(r.requests, [], 'no quota question replaces a retry that waits');
  });

  test('R25-F2: a Resume that names no version, from a page drawn before the run failed, is refused and changes nothing', async () => {
    const h = await clocked();
    const run = await h.start(await h.addWorkflow([scriptStep('a', 'send-message')], []));
    await h.engine.tick();
    await h.engine.pause(run.id);
    await h.finishAt(run.id, 0, 1, 'Sent, then broke.');
    await quiet(() => h.engine.tick());
    const failed = await h.getRun(run.id);
    assert.deepEqual([failed.status, failed.error], ['failed', 'step exited 1']);
    await rejectsWithStatus(h.engine.resume(run.id), 409);
    assert.deepEqual(await h.getRun(run.id), failed, 'the refusal changes nothing');
    assert.equal(h.workload.steps.length, 1, 'the script does not run again');
  });

  test('R25-F4: one rejected write, at either write of the failure, keeps the recovery point, the failed step and the cause', async () => {
    for (const rejected of [1, 2]) {
      const h = await clocked();
      const run = await h.start(await h.addWorkflow([scriptStep('a', 'exit 1'), scriptStep('b', 'true')], [edge('a', 'b')]));
      await h.engine.tick();
      await h.finishAt(run.id, 0, 1, 'boom');
      const put = h.store.runs.put.bind(h.store.runs);
      let puts = 0;
      h.store.runs.put = async (x: Run) => {
        if (++puts === rejected) throw new Error('disk full');
        return put(x);
      };
      await quiet(() => h.engine.tick());
      h.store.runs.put = put;
      const r = await h.getRun(run.id);
      assert.deepEqual([r.status, r.error, r.failedStep], ['failed', 'step exited 1', 0], `write ${rejected} rejected`);
      assert.deepEqual(r.resumePoint?.pending, [{ stepId: 'a', retry: freshOf(0) }], `write ${rejected} rejected`);
    }
  });

  const rollback = {
    steps: [gateway('split', 'split'), agentStep('a'), agentStep('b'), agentStep('rollback')],
    edges: [edge('split', 'a'), edge('split', 'b'), edge('b', 'rollback', onError)],
  };
  const splitAB = { steps: [gateway('split', 'split'), agentStep('a'), agentStep('b')], edges: [edge('split', 'a'), edge('split', 'b')] };
  const splitABC = { steps: [...splitAB.steps, agentStep('c')], edges: [...splitAB.edges, edge('split', 'c')] };
  const bothAgain = [{ stepId: 'a', from: 0, retry: freshOf(1) }, { stepId: 'b', from: 0, retry: freshOf(2) }];
  const statusOf = (p: Promise<unknown>) => p.then(() => 'resolved', (err: unknown) => (err instanceof EngineError ? err.status : String(err)));
  const launchedFrom = (h: Clocked, runId: string, index: number) =>
    h.workload.steps.filter((s) => s.runId === runId && s.stepIndex >= index).map((s) => s.label.replace(/^\d+-/, '').toUpperCase());
  const failsWhenEnded = (put: (run: Run) => Promise<void>) =>
    async (x: Run) => { if (x.status === 'failed') throw new Error('rails died'); return put(x); };

  async function aFailsWhileBRuns(h: Clocked, wf: { steps: Step[]; edges: Edge[] } = rollback) {
    const run = await h.start(await h.addWorkflow(wf.steps, wf.edges, 'split'));
    await h.engine.tick();
    await h.finishAt(run.id, 1, 1, 'Broke.');
    return run;
  }

  async function diesAfterKill(h: Clocked) {
    const run = await aFailsWhileBRuns(h);
    const put = h.store.runs.put.bind(h.store.runs);
    const { stop } = h.workload;
    let dead = false;
    h.workload.stop = async (ref) => { dead = true; return stop(ref); };
    h.store.runs.put = async (x: Run) => { if (dead) throw new Error('rails died'); return put(x); };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    h.workload.stop = stop;
    return run;
  }

  async function diesBeforeKill(h: Clocked, wf: { steps: Step[]; edges: Edge[] } = rollback) {
    const run = await aFailsWhileBRuns(h, wf);
    const held = holdKill(h);
    const tick = quiet(() => h.engine.tick());
    await held.entered;
    const stored = structuredClone(h.store.runs.items.get(run.id)!);
    held.release();
    await tick;
    assert.deepEqual([stored.status, stored.error, stored.failedStep], ['running', 'step exited 1', 1], 'the failure is saved before anything is stopped');
    h.store.runs.items.set(run.id, stored);
    h.workload.revive(run.id);
    return run;
  }

  async function lateSuccess(wf: { steps: Step[]; edges: Edge[] }, output: string, opts: Parameters<typeof harness>[0] = {}) {
    const h = await clocked(opts);
    const run = await diesBeforeKill(h, wf);
    await h.finishAt(run.id, 2, 0, output);
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    const failed = await h.getRun(run.id);
    await resumed(h, run.id, restarted);
    await quiet(() => restarted.tick());
    return { h, run, failed, after: await h.getRun(run.id), launched: launchedFrom(h, run.id, failed.history.length) };
  }

  test('R25-F3: Rails dies right after it killed the session; the restart stops the branch and queues it again, not its error edge', async () => {
    const h = await clocked();
    const run = await diesAfterKill(h);
    await quiet(() => createEngine(h.deps).tick());
    const r = await h.getRun(run.id);
    assert.deepEqual(r.resumePoint?.pending, bothAgain, 'Resume runs A and B again, not the rollback');
    assert.deepEqual([r.status, r.error, r.failedStep], ['failed', 'step exited 1', 1]);
    assert.deepEqual([r.history[2].status, r.history[2].exitCode, r.history[2].error], ['failed', 143, 'run failed: step exited 1'], 'B is stopped, with the exit of the stop');
  });

  test('R25-F3 T3: Cancel, Pause and Resume that meet a saved failure answer 409 and do not change it', async () => {
    for (const op of ['cancel', 'pause', 'resume'] as const) {
      const h = await clocked();
      const run = await diesAfterKill(h);
      const stored = await h.getRun(run.id);
      const engine = createEngine(h.deps);
      const call = op === 'resume' ? () => engine.resume(run.id, { expectedUpdatedAt: stored.updatedAt }) : () => engine[op](run.id);
      assert.equal(await quiet(() => statusOf(call())), 409, op);
      assert.deepEqual(await h.getRun(run.id), stored, op);
      await quiet(() => engine.tick());
      const r = await h.getRun(run.id);
      assert.deepEqual([r.status, r.error, r.history[2].error, r.resumePoint?.pending], ['failed', 'step exited 1', 'run failed: step exited 1', bothAgain], op);
    }
  });

  test('R25-F3 P5: the restart finds the failure saved and B alive; it stops B and Resume starts both again', async () => {
    let h = await clocked();
    let run = await diesBeforeKill(h);
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual(h.workload.live(run.id), [], 'the restart stopped B');
    assert.deepEqual([r.status, r.error, r.history[2].error, r.resumePoint?.pending], ['failed', 'step exited 1', 'run failed: step exited 1', bothAgain]);
    const from = r.history.length;
    await resumed(h, run.id, restarted);
    await restarted.tick();
    assert.deepEqual(launchedFrom(h, run.id, from), ['A', 'B']);
  });

  for (const [name, next] of [['a last step', false], ['a step with a next step', true]] as const) {
    test(`R25-F3 P4, ${name}: a step that exits 0 after the failure was saved is recorded as it ended, and Resume does not run it again`, async () => {
      const wf = { steps: [...rollback.steps, agentStep('c')], edges: [...rollback.edges, ...(next ? [edge('b', 'c')] : [])] };
      const { failed, launched } = await lateSuccess(wf, 'Sent.');
      assert.deepEqual([failed.history[2].status, failed.history[2].exitCode, failed.history[2].error], ['succeeded', 0, undefined], 'B is recorded as it ended');
      assert.deepEqual([failed.status, failed.error, failed.failedStep], ['failed', 'step exited 1', 1], 'the first failure is kept');
      assert.deepEqual(failed.resumePoint?.pending, [{ stepId: 'a', from: 0, retry: freshOf(1) }, ...(next ? [{ stepId: 'c', from: 2 }] : [])]);
      assert.deepEqual(launched, next ? ['A', 'C'] : ['A'], 'Resume starts A again and what follows B, never B or its error edge');
    });
  }

  test('R25-F3 P4, join: a step that exits 0 after the failure was saved arrives at its join, and after Resume the join fires with its record', async () => {
    const wf = {
      steps: [gateway('split', 'split'), agentStep('a'), agentStep('b'), gateway('join', 'join'), agentStep('solve')],
      edges: [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'solve')],
    };
    const { h, run, after, launched } = await lateSuccess(wf, 'B.');
    assert.deepEqual(launched, ['A'], 'only A runs again');
    assert.deepEqual(after.joins, { join: { 'b->join:always': 2 } }, "B's record waits at the join");
    await h.finishAt(run.id, 3, 0, 'A.');
    await createEngine(h.deps).tick();
    const r = await h.getRun(run.id);
    assert.deepEqual(r.history.slice(4).map((x) => [x.stepId, x.joined]), [['join', [3, 2]], ['solve', undefined]]);
  });

  test('R25-F3 P4, ask: a step that asks after the failure was saved has its question closed and never announced; Resume asks it again and does not run the step', async () => {
    const { h, failed, after, launched } = await lateSuccess(splitAB, 'ASK: {"title":"Go?","options":["yes","no"]}', { onRequest: 'notify' });
    assert.deepEqual(failed.requests.map((q) => q.status), ['cancelled']);
    assert.deepEqual(launched, ['A']);
    assert.deepEqual(after.requests.map((q) => [q.status, q.stepIndex]), [['cancelled', 2], ['open', 2]]);
    assert.deepEqual(h.notified.map((n) => n.env.WF_REQUEST_ID), [after.requests[1].id], 'only the question asked again is announced');
  });

  test('R25-F3 P4, no edge: a step that exits 0 after the failure was saved with an outcome no edge takes keeps its fresh attempt, and the first failure names the run', async () => {
    const wf = {
      steps: [gateway('split', 'split'), agentStep('a'), agentStep('b'), agentStep('c'), agentStep('d')],
      edges: [edge('split', 'a'), edge('split', 'b'), edge('b', 'c', on('PASS')), edge('b', 'd', on('FAIL'))],
    };
    const { failed, launched } = await lateSuccess(wf, 'OUTCOME: MAYBE');
    assert.deepEqual([failed.error, failed.failedStep], ['step exited 1', 1], 'the first failure is kept');
    assert.deepEqual(launched, ['A', 'B']);
  });

  const blockMessage = (h: Clocked, runId: string, index: number, stepId: string) =>
    mkdir(path.join(h.store.artifactsDir(runId), messageArtifactName(index, stepId)), { recursive: true });

  test('R25-F3 P9, an error that stays: a step that exits 0 after the failure was saved and whose result cannot be applied ends the run as not safe to resume', async () => {
    const h = await clocked();
    const run = await diesBeforeKill(h);
    await h.finishAt(run.id, 2, 0, 'B.');
    await blockMessage(h, run.id, 2, 'b');
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint, r.failedStep], ['failed', null, 1], 'the run ends, not safe to resume');
    assert.match(r.error ?? '', /^step exited 1 \(EISDIR: .*2-b\.md'\)$/);
    assert.deepEqual([r.history[2].status, r.history[2].error], ['failed', 'run failed: step exited 1']);
    assert.deepEqual(h.workload.live(run.id), []);
    assert.equal(await quiet(() => statusOf(restarted.cancel(run.id))), 409, 'cancel');
  });

  test('R25-F3 P9, two late steps: when the second result cannot be applied, the first is kept, and the run ends as not safe to resume', async () => {
    const h = await clocked();
    const run = await diesBeforeKill(h, {
      steps: [gateway('split', 'split'), agentStep('a'), agentStep('b'), agentStep('c'), agentStep('d')],
      edges: [edge('split', 'a'), edge('split', 'b'), edge('split', 'c'), edge('b', 'd')],
    });
    await h.finishAt(run.id, 2, 0, 'B.');
    await h.finishAt(run.id, 3, 0, 'C.');
    await blockMessage(h, run.id, 3, 'c');
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint, r.pending], ['failed', null, []], 'the run ends, not safe to resume');
    assert.deepEqual(r.history.slice(2).map((x) => [x.stepId, x.status, x.error]), [['b', 'succeeded', undefined], ['c', 'failed', 'run failed: step exited 1']]);
    await assert.rejects(restarted.resume(run.id, { expectedUpdatedAt: r.updatedAt }), (err: unknown) =>
      err instanceof EngineError && err.status === 409 && /its failure is not safe to resume: step exited 1 \(EISDIR/.test(err.message));
  });

  test('R25-F3 P1: a question raised in the tick that fails the run is never stored open, so the Inbox never gets it', async () => {
    const h = await clocked();
    const published: string[] = [];
    const reviews: ReviewInbox = {
      async publish(_run, request) { published.push(request.id); return { threadId: 'thread', messageId: `ask-${request.id}` }; },
      async read() { return []; },
      async withdraw() {},
      async url() { return 'http://localhost:9999/#thread=thread'; },
    };
    const first = createEngine({ ...h.deps, reviews });
    const run = await h.start(await h.addWorkflow(splitABC.steps, splitABC.edges, 'split'));
    await first.tick();
    await h.finishAt(run.id, 1, 0, 'ASK: {"title":"Go?","options":["yes","no"]}');
    await h.finishAt(run.id, 2, 1, 'Broke.');
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = failsWhenEnded(put);
    await quiet(() => first.tick());
    h.store.runs.put = put;
    const stored = await h.getRun(run.id);
    const restarted = createEngine({ ...h.deps, reviews });
    await restarted.syncReviews();
    await quiet(() => restarted.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([stored.status, stored.error], ['running', 'step exited 1'], 'the failure is saved before the run ends');
    assert.deepEqual(stored.requests.map((q) => q.status), ['cancelled'], 'no stored run shows the question as open');
    assert.deepEqual(published, [], 'the Inbox gets nothing');
    assert.deepEqual([r.status, r.resumePoint?.reopen], ['failed', [stored.requests[0].id]], 'the point asks it again on Resume');
  });

  test('R25-F3 P2: a Decline that cannot be saved is refused and changes nothing; the next one ends the run in one write', async () => {
    const h = await clocked();
    const run = await h.start(await h.addWorkflow([agentStep('a')], []));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'ASK: Go?');
    await h.engine.tick();
    const before = await h.getRun(run.id);
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = failsWhenEnded(put);
    await quiet(() => assert.rejects(h.engine.decline(before.requests[0].id), /rails died/));
    h.store.runs.put = put;
    await createEngine(h.deps).tick();
    assert.deepEqual(await h.getRun(run.id), before);
    const r = await h.engine.decline(before.requests[0].id);
    assert.deepEqual([r.status, r.error, r.resumePoint, r.requests[0].status], ['failed', 'request declined: Go?', null, 'cancelled']);
  });

  test('R25-F3 P8: an answer, a decline or an Inbox reply cannot change a run whose failure is saved and not finished; the next tick finishes it', async () => {
    const h = await clocked();
    const inbox = { messages: [] as Awaited<ReturnType<ReviewInbox['read']>> };
    const reviews: ReviewInbox = {
      async publish(_run, request) { return { threadId: 'thread', messageId: `ask-${request.id}` }; },
      async read() { return inbox.messages; },
      async withdraw() {},
      async url() { return 'http://localhost:9999/#thread=thread'; },
    };
    const first = createEngine({ ...h.deps, reviews });
    const run = await h.start(await h.addWorkflow(splitABC.steps, splitABC.edges, 'split'));
    await first.tick();
    await h.finishAt(run.id, 1, 0, 'ASK: {"title":"Go?","options":["yes","no"]}');
    await first.tick();
    await first.syncReviews();
    const asked = (await h.getRun(run.id)).requests[0];
    await h.finishAt(run.id, 2, 1, 'Broke.');
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = failsWhenEnded(put);
    await quiet(() => first.tick());
    h.store.runs.put = put;
    const stored = await h.getRun(run.id);
    assert.deepEqual([stored.status, stored.error], ['running', 'step exited 1'], 'the failure is saved and the run has not ended');

    const restarted = createEngine({ ...h.deps, reviews });
    await rejectsWithStatus(restarted.answer(asked.id, { option: 'yes', text: '' }), 409);
    await rejectsWithStatus(restarted.decline(asked.id), 409);
    assert.deepEqual(await h.getRun(run.id), stored, 'neither changes the stored run');
    inbox.messages = [
      { id: `ask-${asked.id}`, author: { kind: 'agent' }, reply_to: null, body: '', questions: [{ state: 'sent', kind: 'single', key: 'q1', choices: asked.options.map((l) => ({ label: l })), answer: { selected: ['yes'] }, sent_reply_id: `reply-${asked.id}` }] },
      { id: `reply-${asked.id}`, author: { kind: 'person' }, reply_to: `ask-${asked.id}`, body: `Answered 1 question.\n\n## Answers to your questions\n\n1 of 1 question answered.\n\n### Q1. ${asked.title}\nAnswer: yes` },
    ] as typeof inbox.messages;
    await quiet(() => restarted.syncReviews());
    const seen = (x: Run) => [x.status, x.error, x.pending, x.requests.map((q) => [q.status, q.answer]), x.history.map((y) => y.status)];
    assert.deepEqual(seen(await h.getRun(run.id)), seen(stored), 'an Inbox reply answers nothing');

    await quiet(() => restarted.tick());
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.resumePoint?.reopen], ['failed', 'step exited 1', [asked.id]]);
    assert.deepEqual(r.resumePoint?.pending.map((p) => p.stepId), ['b', 'c'], 'the steps that did not finish run again; the question is asked again');
  });

  function ignoresBlocked(h: Clocked): () => void {
    const decide = h.broker.decide.bind(h.broker);
    h.broker.decide = ({ blocked: _blocked, ...request }) => decide(request);
    return () => { h.broker.decide = decide; };
  }

  async function limitOnWork(h: Clocked, lose = false) {
    const run = await h.start(await h.addWorkflow([agentStep('review')], []));
    await h.engine.tick();
    const honours = ignoresBlocked(h);
    h.advance(60_000);
    h.claude.failure = { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: h.iso(3_600_000) };
    await h.finishAt(run.id, 0, 1);
    if (lose) h.broker.afterDecide = () => { h.broker.afterDecide = undefined; throw new Error('connection reset'); };
    await quiet(() => h.engine.tick());
    h.claude.failure = undefined;
    const misfit = `broker gave step "REVIEW" a runner that does not fit its request: claude-work is blocked until ${h.iso(3_600_000)}`;
    return { run, honours, misfit };
  }

  test('R25-F7: a broker that ignores blocked and hands back the spent login fails the run with a recovery point that holds the request it sent, under a new key', async () => {
    const h = await clocked();
    const { run, misfit } = await limitOnWork(h);
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.failedStep], ['failed', misfit, null]);
    const sent = h.broker.requests.at(-1)!;
    const [kept] = r.resumePoint?.pending ?? [];
    const key = kept?.selection?.kind === 'asking' ? kept.selection.request.key : '';
    assert.match(key, new RegExp(`^${sent.key}/[0-9a-f-]{36}$`), 'the broker never answered the new key');
    assert.deepEqual(r.resumePoint, {
      pending: [{ stepId: 'review', retry: freshOf(0), selection: { kind: 'asking', request: { ...sent, key }, context: r.current } }],
      joins: {},
      reopen: [],
    });
    assert.equal(h.workload.steps.length, 1, 'the retry never started');
    assert.deepEqual(h.broker.reports.map((x) => [x.assignmentId, x.report.status]), [['asg-1', 'failed'], ['asg-2', 'failed']], 'the refused assignment is closed');
  });

  test('R25-F7: once the broker honours blocked, Resume sends the retry under a new key and it runs on another login', async () => {
    const h = await clocked();
    const { run, honours } = await limitOnWork(h);
    honours();
    const sent = h.broker.requests.length;
    await resumed(h, run.id);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    const asked = h.broker.requests.slice(sent);
    assert.deepEqual(asked.map((q) => [q.key.replace(/[0-9a-f-]{36}$/, '<uuid>'), q.blocked]), [[`${run.id}/1/<uuid>`, [{ account: 'claude-work', until: h.iso(3_600_000) }]]]);
    assert.deepEqual([r.status, r.history[1]?.stepId, r.history[1]?.status, r.history[1]?.runner?.account], ['running', 'review', 'running', 'claude-personal']);
  });

  test('R25-F7 P9: the reply with the spent login is lost; Resume sends the same key, gets the same login and keeps a point; the next Resume asks under a new key', async () => {
    const h = await clocked();
    const { run, honours, misfit } = await limitOnWork(h, true);
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.resumePoint?.pending.map((p) => p.selection?.kind)], ['failed', 'connection reset', ['asking']], 'the lost reply keeps the lookup that was sent');
    const restarted = createEngine(h.deps);
    await resumed(h, run.id, restarted);
    await quiet(() => restarted.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.error, r.resumePoint?.pending.map((p) => p.selection?.kind)], ['failed', misfit, ['asking']], 'the same key gets the spent login again');
    honours();
    await resumed(h, run.id, restarted);
    await quiet(() => restarted.tick());
    r = await h.getRun(run.id);
    assert.deepEqual(h.broker.requests.map((q) => q.key.replace(run.id, 'R').replace(/[0-9a-f-]{36}$/, '<uuid>')), ['R/0', 'R/1', 'R/1', 'R/1/<uuid>']);
    assert.deepEqual([r.status, r.history.at(-1)?.status, r.history.at(-1)?.runner?.account], ['running', 'running', 'claude-personal']);
  });

  test('R25-F7 I1-2: a Switch now made after the spent login reset keeps its block through the misfit, so Resume asks under a new key with that block and runs on another login', async () => {
    const h = await clocked({ quotaAskAfterMs: 0 });
    const run = await h.start(await h.addWorkflow([agentStep('review')], []));
    await h.engine.tick();
    const honours = ignoresBlocked(h);
    h.claude.failure = { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: h.iso(60_000) };
    await h.finishAt(run.id, 0, 1);
    await h.engine.tick();
    h.claude.failure = undefined;
    h.advance(120_000);
    await h.engine.answer((await h.getRun(run.id)).requests[0].id, { option: 'Switch now', text: '' });
    await quiet(() => h.engine.tick());
    const switched = h.broker.requests.at(-1)!;
    assert.deepEqual(switched.blocked, [{ account: 'claude-work', until: h.iso(300_000) }], 'Switch now blocks the spent login for five minutes, although its reset passed');
    assert.equal((await h.getRun(run.id)).status, 'failed');
    honours();
    h.advance(10_000);
    const sent = h.broker.requests.length;
    await resumed(h, run.id);
    await h.engine.tick();
    const asked = h.broker.requests.slice(sent);
    assert.deepEqual(asked.map((q) => [q.key.replace(/[0-9a-f-]{36}$/, '<uuid>'), q.blocked]), [[`${run.id}/1/<uuid>`, switched.blocked]], 'the block of the Switch now is sent again');
    const r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history[1]?.runner?.account, r.history[1]?.retry], ['running', 'claude-personal', { kind: 'fresh', of: 0, resumed: false }]);
  });

  test('I7-1, F1.C, F2.C: an error before a step starts keeps the pending work, with its saved lookup, also when Resume meets it again', async () => {
    const down = () => new Error('broker: request for runner failed: fetch failed (ECONNREFUSED)');
    let h = await clocked();
    let run = await line(h);
    await h.finishAt(run.id, 1, 0, 'B.');
    h.broker.down = down();
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    const between = { pending: [{ stepId: 'c', from: 1 }], joins: {}, reopen: [] };
    assert.deepEqual([r.status, r.error, r.history.length, r.resumePoint], ['failed', down().message, 2, between], 'the broker is down between two steps');
    await resumed(h, run.id);
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.resumePoint], ['failed', between], 'a Resume that meets the same error keeps its work');
    h.broker.down = undefined;
    await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[2].stepId, r.history[2].from, r.history[2].status], ['c', 1, 'running']);

    h = await clocked();
    run = await line(h);
    await h.finishAt(run.id, 1, 1, 'Broke.');
    await quiet(() => h.engine.tick());
    await resumed(h, run.id);
    h.broker.afterDecide = () => {
      h.broker.afterDecide = undefined;
      throw down();
    };
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    const [saved] = r.resumePoint?.pending ?? [];
    const lookup = h.broker.requests.at(-1)!;
    assert.deepEqual([r.status, saved.stepId, saved.retry, saved.selection?.kind === 'asking' && saved.selection.request], ['failed', 'b', freshOf(1), lookup], 'the answer to the lookup never came back');
    await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([h.broker.requests.at(-1), r.history[2].retry, r.history[2].status], [lookup, { kind: 'fresh', of: 1, resumed: false }, 'running'], 'the same lookup is sent again');

    h = await clocked();
    const away = path.join(h.projectDir, 'away');
    run = await h.start(await h.addWorkflow([agentStep('a'), agentStep('d', { cwd: away })], [edge('a', 'd')]));
    await h.engine.tick();
    await h.finishAt(run.id, 0, 0, 'A.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.error, r.resumePoint], [`working directory of step "D" does not exist: ${away}`, { pending: [{ stepId: 'd', from: 0 }], joins: {}, reopen: [] }]);
    await mkdir(away);
    await resumed(h, run.id);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual([r.history[1].stepId, r.history[1].cwd, r.history[1].status], ['d', away, 'running']);
  });

  test('I7-1: a step the error stops runs again fresh; a runner that does not fit, or one that never starts, still saves no point', async () => {
    let h = await clocked();
    let run = await h.start(await h.addWorkflow(
      [gateway('split', 'split'), agentStep('e'), agentStep('f'), agentStep('g')], [edge('split', 'e'), edge('split', 'f'), edge('e', 'g')], 'split',
    ));
    await h.engine.tick();
    h.broker.down = new Error('broker: down');
    await h.finishAt(run.id, 1, 0, 'E.');
    await quiet(() => h.engine.tick());
    let r = await h.getRun(run.id);
    assert.deepEqual([r.status, r.history[2].error, r.resumePoint?.pending], [
      'failed', 'run failed: broker: down', [{ stepId: 'f', from: 0, retry: freshOf(2) }, { stepId: 'g', from: 1 }],
    ]);

    h = await clocked();
    run = await line(h);
    h.workload.prepare = async () => {
      throw new Error('disk full');
    };
    await h.finishAt(run.id, 1, 0, 'B.');
    await quiet(() => h.engine.tick());
    r = await h.getRun(run.id);
    assert.deepEqual([r.error, r.resumePoint, h.broker.reports.at(-1)?.report.status], ['disk full', null, 'failed']);
  });
});

test('the engine harness refuses an ANSWER whose option is not a string, as production does', async () => {
  const h = await harness();
  const now = new Date().toISOString();
  await h.store.contexts.put({ ...h.context, tools: [{ name: 'hold', workflowId: 'tool-hold', fixed: {} }] });
  const tool = await h.addWorkflow([scriptStep('t1', '# hold')], []);
  await h.store.workflows.put({ ...tool, id: 'tool-hold', name: 'hold', release: 'stop', createdAt: now });
  const run = await h.start(await h.addWorkflow([scriptStep('c1', '# call'), scriptStep('c2', '# next')], [edge('c1', 'c2')]));
  await h.engine.tick();
  await h.finishCurrent(run.id, 0, 'CALL: {"tool": "hold", "input": {}}');
  await h.engine.tick();
  const childId = (await h.getRun(run.id)).calls![0].childRunId!;
  await h.engine.tick();
  await h.finishCurrent(childId, 0, 'ASK: {"title": "Stop the app?", "options": ["stop"], "to": "caller"}');
  await h.engine.tick();
  await h.engine.tick();
  const held = await h.getRun(run.id);
  const call = held.calls![0];
  assert.equal(call.status, 'ready');
  const requestId = (call.result as { requestId: string }).requestId;
  await h.finishCurrent(run.id, 0, `ANSWER: {"call": "${call.id}", "request": "${requestId}", "option": 3, "text": "x"}`);
  await h.engine.tick();
  const after = await h.getRun(run.id);
  assert.match(after.history[1].answered?.error ?? '', /"option" must be a string/);
  assert.equal(after.calls![0].status, 'ready', 'the call stays open');
  const continued = after.history[2]?.continues;
  assert.ok(continued && 'call' in continued && continued.result.state === 'failed', 'the step continues with failed');
});

test('a resumed session shown no Tools section keeps the versions it saw: a call to a tool that changed meanwhile is refused', async () => {
  const h = await harness();
  const now = new Date().toISOString();
  await h.store.contexts.put({ ...h.context, tools: [{ name: 'echo', workflowId: 'tool-echo', fixed: {} }] });
  const tool: Workflow = { id: 'tool-echo', name: 'echo', version: 1, initialStepId: 't', variables: [], steps: [scriptStep('t', '# echo')], edges: [], createdAt: now, updatedAt: now };
  await h.store.workflows.put(tool);
  h.claude.session = 'sess-1';
  const run = await h.start(await h.addWorkflow([agentStep('a')], []));
  await h.engine.tick();
  assert.match(await h.promptOf(run.id, 0), /^# Tools$/m);
  await h.finishCurrent(run.id, 0, 'ASK: Ready?');
  await h.engine.tick();

  h.store.workflows.failOn = 'tool-echo';
  await h.engine.answer((await h.getRun(run.id)).requests[0].id, { text: 'yes' });
  await quiet(() => h.engine.tick());
  const resumed = (await h.getRun(run.id)).history[1];
  assert.ok(resumed.continues && 'request' in resumed.continues && resumed.continues.resumed, 'step 1 resumes the session');
  assert.doesNotMatch(await h.promptOf(run.id, 1), /^# Tools$/m, 'the tool could not be read: the prompt has no Tools section');
  assert.deepEqual(resumed.tools, [{ name: 'echo', workflowId: 'tool-echo', version: 1 }], 'the session still holds version 1');

  h.store.workflows.failOn = undefined;
  await h.store.workflows.put({ ...tool, version: 2 });
  await h.finishCurrent(run.id, 0, 'CALL: {"tool": "echo"}');
  await h.engine.tick();
  const after = await h.getRun(run.id);
  assert.equal(after.calls![0].status, 'failed');
  assert.match((after.calls![0].result as { error: string }).error, /its workflow changed after the step was shown it \(version 1, now 2\)/);
  assert.equal((await h.store.runs.list()).filter((r) => r.parent?.runId === run.id).length, 0, 'no child ran a version the session never saw');
});

test('a resumed session gets the Tools section again only when the listing changed since it saw it', async () => {
  const h = await harness();
  const now = new Date().toISOString();
  await h.store.contexts.put({ ...h.context, tools: [{ name: 'echo', workflowId: 'tool-echo', fixed: {} }] });
  const tool: Workflow = { id: 'tool-echo', name: 'echo', version: 1, initialStepId: 't', variables: [], steps: [scriptStep('t', '# echo')], edges: [], createdAt: now, updatedAt: now };
  await h.store.workflows.put(tool);
  h.claude.session = 'sess-1';
  const run = await h.start(await h.addWorkflow([agentStep('a')], []));
  await h.engine.tick();
  assert.match(await h.promptOf(run.id, 0), /^# Tools$/m);

  const askAndAnswer = async (index: number) => {
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    await h.engine.answer(r.requests.at(-1)!.id, { text: 'yes' });
    await h.engine.tick();
    const rec = (await h.getRun(run.id)).history[index];
    assert.deepEqual(rec.continues && 'request' in rec.continues && rec.continues.resumed, true, `step ${index} resumes`);
    return h.promptOf(run.id, index);
  };
  assert.doesNotMatch(await askAndAnswer(1), /^# Tools$/m, 'the session already holds the same listing');
  await h.store.workflows.put({ ...tool, version: 2, description: 'Echoes, now with a reply.' });
  const changed = await askAndAnswer(2);
  assert.match(changed, /^# Tools$/m, 'the listing changed: the session sees it again');
  assert.match(changed, /Echoes, now with a reply\./);
  assert.deepEqual((await h.getRun(run.id)).history[2].tools, [{ name: 'echo', workflowId: 'tool-echo', version: 2 }]);
});

async function sessionWithTwoTools() {
  const h = await harness();
  const now = new Date().toISOString();
  await h.store.contexts.put({ ...h.context, tools: [{ name: 'deploy', workflowId: 'tool-deploy', fixed: {} }, { name: 'echo', workflowId: 'tool-echo', fixed: {} }] });
  const target: VariableDef = { name: 'target', type: 'string', default: 'staging' };
  const deploy: Workflow = { id: 'tool-deploy', name: 'deploy', version: 1, initialStepId: 't', variables: [target], steps: [scriptStep('t', '# deploy')], edges: [], createdAt: now, updatedAt: now };
  const echo: Workflow = { id: 'tool-echo', name: 'echo', version: 1, initialStepId: 't', variables: [], steps: [scriptStep('t', '# echo')], edges: [], createdAt: now, updatedAt: now };
  await h.store.workflows.put(deploy);
  await h.store.workflows.put(echo);
  h.claude.session = 'sess-1';
  const run = await h.start(await h.addWorkflow([agentStep('a')], []));
  await h.engine.tick();
  const askAndAnswer = async () => {
    await h.finishCurrent(run.id, 0, 'ASK: Ready?');
    await h.engine.tick();
    await h.engine.answer((await h.getRun(run.id)).requests.at(-1)!.id, { text: 'yes' });
    await quiet(() => h.engine.tick());
    const resumed = (await h.getRun(run.id)).history.at(-1)!;
    assert.ok(resumed.continues && 'request' in resumed.continues && resumed.continues.resumed, `step ${resumed.index} resumes the session`);
  };
  const callDeploy = async () => {
    await h.finishCurrent(run.id, 0, 'CALL: {"tool": "deploy"}');
    await h.engine.tick();
    const call = (await h.getRun(run.id)).calls!.at(-1)!;
    const children = (await h.store.runs.list()).filter((r) => r.parent?.runId === run.id).map((r) => r.variables);
    return { status: call.status, error: (call.result as { error?: string } | undefined)?.error, children };
  };
  return { h, run, deploy, target, askAndAnswer, callDeploy };
}

test('a resumed session shown a listing without one tool keeps the version it saw of that tool: a call after the tool changed is refused', async () => {
  const { h, deploy, target, askAndAnswer, callDeploy } = await sessionWithTwoTools();
  h.store.workflows.failOn = 'tool-deploy';
  await askAndAnswer();
  h.store.workflows.failOn = undefined;
  await h.store.workflows.put({ ...deploy, version: 2, variables: [{ ...target, default: 'production' }] });
  const call = await callDeploy();
  assert.deepEqual({ status: call.status, children: call.children }, { status: 'failed', children: [] }, 'no child ran a version the session never saw');
  assert.match(call.error ?? '', /its workflow changed after the step was shown it \(version 1, now 2\)/);
});

test('a resumed session shown a listing without one tool can still call that tool when it did not change', async () => {
  const { h, askAndAnswer, callDeploy } = await sessionWithTwoTools();
  h.store.workflows.failOn = 'tool-deploy';
  await askAndAnswer();
  h.store.workflows.failOn = undefined;
  const call = await callDeploy();
  assert.equal(call.status, 'working');
  assert.deepEqual(call.children, [{ target: 'staging' }]);
});

test('a resumed session is shown the Tools section as the listing it can read changes: full, without one tool, none, full again', async () => {
  const { h, run, askAndAnswer } = await sessionWithTwoTools();
  h.store.workflows.failOn = 'tool-deploy';
  await askAndAnswer();
  await askAndAnswer();
  h.store.workflows.failOn = undefined;
  await askAndAnswer();
  const shown = (await h.getRun(run.id)).history.map((rec) => {
    const section = rec.prompt?.sections.find((s) => s.kind === 'tools');
    return section?.kind === 'tools' ? section.tools.map((t) => t.name).join(', ') : 'no Tools section';
  });
  assert.deepEqual(shown, ['deploy, echo', 'echo', 'no Tools section', 'deploy, echo']);
});

async function retryCallsChangedTool(opts: { session: string | undefined; failTwice?: boolean }) {
  let time = Date.now();
  const h = await harness({ now: () => time });
  const now = new Date().toISOString();
  await h.store.contexts.put({ ...h.context, tools: [{ name: 'echo', workflowId: 'tool-echo', fixed: {} }] });
  const target: VariableDef = { name: 'target', type: 'string', default: 'staging' };
  const tool: Workflow = { id: 'tool-echo', name: 'echo', version: 1, initialStepId: 't', variables: [target], steps: [scriptStep('t', '# echo')], edges: [], createdAt: now, updatedAt: now };
  await h.store.workflows.put(tool);
  const run = await h.start(await h.addWorkflow([agentStep('a')], []));
  await h.engine.tick();
  h.claude.session = opts.session;
  h.claude.failure = { kind: 'capacity', message: 'Selected model is at capacity.' };
  await h.finishCurrent(run.id, 1);
  await h.engine.tick();
  let version = 1;
  if (opts.failTwice) {
    version = 2;
    await h.store.workflows.put({ ...tool, version });
    time += 30_000;
    await h.engine.tick();
    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
  }
  h.claude.failure = undefined;
  h.store.workflows.failOn = 'tool-echo';
  time += 120_000;
  await quiet(() => h.engine.tick());
  const retry = (await h.getRun(run.id)).history.at(-1)!;
  assert.deepEqual(retry.retry, { of: 0, attempt: opts.failTwice ? 2 : 1, resumed: opts.session !== undefined });
  h.store.workflows.failOn = undefined;
  await h.store.workflows.put({ ...tool, version: version + 1, variables: [{ ...target, default: 'production' }] });
  await h.finishCurrent(run.id, 0, 'CALL: {"tool": "echo"}');
  await h.engine.tick();
  const call = (await h.getRun(run.id)).calls![0];
  const children = (await h.store.runs.list()).filter((r) => r.parent?.runId === run.id).map((r) => r.variables);
  return { status: call.status, error: (call.result as { error?: string } | undefined)?.error, children };
}

test('a capacity retry that resumed the session while its tool could not be read keeps the version the session saw: a call after the tool changed is refused', async () => {
  const call = await retryCallsChangedTool({ session: 'failed-session' });
  assert.deepEqual({ status: call.status, children: call.children }, { status: 'failed', children: [] }, 'no child ran a version the session never saw');
  assert.match(call.error ?? '', /its workflow changed after the step was shown it \(version 1, now 2\)/);
});

test('a second capacity retry that resumed the session checks the version the first retry was shown, not the original one', async () => {
  const call = await retryCallsChangedTool({ session: 'failed-session', failTwice: true });
  assert.deepEqual({ status: call.status, children: call.children }, { status: 'failed', children: [] }, 'no child ran a version the session never saw');
  assert.match(call.error ?? '', /its workflow changed after the step was shown it \(version 2, now 3\)/);
});

test('a capacity retry that started a fresh session while its tool could not be read calls the tool as it is now', async () => {
  const call = await retryCallsChangedTool({ session: undefined });
  assert.equal(call.status, 'working');
  assert.deepEqual(call.children, [{ target: 'production' }]);
});

describe('failure cleanup with a live sibling', () => {
  const start = Date.parse('2026-12-15T09:00:00.000Z');

  async function failOne(workedMs = 0) {
    let now = start;
    const h = await harness({ now: () => now });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('a', 'exit 1'), agentStep('b'), agentStep('rollback')],
      [edge('split', 'a'), edge('split', 'b'), edge('b', 'rollback', onError)],
    );
    const { id } = await h.start(wf);
    await h.engine.tick();
    now += workedMs;
    await h.finishAt(id, 1, 1, 'A failed.');
    return { h, id };
  }

  test('repeated write rejection still stops the sibling and a restart never takes its error edge', async () => {
    const { h, id } = await failOne();
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('run.json replacement denied'); };
    await quiet(() => h.engine.tick());
    await quiet(() => createEngine(h.deps).tick());
    assert.equal(h.workload.live(id).length, 0);
    h.store.runs.put = put;
    const restarted = createEngine(h.deps);
    await quiet(() => restarted.tick());
    const failed = await h.getRun(id);
    assert.deepEqual([failed.status, failed.error, failed.failedStep], ['failed', 'step exited 1', 1]);
    assert.deepEqual(failed.resumePoint?.pending.map((e) => e.stepId), ['a', 'b']);
    await restarted.resume(id, { expectedUpdatedAt: failed.updatedAt });
    await restarted.tick();
    assert.deepEqual((await h.getRun(id)).history.slice(3).map((r) => r.stepId), ['a', 'b']);
  });

  test('Cancel must honor a saved failure after the primary write failed', async () => {
    const { h, id } = await failOne();
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('run.json replacement denied'); };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    const restarted = createEngine(h.deps);
    await quiet(() => rejectsWithStatus(restarted.cancel(id), 409));
    await quiet(() => restarted.tick());
    assert.equal((await h.getRun(id)).status, 'failed');
  });

  test('a saved fallback never replaces a newer primary revision', async () => {
    const { h, id } = await failOne();
    const put = h.store.runs.put.bind(h.store.runs);
    h.store.runs.put = async () => { throw new Error('run.json replacement denied'); };
    await quiet(() => h.engine.tick());
    h.store.runs.put = put;
    const newer = await h.getRun(id);
    newer.updatedAt = new Date(start + 1000).toISOString();
    await put(newer);
    assert.equal((await createEngine(h.deps).cancel(id)).status, 'cancelled');
  });

  test('when neither failure record can be saved the engine warns and retries before killing', async () => {
    const { h, id } = await failOne();
    const put = h.store.runs.put.bind(h.store.runs);
    const marker = path.join(h.store.runDir(id), '.pending-failure.json');
    h.store.runs.put = async () => {
      await mkdir(marker, { recursive: true });
      throw new Error('run.json replacement denied');
    };
    const { logged } = await capture(() => h.engine.tick());
    assert.ok(logged.some((message) => message.includes('could not record failure') && message.includes('may still run')));
    assert.equal(h.workload.live(id).length, 1);
    await rm(marker, { recursive: true });
    h.store.runs.put = put;
    await quiet(() => h.engine.tick());
    assert.equal(h.workload.live(id).length, 0);
    assert.deepEqual((await h.getRun(id)).resumePoint?.pending.map((e) => e.stepId), ['a', 'b']);
  });

  async function lateExit(workedMs: number, limited: boolean, restart: boolean) {
    const { h, id } = await failOne(workedMs);
    h.claude.readFailure = createHarnessAdapters().get('claude').readFailure!;
    const held = holdKill(h);
    const tick = quiet(() => h.engine.tick());
    await held.entered;
    const saved = await h.getRun(id);
    if (limited) {
      const resetsAt = start / 1000 + 3600;
      await writeFile(path.join(h.store.stepDir(id, 2), 'log.txt'), claudeLog('b-session', { limit: { resetsAt } }));
    }
    await h.finishAt(id, 2, 1, 'VARS: {"leak":"yes"}');
    held.release();
    await tick;
    const engine = createEngine(h.deps);
    if (restart) {
      h.store.runs.items.set(id, saved);
      h.workload.revive(id);
      h.broker.reports.length = 0;
      await quiet(() => engine.tick());
    }
    const failed = await h.getRun(id);
    const resumed = await engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
    await quiet(() => engine.tick());
    return { h, failed, resumed, next: await h.getRun(id) };
  }

  for (const restart of [false, true]) {
    test(`a late quota refusal after long work asks before retrying${restart ? ' after a restart' : ''}`, async () => {
      const { h, failed, resumed, next } = await lateExit(20 * 60_000, true, restart);
      const late = failed.history[2];
      assert.deepEqual([failed.error, failed.failedStep, late.exitCode, late.failure?.kind], ['step exited 1', 1, 1, 'usage_limit']);
      assert.equal(failed.current.vars.leak, undefined);
      assert.deepEqual(h.broker.reports.map(({ report }) => [report.status, report.failure?.kind]), [['failed', 'usage_limit']]);
      assert.deepEqual(resumed.requests.filter((q) => q.status === 'open').map((q) => [q.stepIndex, q.purpose]), [[2, 'quota']]);
      assert.deepEqual(next.history.slice(3).map((r) => r.stepId), ['a']);
    });
  }

  // Unit 5 check 8 (late-question-reopened-twice): each late result is its own decision, and a sibling may stay unknown in between.
  for (const first of ['the asker', 'the other'] as const) for (const quota of [false, true]) {
    test(`two siblings end before any stop after the failure was saved, ${first} seen first: their ${quota ? 'quota ' : ''}question is never open while the run ends, and Resume asks it once`, async () => {
      let now = start;
      const h = await harness({ now: () => now, onRequest: 'notify' });
      h.claude.readFailure = createHarnessAdapters().get('claude').readFailure!;
      const wf = await h.addWorkflow(
        [gateway('split', 'split'), scriptStep('a', 'exit 1'), agentStep('b'), agentStep('c')],
        [edge('split', 'a'), edge('split', 'b'), edge('split', 'c')],
      );
      const { id } = await h.start(wf);
      await h.engine.tick();
      now += 20 * 60_000;
      await h.finishAt(id, 1, 1, 'A failed.');
      const asker = 2, other = 3, hidden = h.store.stepDir(id, first === 'the asker' ? other : asker);
      const put = h.store.runs.put.bind(h.store.runs);
      const saves: Run[] = [];
      h.store.runs.put = async (x: Run) => {
        await put(x);
        saves.push(structuredClone(x));
        if (saves.length > 1 || x.ending?.kind !== 'failure') return;
        // Both end after the failure is saved and before Rails asks them to stop. One of them cannot be read for a while.
        if (quota) await writeFile(path.join(h.store.stepDir(id, asker), 'log.txt'), claudeLog('b-session', { limit: { resetsAt: start / 1000 + 3600 } }));
        await h.finishAt(id, asker, quota ? 1 : 0, quota ? 'Out of quota.' : 'ASK: {"title":"Go?","options":["yes","no"]}');
        await h.finishAt(id, other, 0, 'C.');
        h.workload.hidden.set(hidden, 'completion.json cannot be read: EACCES');
      };
      await quiet(() => h.engine.tick());
      await quiet(() => h.engine.tick());
      const mid = await h.getRun(id);
      assert.deepEqual([mid.status, mid.ending?.kind, mid.history[first === 'the asker' ? other : asker].attempt?.knowledge.kind], ['running', 'failure', 'unknown']);
      if (first === 'the asker') assert.equal(mid.history[asker].status, quota ? 'failed' : 'succeeded', 'the late result of the asker is in');

      h.workload.hidden.delete(hidden);
      now += 120_000;
      const restarted = createEngine(h.deps);
      await quiet(() => restarted.tick());
      const failed = await h.getRun(id);
      assert.deepEqual([failed.status, failed.error, failed.history.map((r) => r.exitCode)], ['failed', 'step exited 1', [0, 1, quota ? 1 : 0, 0]]);
      for (const saved of saves) assert.deepEqual(saved.requests.filter((q) => q.status === 'open'), [], 'no save shows a question while the run ends, also not to a caller');
      assert.equal(h.notified.length, 0, 'nothing is announced while the run ends');
      const asked = failed.requests.filter((q) => q.stepIndex === asker);
      assert.deepEqual(failed.resumePoint?.reopen, asked.map((q) => q.id), 'the point asks each late question once');

      h.store.runs.put = put;
      const back = await restarted.resume(id, { expectedUpdatedAt: failed.updatedAt });
      const open = back.requests.filter((q) => q.status === 'open');
      assert.deepEqual(open.map((q) => [q.stepIndex, q.purpose]), [[asker, quota ? 'quota' : undefined]], 'Resume asks the question once');
      assert.deepEqual(h.notified.map((n) => n.env.WF_REQUEST_ID), open.map((q) => q.id), 'only the question asked again is announced');
      await quiet(() => restarted.tick());
      assert.deepEqual((await h.getRun(id)).history.slice(failed.history.length).map((r) => r.stepId), ['a'], 'only the failed work runs again');
    });
  }

  test('a short late quota refusal keeps the spent login blocked', async () => {
    const { h, next } = await lateExit(60_000, true, false);
    assert.deepEqual(h.broker.requests.at(-1)?.blocked, [{ account: 'claude-work', until: new Date(start + 3_600_000).toISOString() }]);
    assert.equal(next.history.find((r) => r.index > 2 && r.stepId === 'b')?.runner?.account, 'claude-personal');
  });

  test('an unclassified late nonzero exit keeps its code, but cannot take the error edge', async () => {
    const { h, failed, next } = await lateExit(20 * 60_000, false, true);
    assert.deepEqual([failed.history[2].status, failed.history[2].exitCode, failed.history[2].failure], ['failed', 1, undefined]);
    assert.deepEqual(h.broker.reports.map(({ report }) => [report.status, report.exitCode]), [['failed', 1]]);
    assert.deepEqual(next.history.slice(3).map((r) => r.stepId), ['a', 'b']);
  });
});

/**
 * S1-R2. In a split, A fails while B, a codex step, ends by itself with a terminal capacity failure and exit 137. However that end
 * arrives, the record, the API and the broker keep the real exit and the provider's failure, and Resume keeps the capacity retry: its
 * delay, its runner and its count. Cancel keeps the facts too, and stays final.
 */
describe('S1-R2: the end of a sibling that arrives while its run ends keeps its facts', () => {
  const start = Date.parse('2026-12-15T09:00:00.000Z');
  const overloaded = { kind: 'capacity', message: 'fixture overload' } as const;

  async function split(maxStepsPerRun?: number) {
    let now = start;
    const h = await harness({ now: () => now, maxStepsPerRun });
    const wf = await h.addWorkflow(
      [gateway('split', 'split'), scriptStep('a', 'exit 1'), codexStep('b'), agentStep('rollback')],
      [edge('split', 'a'), edge('split', 'b'), edge('b', 'rollback', onError)],
    );
    const { id } = await h.start(wf);
    await h.engine.tick();
    const b = (await h.getRun(id)).history.find((r) => r.stepId === 'b')!;
    return { h, id, b, advance: (ms: number) => { now += ms; }, now: () => now };
  }
  const bEnds = async (h: Harness, id: string, index: number) => {
    h.codex.failure = overloaded;
    await h.finishAt(id, index, 137);
  };
  const reportsOf = (h: Harness, assignmentId: string) => h.broker.reports.filter((x) => x.assignmentId === assignmentId).map(({ report: { finishedAt: _f, ...rest } }) => rest);

  for (const arrival of ['with the failure', 'after the failure', 'after the failure, unreadable until a restart'] as const) {
    test(`S1-R2: B's capacity failure that arrives ${arrival} is kept, and Resume waits for its retry`, async () => {
      const { h, id, b, advance, now } = await split();
      let engine = h.engine;
      if (arrival === 'with the failure') {
        await h.finishAt(id, 1, 1, 'A failed.');
        await bEnds(h, id, b.index);
        await quiet(() => engine.tick());
      } else {
        const held = holdKill(h);
        await h.finishAt(id, 1, 1, 'A failed.');
        const tick = quiet(() => engine.tick());
        await held.entered;
        await bEnds(h, id, b.index);
        if (arrival !== 'after the failure') h.workload.hidden.set(h.store.stepDir(id, b.index), 'completion.json cannot be read: EACCES');
        held.release();
        await tick;
        if (arrival !== 'after the failure') {
          await quiet(() => engine.tick());
          const mid = await h.getRun(id);
          assert.deepEqual([mid.status, mid.history[b.index].status, mid.history[b.index].attempt?.knowledge.kind], ['running', 'running', 'unknown'], 'an unknown end is not taken for one');
          h.workload.hidden.clear();
          advance(60_000);
          engine = createEngine(h.deps);
          await quiet(() => engine.tick());
        }
      }
      // Duplicate looks change nothing.
      await quiet(() => engine.tick());
      await quiet(() => engine.tick());
      const failed = await h.getRun(id);
      const rec = failed.history[b.index];
      assert.deepEqual([failed.status, failed.error, failed.failedStep], ['failed', 'step exited 1', 1]);
      assert.deepEqual([rec.status, rec.exitCode, rec.failure], ['failed', 137, overloaded]);
      const view = toRunView(failed).history[b.index];
      assert.deepEqual([view.exitCode, view.failure], [137, overloaded], 'the API shows them');
      assert.deepEqual(reportsOf(h, b.runner!.assignmentId), [{ status: 'failed', exitCode: 137, failure: overloaded }]);
      const pending = failed.resumePoint?.pending ?? [];
      assert.deepEqual(pending.map((e) => [e.stepId, e.retry && 'kind' in e.retry ? e.retry.kind : 'capacity']), [['a', 'fresh'], ['b', 'capacity']]);
      const retry = capacity(pending[1])!;
      assert.deepEqual([retry.stepIndex, retry.attempt, retry.maxAttempts], [b.index, 1, 3]);
      assert.ok(Date.parse(retry.notBefore) >= now() + 30_000 - 1_000, retry.notBefore);

      await engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
      await quiet(() => engine.tick());
      let next = await h.getRun(id);
      assert.deepEqual(next.history.slice(failed.history.length).map((r) => r.stepId), ['a'], 'B waits for its retry');
      advance(Date.parse(retry.notBefore) - now() + 1);
      await quiet(() => engine.tick());
      next = await h.getRun(id);
      const again = next.history.slice(failed.history.length).find((r) => r.stepId === 'b');
      assert.ok(again, 'B is retried at its time');
      assert.deepEqual([capacityLink(again.retry)?.attempt, capacityLink(again.retry)?.of, again.runner?.account], [1, b.index, b.runner?.account]);
      assert.equal(next.history.filter((r) => r.stepId === 'rollback').length, 0, 'no error edge of a sibling');
    });
  }

  test('S1-R2: a late capacity failure whose retries are spent follows its step\'s transition, as an ordinary end does', async () => {
    const { h, id, b } = await split(3);
    const held = holdKill(h);
    await h.finishAt(id, 1, 1, 'A failed.');
    const tick = quiet(() => h.engine.tick());
    await held.entered;
    await bEnds(h, id, b.index);
    held.release();
    await tick;
    const r = await h.getRun(id);
    const rec = r.history[b.index];
    assert.deepEqual([r.status, rec.status, rec.exitCode, rec.failure], ['failed', 'failed', 137, overloaded]);
    assert.match(rec.error ?? '', /Retry stopped: step limit reached\.$/);
    assert.deepEqual(r.resumePoint?.pending.map((e) => [e.stepId, e.retry && 'kind' in e.retry ? e.retry.kind : e.retry ? 'capacity' : 'next']), [['a', 'fresh'], ['rollback', 'next']]);
  });

  test('S1-R2: Cancel after B ended by itself keeps its exit and failure, reports them, and retries nothing', async () => {
    const { h, id, b } = await split();
    await bEnds(h, id, b.index);
    const cancelled = await quiet(() => h.engine.cancel(id));
    await quiet(() => h.engine.tick());
    const r = await h.getRun(id);
    const rec = r.history[b.index];
    assert.deepEqual([cancelled.status, r.status, r.resumePoint, r.pending], ['cancelled', 'cancelled', undefined, []]);
    assert.deepEqual([rec.status, rec.error, rec.exitCode, rec.failure], ['failed', 'cancelled', 137, overloaded]);
    assert.deepEqual(reportsOf(h, b.runner!.assignmentId), [{ status: 'failed', exitCode: 137, failure: overloaded }]);
    assert.equal(r.history.filter((x) => x.stepId === 'rollback').length, 0);
  });

  test('S1-R2: a sibling that Rails stopped keeps its real exit, and is reported as cancelled', async () => {
    const { h, id, b } = await split();
    await h.finishAt(id, 1, 1, 'A failed.');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(id);
    const rec = r.history[b.index];
    assert.deepEqual([r.status, rec.status, rec.error, rec.exitCode, rec.failure], ['failed', 'failed', 'run failed: step exited 1', 143, undefined]);
    assert.deepEqual(reportsOf(h, b.runner!.assignmentId), [{ status: 'cancelled', exitCode: 143 }]);
    assert.deepEqual(r.resumePoint?.pending.map((e) => [e.stepId, e.retry && 'kind' in e.retry ? e.retry.kind : 'capacity']), [['a', 'fresh'], ['b', 'fresh']]);
  });

  /**
   * Check 11. B's log is read by the real codex reader. Whatever that reading is, the retry in the resume point, the record, the API and
   * the broker all follow the same one: a read that fails and then works is the capacity failure; one that keeps failing is no refusal,
   * and says so; a log with no provider event is an ordinary exit.
   */
  const realCapacity = { kind: 'capacity', message: capacityMessage } as const;
  for (const log of ['readable', 'denied once', 'denied while nothing is saved, readable after a restart', 'denied for the reads of one decision', 'denied', 'without a provider event'] as const) {
    test(`S1-R2: B's provider log ${log}: one reading decides its retry and what is shown and reported`, async () => {
      const { h, id, b, advance, now } = await split();
      const real = createHarnessAdapters().get('codex').readFailure!;
      const denied = log === 'denied' ? Infinity : log === 'denied once' ? 1 : log === 'denied for the reads of one decision' ? 3 : 0;
      let reads = 0;
      let denyAll = log === 'denied while nothing is saved, readable after a restart';
      const errors: string[] = [];
      h.codex.readFailure = async (inv) => {
        const deny = ++reads <= denied || denyAll;
        if (deny) await chmod(inv.logFile, 0);
        try {
          return await real(inv);
        } catch (err) {
          errors.push((err as NodeJS.ErrnoException).code ?? String(err));
          throw err;
        } finally {
          if (deny) await chmod(inv.logFile, 0o600);
        }
      };
      const held = holdKill(h);
      await h.finishAt(id, 1, 1, 'A failed.');
      const tick = quiet(() => h.engine.tick());
      await held.entered;
      const dir = await h.finishAt(id, b.index, 137);
      await writeFile(path.join(dir, 'log.txt'), log === 'without a provider event' ? JSON.stringify({ type: 'turn.started' }) : capacityLog);
      let engine = h.engine;
      if (denyAll) {
        // Nothing of the decision is kept: run.json and the fallback record are both refused.
        const put = h.store.runs.put.bind(h.store.runs);
        h.store.runs.put = async () => { throw new Error('disk full'); };
        const runDir = h.store.runDir(id);
        await chmod(runDir, 0o500);
        held.release();
        try { await tick; } finally { await chmod(runDir, 0o700); h.store.runs.put = put; }
        assert.deepEqual([(await h.getRun(id)).status, h.broker.reports.length], ['running', 0], 'nothing was kept or told');
        denyAll = false;
        engine = createEngine(h.deps);
        await quiet(() => engine.tick());
      } else {
        held.release();
        await tick;
      }
      const failed = await h.getRun(id);
      const readsAtDecision = reads;
      // Duplicate looks and a fresh engine change nothing, and read nothing again.
      await quiet(() => engine.tick());
      await quiet(() => createEngine(h.deps).tick());
      assert.deepEqual(await h.getRun(id), failed, 'later looks change nothing');
      assert.equal(reads, readsAtDecision, 'the decision is not made again');

      const rec = failed.history[b.index];
      const view = toRunView(failed).history[b.index];
      const reported = reportsOf(h, b.runner!.assignmentId);
      const pending = failed.resumePoint?.pending ?? [];
      const retryOfB = pending.find((e) => e.stepId === 'b');
      assert.deepEqual([failed.status, rec.status, rec.exitCode, rec.attempt?.lifecycle.kind === 'ended' && rec.attempt.lifecycle.end], ['failed', 'failed', 137, { kind: 'exited', code: 137, stopped: false }]);
      const capacityKept = log === 'readable' || log === 'denied once' || log === 'denied while nothing is saved, readable after a restart';
      if (capacityKept) {
        assert.deepEqual([rec.failure, view.failure], [realCapacity, realCapacity]);
        assert.deepEqual(reported, [{ status: 'failed', exitCode: 137, failure: realCapacity }]);
        const retry = capacity(retryOfB)!;
        assert.deepEqual([retry.stepIndex, retry.attempt, retry.maxAttempts], [b.index, 1, 3]);
        assert.equal(Date.parse(retry.notBefore), now() + 30_000, 'the pinned delay from the decision');
        assert.doesNotMatch(rec.error ?? '', /could not read/);
      } else {
        assert.deepEqual([rec.failure, view.failure, reported], [undefined, undefined, [{ status: 'failed', exitCode: 137 }]], 'no refusal is inferred');
        assert.equal(retryOfB?.retry && 'kind' in retryOfB.retry ? retryOfB.retry.kind : 'capacity', 'fresh');
        if (log !== 'without a provider event') {
          assert.match(rec.error ?? '', /could not read the provider's failure, so the step is taken as an exit without one: EACCES/);
          assert.match(view.error ?? '', /could not read the provider's failure/);
        } else assert.doesNotMatch(rec.error ?? '', /could not read/);
      }
      assert.deepEqual(errors, log === 'denied' || log === 'denied for the reads of one decision' ? ['EACCES', 'EACCES', 'EACCES'] : log === 'denied once' ? ['EACCES'] : log === 'readable' || log === 'without a provider event' ? [] : errors, 'a read that fails is tried again, a bounded number of times');
      if (log === 'denied while nothing is saved, readable after a restart') assert.ok(errors.length >= 3 && errors.every((e) => e === 'EACCES'), String(errors));

      // Resume on both sides of the retry's time: B waits for it when it is a capacity retry, and starts at once when it is not.
      await engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
      await quiet(() => engine.tick());
      const resumed = await h.getRun(id);
      const started = () => h.workload.steps.filter((x) => x.runId === id).length;
      const bAgain = (r: Run) => r.history.slice(failed.history.length).filter((x) => x.stepId === 'b');
      assert.equal(bAgain(resumed).length, capacityKept ? 0 : 1, capacityKept ? 'B waits for its retry' : 'a fresh B starts at once');
      if (capacityKept) {
        const before = started();
        advance(Date.parse(capacity(retryOfB)!.notBefore) - now() - 1);
        await quiet(() => engine.tick());
        assert.equal(started(), before, 'not before its time');
        advance(2);
        await quiet(() => engine.tick());
        const again = bAgain(await h.getRun(id));
        assert.equal(again.length, 1, 'B is retried at its time');
        assert.deepEqual([capacityLink(again[0].retry)?.attempt, capacityLink(again[0].retry)?.of, again[0].runner?.account], [1, b.index, b.runner?.account]);
      }
      assert.equal((await h.getRun(id)).history.filter((x) => x.stepId === 'rollback').length, 0, 'no error edge of a sibling');
    });
  }

  for (const denied of [1, Infinity]) {
    test(`S1-R2: an ordinary end whose provider log is denied ${denied === 1 ? 'once gets its capacity retry' : 'every time is an exit without a provider failure, and says why'}`, async () => {
      let now = start;
      const h = await harness({ now: () => now });
      const { id } = await h.start(await h.addWorkflow([codexStep('b')], []));
      await h.engine.tick();
      const real = createHarnessAdapters().get('codex').readFailure!;
      let reads = 0;
      h.codex.readFailure = async (inv) => {
        const deny = ++reads <= denied;
        if (deny) await chmod(inv.logFile, 0);
        try { return await real(inv); } finally { if (deny) await chmod(inv.logFile, 0o600); }
      };
      const dir = await h.finishCurrent(id, 137);
      await writeFile(path.join(dir, 'log.txt'), capacityLog);
      await quiet(() => h.engine.tick());
      const r = await h.getRun(id);
      const rec = r.history[0];
      const reported = h.broker.reports.map(({ report: { finishedAt: _f, ...rest } }) => rest);
      if (denied === 1) {
        assert.deepEqual([r.status, rec.exitCode, rec.failure, reported], ['running', 137, realCapacity, [{ status: 'failed', exitCode: 137, failure: realCapacity }]]);
        assert.equal(Date.parse(capacity(r.pending[0])!.notBefore), now + 30_000);
      } else {
        assert.deepEqual([r.status, rec.exitCode, rec.failure, r.pending, reported], ['failed', 137, undefined, [], [{ status: 'failed', exitCode: 137 }]]);
        assert.match(rec.error ?? '', /could not read the provider's failure, so the step is taken as an exit without one: EACCES/);
        assert.equal(reads, 3);
      }
    });
  }

  test('S1-R2: a sibling Rails stopped whose provider was busy keeps both facts and its capacity retry, and the broker hears it was cancelled', async () => {
    const { h, id, b } = await split();
    h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    await writeFile(path.join(h.store.stepDir(id, b.index), 'log.txt'), capacityLog);
    await h.finishAt(id, 1, 1, 'A failed.');
    await quiet(() => h.engine.tick());
    const r = await h.getRun(id);
    const rec = r.history[b.index];
    assert.deepEqual(rec.attempt?.lifecycle.kind === 'ended' && rec.attempt.lifecycle.end, { kind: 'exited', code: 143, signal: 'SIGTERM', stopped: true });
    assert.deepEqual([r.status, rec.status, rec.exitCode, rec.failure], ['failed', 'failed', 143, realCapacity]);
    assert.deepEqual(reportsOf(h, b.runner!.assignmentId), [{ status: 'cancelled', exitCode: 143, failure: realCapacity }]);
    assert.equal(capacity(r.resumePoint?.pending.find((e) => e.stepId === 'b'))?.attempt, 1, 'the provider proved the model busy: its retry stays');
  });
});

describe('a supervised step and a crash of Rails (unit 5)', () => {
  /** Rails dies right after the n-th save or effect: nothing later is saved or done, and what is under way is never answered. */
  function diesAfter(h: Harness, n: number) {
    const { get, list, put } = h.store.runs;
    const { launch, stop } = h.workload;
    let events = 0, dead = false;
    const counted = <A extends unknown[], R>(act: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (dead) throw new Error('rails died');
      const result = await act(...args);
      if (++events === n) dead = true;
      if (dead) throw new Error('rails died');
      return result;
    };
    const aliveOnly = <A extends unknown[], R>(act: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => { if (dead) throw new Error('rails died'); return act(...args); };
    Object.assign(h.store.runs, { get: aliveOnly(get.bind(h.store.runs)), list: aliveOnly(list.bind(h.store.runs)) });
    h.store.runs.put = counted(put.bind(h.store.runs));
    h.workload.launch = counted(launch);
    h.workload.stop = counted(stop);
    return { died: () => dead, restart() { Object.assign(h.store.runs, { get, list, put }); Object.assign(h.workload, { launch, stop }); } };
  }

  for (const how of ['every step succeeds', 'a step fails beside another', 'the owner cancels'] as const) {
    test(`S5-3: Rails dies after each save and each effect while ${how}: after a restart every step was started at most once, and the run ends the same`, async () => {
      for (let n = 1; ; n++) {
        const h = await harness();
        const run = await h.start(await h.addWorkflow(
          [gateway('split', 'split'), scriptStep('a', '#'), scriptStep('b', '#'), gateway('join', 'join'), scriptStep('c', '#')],
          [edge('split', 'a'), edge('split', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'c')], 'split',
        ));
        const crash = diesAfter(h, n);
        let { engine } = h;
        for (let i = 0; i < 8; i++) {
          await quiet(() => engine.tick());
          if (how === 'the owner cancels' && i === 2) await quiet(() => engine.cancel(run.id).catch(() => undefined));
          if (crash.died() && engine === h.engine) {
            crash.restart();
            // The decision that death cut short may still have written its fallback beside the run. A dead Rails does not.
            await rm(path.join(h.store.runDir(run.id), '.pending-failure.json'), { force: true });
            engine = createEngine(h.deps);
          }
          for (const step of h.workload.live(run.id)) {
            const id = step.label.slice(step.label.indexOf('-') + 1);
            if (how === 'every step succeeds' || id === 'c') h.workload.finish(step, 0);
            else if (how === 'a step fails beside another' && id === 'a') h.workload.finish(step, 1);
          }
        }
        let r = await h.getRun(run.id);
        if (how === 'the owner cancels' && r.status === 'running') r = await engine.cancel(run.id);
        const what = `${how}, event ${n}: ${JSON.stringify(r.history.map((x) => [x.stepId, x.status, x.error]))}`;
        assert.equal(r.status, { 'every step succeeds': 'done', 'a step fails beside another': 'failed', 'the owner cancels': 'cancelled' }[how], what);
        assert.deepEqual(h.workload.steps.map((s) => s.label).sort(), how === 'every step succeeds' ? ['1-a', '2-b', '4-c'] : ['1-a', '2-b'], what);
        assert.deepEqual(h.workload.live(run.id), [], what);
        if (how === 'a step fails beside another') assert.deepEqual([r.error, r.resumePoint?.pending.map((p) => p.stepId)], ['step exited 1', ['a', 'b']], what);
        if (!crash.died()) { assert.ok(n > 6, `only ${n} events`); break; }
      }
    });
  }

  const limitLog = (h: Harness, id: string, resetsAt: number) => writeFile(path.join(h.store.stepDir(id, 0), 'log.txt'), claudeLog('s', { limit: { resetsAt } }));

  for (const firstLook of ['while it works', 'only when it is over'] as const) {
    test(`S5-7: a claim that came later than the quota threshold is no work: a quick refusal, seen ${firstLook}, retries by itself; a long session still asks`, async () => {
      for (const worked of [1_000, 70_000]) {
        let time = Date.parse('2026-12-15T09:00:00.000Z');
        const h = await harness({ now: () => time, quotaAskAfterMs: 60_000 });
        h.claude.readFailure = createHarnessAdapters().get('claude').readFailure!;
        const run = await h.start(await h.addWorkflow([agentStep('a')], []));
        h.workload.terminal = 'frozen';
        await h.engine.tick();
        time += 65_000;
        h.workload.thaw();
        const claimedAt = new Date(time).toISOString();
        if (firstLook === 'while it works') { await h.engine.tick(); await h.engine.tick(); }
        time += worked;
        await limitLog(h, run.id, time / 1000 + 3600);
        await h.finishAt(run.id, 0, 1);
        time += 300_000; // Nobody looked for a while. That is no work either.
        await h.engine.tick();
        await h.engine.tick();
        const r = await h.getRun(run.id);
        assert.deepEqual([r.history[0].startedAt, r.history[0].failure?.kind], [claimedAt, 'usage_limit']);
        if (worked < 60_000) assert.deepEqual([r.requests, r.history[1]?.retry], [[], { kind: 'fresh', of: 0, resumed: false }]);
        else assert.deepEqual([r.status, r.requests[0]?.purpose, r.history.length], ['waiting', 'quota', 1]);
      }
    });
  }

  test('a sibling that exits 0 only after Rails had sent its stop did not finish its work: Resume runs it again', async () => {
    for (const stopped of [false, true]) {
      const h = await harness();
      const run = await h.start(await h.addWorkflow([gateway('split', 'split'), scriptStep('a', '#'), scriptStep('b', '#')], [edge('split', 'a'), edge('split', 'b')], 'split'));
      await h.engine.tick();
      await h.finishAt(run.id, 1, 1);
      const at = new Date().toISOString();
      h.workload.stop = async () => ({ kind: 'completed', claimedAt: at, at, code: 0, stopped });
      await quiet(() => h.engine.tick());
      const r = await h.getRun(run.id);
      assert.deepEqual([r.status, r.history[2].status, r.resumePoint?.pending.map((p) => p.stepId)], stopped ? ['failed', 'failed', ['a', 'b']] : ['failed', 'succeeded', ['a']]);
    }
  });

  test('S5-5: exit 137 with a usage limit in the log is a usage limit; a step that is lost is none, whatever its log says', async () => {
    for (const how of ['exit 137', 'lost'] as const) {
      const h = await harness();
      h.claude.readFailure = createHarnessAdapters().get('claude').readFailure!;
      const run = await h.start(await h.addWorkflow([agentStep('a')], []));
      await h.engine.tick();
      await limitLog(h, run.id, Math.floor(Date.now() / 1000) + 3600);
      if (how === 'lost') h.workload.loseRun(run.id);
      else await h.finishAt(run.id, 0, 137);
      await quiet(() => h.engine.tick());
      const r = await h.getRun(run.id);
      if (how === 'lost') assert.deepEqual([r.status, r.history[0].failure, r.history[0].exitCode], ['failed', undefined, undefined]);
      else assert.deepEqual([r.history[0].failure?.kind, r.history[0].exitCode, r.history[1]?.retry], ['usage_limit', 137, { kind: 'fresh', of: 0, resumed: false }]);
    }
  });
});

test('confirm-ended observes outside the lock and cannot commit over a changed run', async () => {
  const h = await harness();
  const run = await h.start(await h.addWorkflow([agentStep('a')], []));
  await h.engine.tick();
  h.workload.unclear = 'cannot check the lock';
  await h.engine.tick();
  const old = await h.getRun(run.id);
  const attempt = old.history[0].attempt!;
  assert.equal(attempt.knowledge.kind, 'unknown');
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  h.workload.observe = async () => {
    enter();
    await gate;
    return { kind: 'unknown', claimedAt: old.history[0].startedAt, noSurvivorsSeen: true, reason: 'missing lock' };
  };
  const confirming = h.engine.confirmEnded(run.id, 0, { attemptId: attempt.id, expectedUpdatedAt: old.updatedAt });
  await entered;
  const paused = await h.engine.pause(run.id);
  release();
  await rejectsWithStatus(confirming, 409);
  assert.deepEqual(await h.getRun(run.id), paused);
});

test('both historical endings adopt a running legacy sibling and persist its stop before acting', async () => {
  for (const kind of ['failure', 'cancel']) {
    const h = await harness();
    const run = await h.start(await h.addWorkflow([scriptStep('a', 'true')], []));
    await h.engine.tick();
    await asLegacy(h, run.id);
    const old = await h.getRun(run.id);
    if (kind === 'failure') {
      old.resumePoint = { pending: [{ stepId: 'a', retry: { kind: 'fresh', stepIndex: 0 } }], joins: {}, reopen: [] };
      old.error = 'another step failed';
    } else {
      old.requests.push({ id: 'q', runId: run.id, stepIndex: 0, stepName: 'a', status: 'answered', createdAt: old.createdAt,
        title: 'Quota', options: ['Stop'], to: 'user', purpose: 'quota', answer: { option: 'Stop', text: '', by: 'user', at: old.updatedAt } });
    }
    await h.store.runs.put(old);
    const seen: unknown[] = [];
    h.legacy.stop = async ({ startedAt }) => {
      const saved = await h.getRun(run.id);
      const attempt = saved.history[0].attempt;
      seen.push([saved.ending?.kind, attempt?.host, attempt?.intent.kind]);
      return { kind: 'dead', evidence: 'no-process', claimedAt: startedAt };
    };
    await quiet(() => createEngine(h.deps).tick());
    assert.deepEqual(seen, [[kind, 'legacy', 'stop']]);
    assert.equal((await h.getRun(run.id)).status, kind === 'failure' ? 'failed' : 'cancelled');
  }
});

/** The base engine reported 137 on socket loss. Its Resume could already be on disk. */
async function savedLegacyRetry(h: Harness, id: string) {
  const run = await h.getRun(id);
  const rec = run.history.at(-1)!;
  delete rec.attempt;
  Object.assign(rec, { status: 'failed', exitCode: 137, finishedAt: run.updatedAt });
  delete run.execution;
  run.pending = [restartEntry(rec, 'fresh')];
  await h.store.runs.put(run);
  return run;
}

test('an active legacy step retains provider evidence on a real 137', async () => {
  for (const provider of ['codex', 'claude'] as const) {
    const time = Date.now();
    const h = await harness({ now: () => time, quotaAskAfterMs: 0 });
    const { id } = await h.start(await h.addWorkflow([provider === 'codex' ? codexStep('a') : agentStep('a')], []));
    await h.engine.tick();
    await asLegacy(h, id);
    const dir = h.store.stepDir(id, 0);
    h[provider].readFailure = createHarnessAdapters().get(provider).readFailure!;
    await writeFile(path.join(dir, 'log.txt'), provider === 'codex' ? capacityLog : claudeLog('a', { limit: { resetsAt: null } }));
    await writeFile(path.join(dir, 'exit'), '137');
    await h.engine.tick();
    const run = await h.getRun(id);
    assert.deepEqual([run.history[0].exitCode, run.history[0].failure?.kind], [137, provider === 'codex' ? 'capacity' : 'usage_limit']);
    if (provider === 'codex') {
      assert.deepEqual(run.pending.map(capacity), [{ stepIndex: 0, attempt: 1, maxAttempts: 3, notBefore: new Date(time + 30_000).toISOString() }]);
    } else assert.deepEqual(run.requests.map((q) => q.purpose), ['quota']);
  }
});

test('an already saved legacy Resume waits across restart and backoff, even with a broker reservation', async () => {
  for (const mode of ['loss', 'success', 'capacity']) {
    let time = Date.now();
    const h = await harness({ now: () => time });
    const { id } = await h.start(await h.addWorkflow([codexStep('a')], []));
    await h.engine.tick();
    const old = await savedLegacyRetry(h, id);
    const request = { ...h.broker.requests[0], key: id + '/1' };
    const runner = h.answer(request.key, request);
    old.pending[0].selection = { kind: 'asking', request, assignmentId: runner.assignmentId };
    await h.store.runs.put(old);
    let checks = 0;
    const observe = h.legacy.observe;
    h.legacy.observe = async (step) => {
      checks++;
      const saved = await h.getRun(id);
      assert.equal(saved.history[0].attempt?.host, 'legacy');
      if (checks === 1) throw new Error('listing failed');
      return observe(step);
    };
    await h.engine.tick();
    const held = await h.getRun(id);
    assert.deepEqual([checks, held.history.length, held.history[0].attempt?.knowledge.kind], [1, 1, 'unknown']);
    assert.deepEqual(held.pending, old.pending);
    assert.equal(held.history[0].exitCode, undefined);
    const restarted = createEngine(h.deps);
    time += 1999;
    await restarted.tick();
    assert.deepEqual([checks, h.broker.requests.length, h.workload.steps.length], [1, 1, 1]);
    if (mode !== 'loss') {
      const dir = h.store.stepDir(id, 0);
      await writeFile(path.join(dir, 'exit'), mode === 'success' ? '0' : '137');
      await writeFile(path.join(dir, 'log.txt'), capacityLog);
      h.codex.readFailure = createHarnessAdapters().get('codex').readFailure!;
    }
    time++;
    await restarted.tick();
    const back = await h.getRun(id);
    assert.equal(checks, 2);
    assert.equal(back.history[0].attempt?.id, held.history[0].attempt?.id);
    if (mode === 'loss') {
      assert.deepEqual([back.history.length, back.history[1].runner?.assignmentId, back.pending], [2, runner.assignmentId, []]);
      assert.equal(h.broker.reports.length, 0);
    } else {
      assert.deepEqual(h.broker.reports.map((r) => [r.assignmentId, r.report.status]), [[runner.assignmentId, 'cancelled']]);
      assert.equal(back.history.length, 1);
      if (mode === 'success') assert.deepEqual([back.status, back.pending], ['done', []]);
      else {
        assert.equal(capacity(back.pending[0])?.attempt, 1);
        time += 30_000;
        await restarted.tick();
        assert.notEqual(h.broker.requests.at(-1)?.key, request.key);
        assert.equal((await h.getRun(id)).history.length, 2);
      }
    }
  }
});

test('a reserved legacy retry waits for every predecessor without repeating older transitions or reports', async () => {
  let time = Date.now();
  const h = await harness({ now: () => time });
  const { id } = await h.start(await h.addWorkflow([codexStep('a')], []));
  await h.engine.tick();
  const run = await savedLegacyRetry(h, id);
  const original = run.history[0];
  // Two ambiguous failures, then a real exit 1. Only the last attempt is being retried.
  for (const index of [1, 2]) {
    run.history.push({ ...original, index, exitCode: index === 1 ? 137 : 1, retry: { kind: 'fresh', of: index - 1, resumed: false } });
    await mkdir(h.store.stepDir(id, index), { recursive: true });
  }
  const request = { ...h.broker.requests[0], key: id + '/3' };
  const runner = h.answer(request.key, request);
  run.pending = [{ ...restartEntry(run.history[2], 'fresh'), selection: { kind: 'asking', request, assignmentId: runner.assignmentId } }];
  await h.store.runs.put(run);

  const checks: number[] = [];
  const observe = h.legacy.observe;
  h.legacy.observe = async (step) => {
    checks.push(step.index);
    if (step.index === 0 && time < ready) throw new Error('listing failed');
    return observe(step);
  };
  const ready = time + 2000;
  await h.engine.tick();
  const held = await h.getRun(id);
  assert.deepEqual(checks, [0, 1]);
  assert.equal(held.history[0].attempt?.knowledge.kind, 'unknown');
  assert.equal(held.history[1].attempt?.lifecycle.kind, 'ended');
  assert.deepEqual(held.pending, run.pending);
  assert.deepEqual(held.history[2], run.history[2]);
  const restarted = createEngine(h.deps);
  time = ready - 1;
  await restarted.tick();
  assert.deepEqual([checks, h.broker.requests.length, h.workload.steps.length], [[0, 1], 1, 1]);
  assert.deepEqual((await h.getRun(id)).pending, run.pending);

  await writeFile(path.join(h.store.stepDir(id, 0), 'exit'), '0');
  time++;
  await restarted.tick();
  await restarted.tick();
  const resumed = await h.getRun(id);
  assert.deepEqual(checks, [0, 1, 0]);
  assert.deepEqual([resumed.history[0].status, resumed.history[0].exitCode], ['succeeded', 0]);
  assert.equal(resumed.history[0].report, undefined);
  assert.deepEqual(resumed.history[2], run.history[2]);
  assert.deepEqual([resumed.history.length, resumed.history[3].retry?.of, resumed.history[3].runner?.assignmentId], [4, 2, runner.assignmentId]);
  assert.deepEqual([resumed.pending, h.broker.reports, h.workload.steps.length], [[], [], 2]);
});
