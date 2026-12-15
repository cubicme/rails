// User journeys over HTTP with every real module wired as in index.ts, except tmux and usage:
// a recording executor stands in for tmux, and the real broker runs in-process on the shipped
// broker.json with usage the test sets (every account has room unless a journey exhausts it).
// Rails talks to it through the real HTTP client. The test plays each agent by leaving the files
// its CLI would leave: the stream-json log `claude -p` tees (batch), the last-message and session
// files claude-step's Stop hook writes (interactive), or the -o file and the JSONL log of
// `codex exec --json`.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createBroker } from '../broker/application/broker';
import { loadBrokerConfig } from '../broker/config';
import type { BrokerConfig } from '../broker/config.types';
import { createAssignmentStore } from '../broker/infra/assignments';
import { brokerErrorHandler, createBrokerRouter } from '../broker/infra/http';
import { exhaustedWindow, fableWeek, FakeUsageReader } from '../broker/testing/fakes';
import { CLAUDE_LIMIT_TEXT, claudeLog } from './testing/fakes';
import type { PromptText, RequestSummary, RunSummary } from '../shared/api';
import type { AssignmentRecord, CostReport, RunnerRequest, TokenUsage } from '../shared/broker';
import type { Context, Run, Step, StepRecord, Workflow } from '../shared/types';
import { apiErrorHandler, createApi } from './api';
import { createBrokerClient } from './brokerClient';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import type { AppConfig, BrokerClient, Executor, RunStepOptions, Store } from './interfaces';
import { createStore } from './store';

const BROKER_JSON = fileURLToPath(new URL('../broker.json', import.meta.url));
const shippedConfig = JSON.parse(readFileSync(fileURLToPath(new URL('../config.json', import.meta.url)), 'utf8')) as AppConfig;

/** The shipped config.json, so a journey runs with what production reads. The broker url is the in-process broker's. */
const journeyConfig: AppConfig = { ...shippedConfig, maxStepsPerRun: 30 };

/** Records launches instead of opening tmux windows; a step finishes when the test writes its exit file. */
class RecordingExecutor implements Executor {
  readonly sessions = new Set<string>();
  readonly launched: RunStepOptions[] = [];

  async ensureSession(runId: string): Promise<void> {
    this.sessions.add(runId);
  }
  async runStep(opts: RunStepOptions): Promise<void> {
    if (!this.sessions.has(opts.runId)) throw new Error(`no session for run ${opts.runId}`);
    this.launched.push(structuredClone(opts));
  }
  async stepExit(stepDir: string): Promise<number | undefined> {
    let raw: string;
    try {
      raw = await readFile(path.join(stepDir, 'exit'), 'utf8');
    } catch {
      return undefined;
    }
    return /^\s*-?\d+\s*$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
  }
  async isSessionAlive(runId: string): Promise<boolean> {
    return this.sessions.has(runId);
  }
  async killSession(runId: string): Promise<void> {
    this.sessions.delete(runId);
  }
  attachCommand(runId: string): string {
    return `tmux attach -t wf-${runId}`;
  }
}

/** Listens on a free loopback port and closes when the test ends. Returns the base URL. */
async function serve(t: TestContext, app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * The real broker on the shipped broker.json (changed by `brokerConfig` when a journey needs it),
 * with an in-memory assignment store, usage the test sets and the clock `now`.
 */
async function startBroker(t: TestContext, brokerConfig: (config: BrokerConfig) => void = () => {}, now: () => number = Date.now) {
  const config = loadBrokerConfig(BROKER_JSON);
  brokerConfig(config);
  const usage = new FakeUsageReader(config.accounts.map((a) => a.id));
  const assignments = createAssignmentStore(':memory:');
  let ids = 0;
  const service = createBroker({ config, usage, assignments, clock: { now: () => new Date(now()) }, ids: { next: () => `asg-${++ids}` } });
  const url = `${await serve(t, express().use(express.json()).use('/broker', createBrokerRouter(service)).use(brokerErrorHandler))}/broker`;
  return { config, usage, url };
}

async function app(
  t: TestContext,
  opts: { now?: () => number; brokerConfig?: (config: BrokerConfig) => void } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rails-journey-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const dataDir = path.join(root, 'data');

  const broker = await startBroker(t, opts.brokerConfig, opts.now);
  const config: AppConfig = { ...journeyConfig, broker: { url: broker.url } };
  const client = createBrokerClient(config.broker.url);
  const store = createStore(dataDir);
  const executor = new RecordingExecutor();

  const crash: { after?: (request: RunnerRequest) => boolean; dead: boolean } = { dead: false };
  function engineOver(dir: string) {
    const real = createStore(dir);
    const runs: Store['runs'] = {
      list: () => real.runs.list(),
      get: (id) => real.runs.get(id),
      put: async (run) => {
        if (crash.dead) throw new Error('rails died');
        await real.runs.put(run);
      },
      remove: (id) => real.runs.remove(id),
    };
    const http = createBrokerClient(config.broker.url);
    const lossy: BrokerClient = {
      catalog: () => http.catalog(),
      report: (id, report) => http.report(id, report),
      async requestRunner(request) {
        const answer = await http.requestRunner(request);
        if (crash.after?.(request)) {
          crash.after = undefined;
          crash.dead = true;
          throw new Error('rails died before it read the answer');
        }
        return answer;
      },
    };
    return createEngine({
      store: { ...real, runs },
      broker: lossy,
      harnesses: createHarnessAdapters(),
      scripts: createScriptRunner(),
      executor,
      fsm: createFsm(),
      config,
      now: opts.now ?? Date.now,
    });
  }
  let engine = engineOver(dataDir);
  function restart(): void {
    crash.dead = false;
    engine = engineOver(dataDir);
  }

  const runs = new Proxy({} as ReturnType<typeof createEngine>, { get: (_target, name) => Reflect.get(engine, name) });
  const base = `${await serve(t, express().use(express.json()).use('/api', createApi({ store, broker: client, runs })).use(apiErrorHandler))}/api`;

  /** The broker's assignments, oldest first, once `count` of them carry a report (reports are sent without waiting). */
  async function reported(count: number): Promise<AssignmentRecord[]> {
    let records: AssignmentRecord[] = [];
    for (let i = 0; i < 50; i++) {
      records = (await (await fetch(`${broker.url}/assignments?limit=500`)).json()) as AssignmentRecord[];
      if (records.filter((r) => r.report !== undefined).length >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return records.reverse();
  }

  async function call<T = any>(method: string, route: string, body?: unknown) {
    const res = await fetch(base + route, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';
    const parsed: T = text && type.startsWith('application/json') ? JSON.parse(text) : undefined;
    return { status: res.status, body: parsed, text, type };
  }

  async function getRun(runId: string): Promise<Run> {
    const res = await call<Run>('GET', `/runs/${runId}`);
    assert.equal(res.status, 200, res.text);
    return res.body;
  }

  /** Ticks until `reached(run)` holds, so the journeys do not depend on how much one tick does. */
  async function settle(runId: string, reached: (run: Run) => boolean, what: string): Promise<Run> {
    let run = await getRun(runId);
    for (let i = 0; i < 5 && !reached(run); i++) {
      await engine.tick();
      run = await getRun(runId);
    }
    assert.ok(reached(run), `${what}; run is ${run.status} (${run.error ?? 'no error'}) with ${run.history.length} step(s)`);
    return run;
  }

  const dispatched = (index: number) => (run: Run) =>
    run.history.length > index && executor.launched.some((l) => l.runId === run.id && l.stepIndex === index);
  const ended = (run: Run) => run.status !== 'running' && run.status !== 'paused' && run.status !== 'waiting';
  const waiting = (run: Run) => run.status === 'waiting';

  /** What the engine handed the executor for step `index` of a run. */
  function launch(runId: string, index: number): RunStepOptions {
    const found = executor.launched.filter((l) => l.runId === runId && l.stepIndex === index).at(-1);
    assert.ok(found, `step ${index} of run ${runId} was launched`);
    return found;
  }

  /**
   * Makes the running agent step finish with `message`, as the real CLI would leave it, in the
   * session `session` (a fresh id per step unless given; null: the CLI printed none). `result` adds
   * fields to the result event of a claude batch log (`modelUsage`, say); the exit code is 0 unless given.
   */
  async function agentFinishes(
    runId: string,
    index: number,
    message: string,
    session: string | null = `session-${index}`,
    opts: { result?: Record<string, unknown>; exitCode?: number } = {},
  ): Promise<void> {
    const { command, stepDir } = launch(runId, index);
    const runner = (await getRun(runId)).history[index].runner;
    assert.ok(runner, `step ${index} has a runner`);
    const { kind, driver } = runner;
    const named = (pattern: RegExp, what: string) => {
      const file = pattern.exec(command)?.[1];
      assert.ok(file, `${kind} ${driver} command names its ${what}: ${command}`);
      return file;
    };
    if (kind === 'claude' && driver === 'interactive') {
      await writeFile(named(/claude-step "[^"]+" "([^"]+)"/, 'last-message file'), message);
      if (session !== null) await writeFile(path.join(stepDir, 'session'), `${session}\n`);
    } else if (kind === 'claude') {
      const events = [
        ...(session !== null ? [{ type: 'system', subtype: 'init', session_id: session }] : []),
        { type: 'assistant', message: { content: [{ type: 'text', text: message }] } },
        {
          type: 'result',
          subtype: 'success',
          result: message,
          usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 40 },
          ...(session !== null && { session_id: session }),
          ...opts.result,
        },
      ];
      await writeFile(named(/ \| tee "([^"]+)"/, 'log file'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    } else {
      await writeFile(named(/ -o "([^"]+)"/, 'last-message file'), message);
      const thread = session !== null ? [{ type: 'thread.started', thread_id: session }] : [];
      const events = [...thread, { type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 70 } }];
      await writeFile(named(/ \| tee "([^"]+)"/, 'log file'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
    await writeFile(path.join(stepDir, 'exit'), `${opts.exitCode ?? 0}\n`);
  }

  async function createProject(extra: Record<string, unknown> = {}): Promise<Context> {
    const res = await call<Context>('POST', '/contexts', { name: 'Project', cwd: projectDir, text: 'A web app.', ...extra });
    assert.equal(res.status, 201, res.text);
    return res.body;
  }

  async function saveWorkflow(body: unknown): Promise<Workflow> {
    const res = await call<Workflow>('POST', '/workflows', body);
    assert.equal(res.status, 201, res.text);
    return res.body;
  }

  async function startRun(
    workflow: Workflow,
    context: Context,
    request = '',
    variables?: Record<string, string>,
  ): Promise<Run> {
    const res = await call<Run>('POST', '/runs', { workflowId: workflow.id, contextId: context.id, request, variables });
    assert.equal(res.status, 201, res.text);
    return res.body;
  }

  return {
    broker,
    crash,
    restart,
    tick: () => engine.tick(),
    reported,
    call,
    getRun,
    settle,
    dispatched,
    ended,
    waiting,
    launch,
    agentFinishes,
    createProject,
    saveWorkflow,
    startRun,
    projectDir,
    dataDir,
    executor,
  };
}

/** A step as the editor sends it, on opus unless `extra` says otherwise. Extras may be invalid on purpose. */
function step(id: string, extra: Record<string, unknown> = {}): Step {
  return { id, name: id, kind: 'agent', model: 'opus', dispatch: `Do ${id}.`, script: '', position: { x: 0, y: 0 }, ...extra } as Step;
}

/** The claude subshell around a rendered command: the unset lines (a batch step also drops tmux's client variables), then bin/ on PATH. */
const CLAUDE_SUBSHELL = String.raw`^\(\nunset CLAUDECODE [^\n]+\nunset CLAUDE_CONFIG_DIR [^\n]+\n(?:unset TMUX TMUX_PANE\n)?export PATH='[^']*\/bin':"\$PATH" CLAUDE_STEP_NODE='[^']+'\n`;

function always(id: string, from: string, to: string) {
  return { id, from, to, rule: { kind: 'always' } };
}


test('journey: a capacity retry persists its deadline, respects Pause, and resumes the Codex session on the same login', async (t) => {
  let time = Date.now();
  const h = await app(t, { now: () => time });
  const context = await h.createProject();
  const workflow = await h.saveWorkflow({
    name: 'Review', initialStepId: 'review',
    steps: [step('review', { model: 'gpt-6-astra', effort: 'high' })], edges: [],
  });
  const run = await h.startRun(workflow, context, 'Review the existing changes');
  await h.settle(run.id, h.dispatched(0), 'the first attempt starts');
  const first = h.launch(run.id, 0);
  const message = 'Selected model is at capacity. Please try a different model.';
  await writeFile(path.join(first.stepDir, 'log.txt'), [
    { type: 'thread.started', thread_id: 'capacity-thread' },
    { type: 'error', message },
    { type: 'turn.failed', error: { message } },
  ].map((event) => JSON.stringify(event)).join('\n'));
  await writeFile(path.join(first.stepDir, 'exit'), '1\n');
  const scheduled = await h.settle(run.id, (r) => !!r.pending[0]?.retry, 'the retry is scheduled');
  assert.equal(scheduled.status, 'running');
  assert.equal(scheduled.history[0].error, message);
  const persisted = JSON.parse(await readFile(path.resolve(first.stepDir, '../../run.json'), 'utf8')) as Run;
  assert.deepEqual(persisted.pending[0]?.retry, {
    stepIndex: 0, attempt: 1, maxAttempts: 3, notBefore: new Date(time + 30_000).toISOString(),
  });
  assert.equal((await h.call('POST', `/runs/${run.id}/pause`)).status, 200);
  const paused = await h.settle(run.id, (r) => r.status === 'paused', 'the scheduled retry pauses');
  assert.deepEqual(paused.pending[0]?.retry, persisted.pending[0]?.retry);
  time += 30_000;
  assert.equal((await h.call('POST', `/runs/${run.id}/resume`)).status, 200);
  const retried = await h.settle(run.id, h.dispatched(1), 'the retry starts');
  assert.equal(retried.pending[0]?.retry, undefined);
  assert.deepEqual(retried.history[1].retry, { of: 0, attempt: 1, resumed: true });
  assert.deepEqual(
    [retried.history[1].runner?.harness, retried.history[1].runner?.account],
    [retried.history[0].runner?.harness, retried.history[0].runner?.account],
  );
  assert.match(h.launch(run.id, 1).command, /exec resume .* -m 'gpt-6-astra' -c 'model_reasoning_effort="high"'.*"capacity-thread" -/);
  const prompt = await h.call<PromptText>('GET', `/runs/${run.id}/steps/1/prompt`);
  assert.match(prompt.body.text, /Review the existing changes/);
  assert.match(prompt.body.text, /Do not repeat completed actions/);
  await h.agentFinishes(run.id, 1, 'Reviewed.\nOUTCOME: PASS', 'capacity-thread');
  const finished = await h.settle(run.id, h.ended, 'the run completes');
  assert.equal(finished.status, 'done');
  assert.deepEqual(finished.history.map((r) => r.status), ['failed', 'succeeded']);

  // The broker knows both attempts and how they ended: the retry asked with a pin on the first one's login.
  const records = await h.reported(2);
  assert.deepEqual(records.map((r) => [r.key, r.request.pin, r.report?.status, r.report?.failure?.kind]), [
    [`${run.id}/0`, undefined, 'failed', 'capacity'],
    [`${run.id}/1`, { harness: 'codex', account: 'chatgpt' }, 'succeeded', undefined],
  ]);
  assert.deepEqual(records[1].report?.tokens, { input: 500, output: 70, cached: 200 });
});

test('journey: a planner on opus at max effort hands over to an implementer on codex at high effort, and the broker hears how each went', async (t) => {
  const { call, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun, reported } = await app(t);
  const context = await createProject();

  const saved = await saveWorkflow({
    name: 'Plan then implement',
    initialStepId: 'plan',
    steps: [
      step('plan', { model: 'opus', effort: 'max' }),
      step('implement', { model: 'gpt-6-astra', effort: 'high' }),
    ],
    edges: [always('e1', 'plan', 'implement')],
  });
  const reloaded = (await call<Workflow>('GET', `/workflows/${saved.id}`)).body;
  assert.deepEqual(
    reloaded.steps.map((s) => [s.id, s.model, s.effort]),
    [['plan', 'opus', 'max'], ['implement', 'gpt-6-astra', 'high']],
  );

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the planner is dispatched');
  assert.match(
    launch(run.id, 0).command,
    new RegExp(`${CLAUDE_SUBSHELL}claude -p --output-format stream-json --verbose --model 'opus' --effort max < "[^"]+" \\| tee "[^"]+"\\n\\)$`),
  );

  await agentFinishes(run.id, 0, 'Plan ready.');
  await settle(run.id, dispatched(1), 'the implementer is dispatched');
  assert.match(launch(run.id, 1).command, /\ncodex .*exec .*-m 'gpt-6-astra' -c 'model_reasoning_effort="high"' -o /);

  await agentFinishes(run.id, 1, 'Implemented.');
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(
    finished.history.map((r) => [r.stepName, r.runner?.harness, r.runner?.account, r.runner?.model, r.runner?.effort, r.status]),
    [
      ['plan', 'claude', 'claude-work', 'opus', 'max', 'succeeded'],
      ['implement', 'codex', 'chatgpt', 'gpt-6-astra', 'high', 'succeeded'],
    ],
  );
  assert.deepEqual(finished.history.map((r) => r.tokens), [{ input: 1000, output: 40, cached: 900, cacheWrite: 90 }, { input: 500, output: 70, cached: 200 }]);

  const records = await reported(2);
  assert.deepEqual(
    records.map((r) => [r.key, r.assignment.kind === 'runner' ? r.assignment.runner.assignmentId : '', r.report?.status, r.report?.exitCode, r.report?.tokens]),
    [
      [`${run.id}/0`, finished.history[0].runner?.assignmentId, 'succeeded', 0, { input: 1000, output: 40, cached: 900, cacheWrite: 90 }],
      [`${run.id}/1`, finished.history[1].runner?.assignmentId, 'succeeded', 0, { input: 500, output: 70, cached: 200 }],
    ],
  );
});

test('journey: a planner on GPT-6.2 Astra hands over to an implementer on GPT-6.2 Sol, both on the ChatGPT login', async (t) => {
  const { settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();

  const saved = await saveWorkflow({
    name: 'Plan on Astra, implement on Sol',
    initialStepId: 'plan',
    steps: [
      step('plan', { model: 'gpt-6.2-astra', effort: 'xhigh' }),
      step('implement', { model: 'gpt-6.2-sol', effort: 'low' }),
    ],
    edges: [always('e1', 'plan', 'implement')],
  });

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the planner is dispatched');
  assert.match(launch(run.id, 0).command, /\ncodex .*exec .*-m 'gpt-6\.2-astra' -c 'model_reasoning_effort="xhigh"' -o /);

  await agentFinishes(run.id, 0, 'Plan ready.');
  await settle(run.id, dispatched(1), 'the implementer is dispatched');
  assert.match(launch(run.id, 1).command, /\ncodex .*exec .*-m 'gpt-6\.2-sol' -c 'model_reasoning_effort="low"' -o /);

  await agentFinishes(run.id, 1, 'Implemented.');
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(
    finished.history.map((r) => [r.runner?.harness, r.runner?.account, r.runner?.model, r.runner?.effort, r.status]),
    [
      ['codex', 'chatgpt', 'gpt-6.2-astra', 'xhigh', 'succeeded'],
      ['codex', 'chatgpt', 'gpt-6.2-sol', 'low', 'succeeded'],
    ],
  );
});

test('journey: a reviewer on GPT-6.3 Astra runs on Codex with the ChatGPT login, and the broker prices its tokens at the Astra list price', async (t) => {
  const { broker, reported, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const since = new Date(Date.now() - 60_000).toISOString();
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Review on Astra',
    initialStepId: 'review',
    steps: [step('review', { model: 'gpt-6.3-astra', effort: 'xhigh' })],
    edges: [],
  });

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the reviewer is dispatched');
  assert.match(launch(run.id, 0).command, /\ncodex .*exec .*-m 'gpt-6\.3-astra' -c 'model_reasoning_effort="xhigh"' -o /);

  await agentFinishes(run.id, 0, 'Reviewed.');
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(
    finished.history.map((r) => [r.runner?.harness, r.runner?.account, r.runner?.model, r.runner?.effort, r.status]),
    [['codex', 'chatgpt', 'gpt-6.3-astra', 'xhigh', 'succeeded']],
  );

  await reported(1);
  const until = new Date(Date.now() + 60_000).toISOString();
  const costs = (await (await fetch(`${broker.url}/costs?since=${since}&until=${until}`)).json()) as CostReport;
  assert.deepEqual(costs.models, [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', attempts: 1, tokens: { input: 500, output: 70, cached: 200 }, usd: (300 * 8 + 200 * 0.4 + 70 * 40) / 1_000_000 },
  ]);
});

test('journey: when the work login is out, a work step runs on the personal login under its config dir, and the record says why', async (t) => {
  const { broker, settle, dispatched, launch, createProject, saveWorkflow, startRun } = await app(t);
  broker.usage.exhaust('claude-work');
  const context = await createProject();
  const saved = await saveWorkflow({ name: 'Review', initialStepId: 'review', steps: [step('review', { effort: 'high' })], edges: [] });

  const run = await startRun(saved, context);
  const running = await settle(run.id, dispatched(0), 'the review is dispatched');
  const personal = broker.config.accounts.find((a) => a.id === 'claude-personal');
  assert.ok(personal?.env.CLAUDE_CONFIG_DIR, 'sanity: the personal login has a config dir');
  const lines = launch(run.id, 0).command.split('\n');
  const unset = lines.findIndex((l) => l.startsWith('unset CLAUDE_CONFIG_DIR'));
  const exported = lines.indexOf(`export CLAUDE_CONFIG_DIR='${personal.env.CLAUDE_CONFIG_DIR}'`);
  assert.ok(unset >= 0 && exported > unset, 'the inherited login is cleared, then the runner sets its own');
  assert.ok(!(`CLAUDE_CONFIG_DIR` in (launch(run.id, 0).env ?? {})));
  const runner = running.history[0].runner;
  assert.deepEqual([runner?.harness, runner?.account, runner?.model, runner?.effort], ['claude', 'claude-personal', 'opus', 'high']);
  assert.match(runner?.reason ?? '', /work accounts exhausted/);
});

const ASTRA_LINE = {
  id: 'gpt-6.3-astra',
  label: 'GPT-6.3 Astra',
  attempts: 1,
  tokens: { input: 500, output: 70, cached: 200 },
  usd: (300 * 8 + 200 * 0.4 + 70 * 40) / 1_000_000,
};

async function costsSince(brokerUrl: string, since: string): Promise<CostReport> {
  const until = new Date(Date.now() + 60_000).toISOString();
  return (await (await fetch(`${brokerUrl}/costs?since=${since}&until=${until}`)).json()) as CostReport;
}

test('journey: in a personal context an opus step runs on the personal login while the work login has room, falls back to GPT-6.3 Astra once that login is out, and gets no runner when no personal login runs either model', async (t) => {
  const { broker, reported, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const since = new Date(Date.now() - 60_000).toISOString();
  const context = await createProject({ personal: true });
  assert.equal(context.personal, true);
  const saved = await saveWorkflow({ name: 'Review', initialStepId: 'review', steps: [step('review', { effort: 'high' })], edges: [] });

  const run = await startRun(saved, context);
  const running = await settle(run.id, dispatched(0), 'the review is dispatched');
  const runner = running.history[0].runner;
  assert.deepEqual([runner?.harness, runner?.account, runner?.model, runner?.effort], ['claude', 'claude-personal', 'opus', 'high']);
  const personal = broker.config.accounts.find((a) => a.id === 'claude-personal');
  assert.ok(personal?.env.CLAUDE_CONFIG_DIR, 'sanity: the personal login has a config dir');
  assert.ok(launch(run.id, 0).command.split('\n').includes(`export CLAUDE_CONFIG_DIR='${personal.env.CLAUDE_CONFIG_DIR}'`));

  broker.usage.exhaust('claude-personal');
  const second = await startRun(saved, context);
  const onAstra = (await settle(second.id, dispatched(0), 'the review is dispatched on the fallback model')).history[0].runner;
  assert.deepEqual([onAstra?.harness, onAstra?.account, onAstra?.model, onAstra?.effort], ['codex', 'chatgpt', 'gpt-6.3-astra', 'high']);
  assert.match(
    onAstra?.reason ?? '',
    /^fallback to gpt-6\.3-astra: personal step: codex on chatgpt.*; no account can run opus for a personal step now \(claude-work: serves only work steps; claude-personal: Session is exhausted\)/,
  );
  assert.match(launch(second.id, 0).command, /\ncodex .*exec .*-m 'gpt-6\.3-astra' -c 'model_reasoning_effort="high"' -o /);
  await agentFinishes(second.id, 0, 'Reviewed on Astra.');
  assert.equal((await settle(second.id, ended, 'the fallback run ends')).status, 'done');
  await reported(1);
  assert.deepEqual((await costsSince(broker.url, since)).models, [ASTRA_LINE]);

  broker.usage.set('claude-personal', { unavailableModels: ['opus'] }).set('chatgpt', { unavailableModels: ['gpt-6.3-astra'] });
  const failed = await settle((await startRun(saved, context)).id, ended, 'the third run ends');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.history[0].runner, undefined, 'it never lands on claude-work');
  assert.match(failed.error ?? '', /^no runner: .*personal.*fallback to gpt-6\.3-astra/);
  assert.ok(!wasLaunched(launch, failed.id, 0), 'nothing ran for the step without a runner');
  const refusal = (await reported(1)).find((r) => r.key === `${failed.id}/0`)?.assignment;
  assert.deepEqual(refusal && Object.keys(refusal).sort(), ['kind', 'reason']);
});

test('journey: a fable step whose logins are out of their Fable week runs on GPT-6.3 Astra with the ChatGPT login, priced at Astra, while opus runs on the same logins', async (t) => {
  const { broker, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun, reported } = await app(t);
  const since = new Date(Date.now() - 60_000).toISOString();
  broker.usage.exhaust('claude-work', fableWeek()).exhaust('claude-personal', fableWeek());
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Fable first',
    initialStepId: 'think',
    steps: [step('think', { model: 'fable', effort: 'xhigh' }), step('done')],
    edges: [always('e1', 'think', 'done')],
  });

  const run = await startRun(saved, context);
  const think = (await settle(run.id, dispatched(0), 'the thinker is dispatched')).history[0].runner;
  assert.deepEqual([think?.harness, think?.account, think?.model, think?.effort], ['codex', 'chatgpt', 'gpt-6.3-astra', 'xhigh']);
  assert.match(
    think?.reason ?? '',
    /^fallback to gpt-6\.3-astra: preferred: codex on work account chatgpt.*; no account can run fable now \(claude-work: Fable is exhausted; claude-personal: Fable is exhausted\)/,
  );
  assert.match(launch(run.id, 0).command, /\ncodex .*exec .*-m 'gpt-6\.3-astra' -c 'model_reasoning_effort="xhigh"' -o /);

  await agentFinishes(run.id, 0, 'Thought on Astra.');
  const done = (await settle(run.id, dispatched(1), 'the next step is dispatched')).history[1].runner;
  assert.deepEqual([done?.harness, done?.account, done?.model], ['claude', 'claude-work', 'opus']);
  await agentFinishes(run.id, 1, 'Done on opus.');
  assert.equal((await settle(run.id, ended, 'the run ends')).status, 'done');
  await reported(2);
  assert.deepEqual((await costsSince(broker.url, since)).models.find((m) => m.id === 'gpt-6.3-astra'), ASTRA_LINE);
});

test('journey: a fable step that no login can run, on either model, takes its error edge; without one the run fails with the broker reason', async (t) => {
  const { broker, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun, reported } = await app(t);
  broker.usage
    .set('claude-work', { unavailableModels: ['fable'] })
    .set('claude-personal', { unavailableModels: ['fable'] })
    .set('chatgpt', { unavailableModels: ['gpt-6.3-astra'] });
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Fable first',
    initialStepId: 'think',
    steps: [step('think', { model: 'fable' }), step('done'), step('fallback', { name: 'On opus' })],
    edges: [always('e1', 'think', 'done'), { id: 'e2', from: 'think', to: 'fallback', rule: { kind: 'error' } }],
  });

  const run = await startRun(saved, context);
  const moved = await settle(run.id, dispatched(1), 'the error edge is taken');
  const [think, fallback] = moved.history;
  assert.equal(think.status, 'failed');
  assert.equal(think.exitCode, 1);
  assert.equal(think.runner, undefined);
  assert.match(think.error ?? '', /^no runner: no account can run fable now \(claude-work: fable is unavailable.*; fallback to gpt-6\.3-astra: .*chatgpt: gpt-6\.3-astra is unavailable/);
  assert.equal(moved.pending[0]?.retry, undefined, 'no runner is not a capacity failure');
  assert.ok(!wasLaunched(launch, run.id, 0), 'nothing ran for the step without a runner');
  assert.deepEqual([fallback.stepId, fallback.runner?.account, fallback.runner?.model], ['fallback', 'claude-work', 'opus']);

  await agentFinishes(run.id, 1, 'Thought on opus.');
  assert.equal((await settle(run.id, ended, 'the run ends')).status, 'done');
  const records = await reported(1);
  assert.deepEqual(records.map((r) => [r.key, r.assignment.kind, r.report?.status]), [
    [`${run.id}/0`, 'none', undefined],
    [`${run.id}/1`, 'runner', 'succeeded'],
  ]);
  assert.equal(records[0].assignment.kind === 'none' && records[0].assignment.retryAt, undefined, 'nothing to wait for');

  // Without an error edge the run fails with the broker's reason.
  broker.usage.set('claude-work', { unavailableModels: ['opus'] }).set('claude-personal', { unavailableModels: ['opus'] });
  const alone = await saveWorkflow({ name: 'Opus alone', initialStepId: 'a', steps: [step('a')], edges: [] });
  const failed = await settle((await startRun(alone, context)).id, ended, 'the run ends');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /^no runner: no account can run opus/);
});

test('journey: the shipped broker answers a step whose logins of both models are out with a timed refusal: the earliest opening, or a check when no login says', async (t) => {
  const broker = await startBroker(t);
  const ask = async (key: string) => {
    const res = await fetch(`${broker.url}/runners`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, model: 'opus', effort: 'high' }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as AssignmentRecord['assignment'];
  };
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const claudeOpens = inHours(2);
  const astraOpens = inHours(1);
  broker.usage
    .exhaust('claude-work', exhaustedWindow({ resetsAt: claudeOpens }))
    .exhaust('claude-personal', exhaustedWindow({ resetsAt: claudeOpens }))
    .exhaust('chatgpt', exhaustedWindow({ kind: 'weekly', label: 'Week', resetsAt: astraOpens }));

  const known = await ask('timed/0');
  assert.equal(known.kind, 'none');
  assert.equal(known.kind === 'none' && known.retryAt, new Date(astraOpens).toISOString());
  assert.match(known.kind === 'none' ? known.reason : '', /^no account can run opus now .*; fallback to gpt-6\.3-astra: no account can run gpt-6\.3-astra now/);

  broker.usage.set('claude-work').set('claude-personal').set('chatgpt');
  broker.usage.exhaust('claude-work').exhaust('claude-personal').exhaust('chatgpt');
  const before = Date.now();
  const unknown = await ask('timed/1');
  const after = Date.now();
  const check = unknown.kind === 'none' && unknown.retryAt ? Date.parse(unknown.retryAt) : Number.NaN;
  assert.ok(check >= before + 300_000 && check <= after + 300_000, `a check five minutes on, got ${String(unknown.kind === 'none' && unknown.retryAt)}`);
  assert.match(unknown.kind === 'none' ? unknown.reason : '', /no reset time is known, so check again at /);
});

test('journey: a step no login can run for now waits for the opening the broker names, spends no step, then asks under a new key and runs', async (t) => {
  let time = Date.now();
  const h = await app(t, { now: () => time });
  const opens = new Date(time + 3_600_000).toISOString();
  h.broker.usage
    .exhaust('claude-work', exhaustedWindow({ resetsAt: opens }))
    .exhaust('claude-personal', exhaustedWindow({ resetsAt: opens }))
    .exhaust('chatgpt', exhaustedWindow({ kind: 'weekly', label: 'Week', resetsAt: opens }));
  const context = await h.createProject();
  const workflow = await h.saveWorkflow({ name: 'Review', initialStepId: 'review', steps: [step('review', { effort: 'high' })], edges: [] });
  const run = await h.startRun(workflow, context);
  await h.tick();
  await h.tick();
  let r = await h.getRun(run.id);
  assert.deepEqual([r.status, r.history.length, r.pending.length], ['running', 0, 1]);
  const selection = r.pending[0].selection;
  assert.equal(selection?.kind === 'waiting' && selection.notBefore, opens);
  assert.match(selection?.kind === 'waiting' ? selection.reason : '', /^no account can run opus now .*; fallback to gpt-6\.3-astra: /);
  assert.deepEqual((await h.reported(0)).map((x) => [x.key, x.assignment.kind]), [[`${run.id}/0`, 'none']], 'a tick before the opening asks nothing');

  h.broker.usage.set('claude-work').set('claude-personal').set('chatgpt');
  time = Date.parse(opens);
  r = await h.settle(run.id, h.dispatched(0), 'the step starts at the opening');
  const records = await h.reported(0);
  assert.equal(records.length, 2);
  assert.match(records[1].key, new RegExp(`^${run.id}/0/[0-9a-f-]{36}$`));
  assert.deepEqual([r.history[0].runner?.assignmentId, r.history[0].runner?.account, r.pending], [
    records[1].assignment.kind === 'runner' && records[1].assignment.runner.assignmentId, 'claude-work', [],
  ]);
});

test('journey: Rails dies after the broker kept the answer to a lookup it saved; after a restart that lookup goes first, before a sibling whose wait ended, and each step starts once', async (t) => {
  let time = Date.now();
  const h = await app(t, { now: () => time });
  const opens = new Date(time + 600_000).toISOString();
  h.broker.usage.exhaust('chatgpt', exhaustedWindow({ kind: 'weekly', label: 'Week', resetsAt: opens }));
  const context = await h.createProject();
  const gateway = (id: string, kind: 'split' | 'join') => step(id, { name: id, kind, model: '', dispatch: '' });
  const workflow = await h.saveWorkflow({
    name: 'Pair', initialStepId: 'split',
    steps: [gateway('split', 'split'), step('a', { model: 'gpt-6.2-sol' }), step('b'), gateway('join', 'join'), step('done')],
    edges: [always('s-a', 'split', 'a'), always('s-b', 'split', 'b'), always('a-j', 'a', 'join'), always('b-j', 'b', 'join'), always('j-d', 'join', 'done')],
  });
  const run = await h.startRun(workflow, context);
  h.crash.after = (request) => request.key.startsWith(`${run.id}/1/`);
  const logged = console.error;
  console.error = () => {};
  try {
    await h.tick();
  } finally {
    console.error = logged;
  }
  assert.ok(h.crash.dead, 'B reached the broker, then Rails died');
  const saved = await h.getRun(run.id);
  assert.deepEqual([saved.status, saved.history.map((x) => x.stepId)], ['running', ['split']]);
  assert.deepEqual(saved.pending.map((p) => [p.stepId, p.selection?.kind]), [['a', 'waiting'], ['b', 'asking']]);
  const reserved = saved.pending[1].selection?.kind === 'asking' ? saved.pending[1].selection.request : undefined;
  assert.ok(reserved);
  const kept = (await h.reported(0)).find((x) => x.key === reserved.key);
  assert.ok(kept?.assignment.kind === 'runner', 'the broker kept its answer for B');

  h.restart();
  h.broker.usage.set('chatgpt');
  time = Date.parse(opens);
  const r = await h.settle(run.id, (x) => h.dispatched(1)(x) && h.dispatched(2)(x), 'both branches start after the restart');
  assert.deepEqual(r.history.map((x) => [x.stepId, x.index]), [['split', 0], ['b', 1], ['a', 2]]);
  assert.equal(r.history[1].runner?.assignmentId, kept.assignment.runner.assignmentId, 'B runs the runner the broker kept');
  const records = await h.reported(0);
  assert.deepEqual(records.map((x) => x.key).slice(0, 2), [`${run.id}/1`, reserved.key], 'one row per key: the saved lookup was answered from the store');
  assert.equal(records.length, 3);
  assert.match(records[2].key, new RegExp(`^${run.id}/2/[0-9a-f-]{36}$`), 'A asks again under a new key');
  assert.deepEqual([h.launch(run.id, 1).stepName, h.launch(run.id, 2).stepName], ['b', 'a']);
});

/** Whether step `index` of the run was launched, without failing when it was not. */
function wasLaunched(launch: (runId: string, index: number) => RunStepOptions, runId: string, index: number): boolean {
  try {
    launch(runId, index);
    return true;
  } catch {
    return false;
  }
}

test('journey: a step without an effort runs its model at the harness default effort', async (t) => {
  const { settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Defaults',
    initialStepId: 'work',
    steps: [step('work', { effort: '' }), step('check', { model: 'gpt-6-astra', effort: null })],
    edges: [always('e1', 'work', 'check')],
  });
  assert.ok(saved.steps.every((s) => !('effort' in s)), JSON.stringify(saved.steps));

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the claude step is dispatched');
  assert.match(launch(run.id, 0).command, /\nclaude -p --output-format stream-json --verbose --model 'opus' < "[^"]+" \| tee "[^"]+"\n/);
  assert.doesNotMatch(launch(run.id, 0).command, /--effort/);

  await agentFinishes(run.id, 0, 'Done.');
  await settle(run.id, dispatched(1), 'the codex step is dispatched');
  assert.match(launch(run.id, 1).command, /\ncodex .* -m 'gpt-6-astra' -o /);
  assert.doesNotMatch(launch(run.id, 1).command, /model_reasoning_effort/);
});

test('journey: a model, effort or need the broker does not offer is refused at save', async (t) => {
  const { call } = await app(t);
  assert.equal((await call('GET', '/agents')).status, 404, 'the old agent catalog is gone');

  const save = (extra: Record<string, unknown>) =>
    call<{ error: string; problems: string[] }>('POST', '/workflows', {
      name: 'Bad',
      initialStepId: 'a',
      steps: [step('a', extra)],
      edges: [],
    });

  for (const [label, extra, offending] of [
    ['an effort nobody knows', { effort: 'ultra' }, 'ultra'],
    ['a model the broker does not run', { model: 'gpt-5.5' }, 'gpt-5.5'],
    ['an effort codex does not accept for the model', { model: 'gpt-6-astra', effort: 'max' }, 'max'],
    ['the Artifact tool on a codex model', { model: 'gpt-6-astra', needs: ['interactive'] }, 'interactive'],
    ['shell syntax as a model', { model: '$(curl evil)' }, '$(curl evil)'],
    ['no model', { model: '' }, 'model'],
  ] as const) {
    const res = await save(extra);
    assert.equal(res.status, 400, `${label}: ${res.text}`);
    assert.ok(Array.isArray(res.body.problems), `${label}: ${res.text}`);
    assert.ok(res.body.problems.some((p) => p.includes(offending)), `${label}: ${res.body.problems}`);
  }

  assert.deepEqual((await call<Workflow[]>('GET', '/workflows')).body, []);
});

test('journey: a plan the planner writes to the artifacts dir is listed in the reviewer prompt', async (t) => {
  const { call, settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun, projectDir } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Plan then review',
    initialStepId: 'plan',
    steps: [step('plan', { dispatch: 'Write the plan to plan.md.' }), step('review', { model: 'gpt-6-astra', dispatch: 'Review the plan.' })],
    edges: [always('e1', 'plan', 'review')],
  });

  const started = await startRun(saved, context, 'Add dark mode');
  assert.equal(started.request, 'Add dark mode');
  assert.equal(started.current.vars.cwd, projectDir);
  assert.deepEqual(started.current.artifacts, []);

  const running = await settle(started.id, dispatched(0), 'the planner is dispatched');
  const plannerPrompt = await call<PromptText>('GET', `/runs/${started.id}/steps/0/prompt`);
  assert.equal(plannerPrompt.status, 200, plannerPrompt.text);
  assert.match(plannerPrompt.body.text, /Add dark mode/);
  assert.match(plannerPrompt.body.text, /Write the plan to plan\.md\./);

  // The planner writes its plan where the protocol says, and moves later steps into a worktree via `cwd`.
  const artifactsDir = running.history[0].protocol.artifactsDir;
  const plan = '# Plan\n\n1. Add a theme toggle.\n';
  await writeFile(path.join(artifactsDir, 'plan.md'), plan);
  const worktree = path.join(projectDir, 'worktree');
  await mkdir(worktree);
  await agentFinishes(started.id, 0, 'Plan ready.\nVARS: {"cwd": "worktree", "branch": "feat/dark-mode"}');

  const reviewing = await settle(started.id, dispatched(1), 'the reviewer is dispatched');
  const planner = reviewing.history[0];
  assert.equal(planner.messageArtifact, '0-plan.md');
  assert.deepEqual(planner.artifactsOut.filter((name) => name !== planner.messageArtifact), ['plan.md']);
  assert.deepEqual(
    [...reviewing.current.artifacts].sort((a, b) => a.name.localeCompare(b.name)).map((a) => [a.name, a.producedBy]),
    [
      ['0-plan.md', { stepIndex: 0, stepName: 'plan' }],
      ['plan.md', { stepIndex: 0, stepName: 'plan' }],
    ],
  );
  assert.equal(reviewing.current.vars.cwd, worktree);
  assert.equal(reviewing.current.vars.branch, 'feat/dark-mode');
  assert.equal(launch(started.id, 1).cwd, worktree);

  const reviewerPrompt = await call<PromptText>('GET', `/runs/${started.id}/steps/1/prompt`);
  assert.equal(reviewerPrompt.status, 200, reviewerPrompt.text);
  const text = reviewerPrompt.body.text;
  assert.match(text, /(?<![\w-])plan\.md/, 'the plan is listed by name');
  assert.match(text, /0-plan\.md/, 'the previous step message is named');
  assert.match(text, /Add dark mode/, 'the request reaches later steps');
  assert.match(text, /feat\/dark-mode/, 'vars reach later steps');
  assert.match(text, new RegExp(artifactsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the artifacts dir is named');

  const served = await call('GET', `/runs/${started.id}/artifacts/plan.md`);
  assert.equal(served.status, 200, served.text);
  assert.match(served.type, /^text\/plain/);
  assert.equal(served.text, plan);
  const message = await call('GET', `/runs/${started.id}/artifacts/0-plan.md`);
  assert.match(message.text, /Plan ready\./);
  assert.equal((await call('GET', `/runs/${started.id}/artifacts/secret.md`)).status, 404);
});

// ---------------------------------------------------------------------------
// Run variables
// ---------------------------------------------------------------------------

/** "easy task" and "hard task" as one workflow: the run picks how hard Planning thinks. */
function orbitTask() {
  return {
    name: 'Task - orbit',
    initialStepId: 'planning',
    variables: [
      { name: 'planning_effort', type: 'effort', default: 'medium', description: 'How hard Planning thinks' },
      { name: 'reviewer_model', type: 'model', default: 'gpt-6-astra' },
    ],
    steps: [
      step('planning', { name: 'Planning', bindings: { effort: 'planning_effort' } }),
      step('review', { name: 'Review', model: 'gpt-6-astra', bindings: { model: 'reviewer_model' } }),
      step('report', { name: 'Report', kind: 'script', script: 'echo "$WF_VAR_PLANNING_EFFORT"' }),
    ],
    edges: [always('e1', 'planning', 'review'), always('e2', 'review', 'report')],
  };
}

test('journey: one workflow, two runs at different planning efforts', async (t) => {
  const { call, settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun, projectDir } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow(orbitTask());
  assert.deepEqual(saved.variables.map((v) => [v.name, v.type, v.default]), [
    ['planning_effort', 'effort', 'medium'],
    ['reviewer_model', 'model', 'gpt-6-astra'],
  ]);
  assert.deepEqual(saved.steps[0].bindings, { effort: 'planning_effort' });

  // An easy task: the defaults.
  const easy = await startRun(saved, context, 'Rename a label');
  assert.deepEqual(easy.variables, { planning_effort: 'medium', reviewer_model: 'gpt-6-astra' });
  assert.deepEqual(easy.current.vars, { cwd: projectDir, planning_effort: 'medium', reviewer_model: 'gpt-6-astra' });
  await settle(easy.id, dispatched(0), 'easy planning is dispatched');
  assert.match(launch(easy.id, 0).command, / --effort medium < /);

  // A hard task: the same workflow, Planning at xhigh, the reviewer on a chosen model.
  const hard = await startRun(saved, context, 'Rework notifications', { planning_effort: 'xhigh', reviewer_model: 'gpt-6-luna' });
  assert.deepEqual(hard.variables, { planning_effort: 'xhigh', reviewer_model: 'gpt-6-luna' });
  await settle(hard.id, dispatched(0), 'hard planning is dispatched');
  assert.match(launch(hard.id, 0).command, / --effort xhigh < /);
  const prompt = (await call<PromptText>('GET', `/runs/${hard.id}/steps/0/prompt`)).body.text;
  assert.match(prompt, /# Variables\n\n.*\n\nplanning_effort: xhigh\nreviewer_model: gpt-6-luna/);

  await agentFinishes(hard.id, 0, 'Planned.');
  await settle(hard.id, dispatched(1), 'the review is dispatched');
  assert.match(launch(hard.id, 1).command, /\ncodex .* -m 'gpt-6-luna' /);
  await agentFinishes(hard.id, 1, 'Reviewed.');
  const reporting = await settle(hard.id, dispatched(2), 'the report script is dispatched');
  assert.equal(launch(hard.id, 2).env?.WF_VAR_PLANNING_EFFORT, 'xhigh');
  assert.deepEqual(
    reporting.history.map((r) => [r.stepName, r.runner?.effort, r.runner?.model]),
    [
      ['Planning', 'xhigh', 'opus'],
      ['Review', undefined, 'gpt-6-luna'],
      ['Report', undefined, undefined],
    ],
  );

  // The easy run's review runs on the variable's default model.
  await agentFinishes(easy.id, 0, 'Planned.');
  await settle(easy.id, dispatched(1), 'the easy review is dispatched');
  assert.match(launch(easy.id, 1).command, /\ncodex .* -m 'gpt-6-astra' /);
});

test('journey: values a run cannot use are refused at start, and bindings to nothing at save', async (t) => {
  const { call, createProject, saveWorkflow } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow({
    ...orbitTask(),
    steps: [step('planning', { name: 'Planning', model: 'gpt-6-astra', bindings: { effort: 'planning_effort' } })],
    edges: [],
  });
  const start = (variables: Record<string, unknown>) =>
    call<{ error: string; problems: string[] }>('POST', '/runs', { workflowId: saved.id, contextId: context.id, variables });

  for (const [label, variables, pattern] of [
    ['an effort nobody knows', { planning_effort: 'turbo' }, /"planning_effort".*"turbo"/],
    ['an effort the model does not accept', { planning_effort: 'max' }, /"Planning" uses effort "max".*bound to variable "planning_effort"/],
    ['a variable the workflow does not declare', { fable_effort: 'high' }, /"fable_effort"/],
    ['a model the broker does not offer', { reviewer_model: 'gpt-9' }, /"reviewer_model".*"gpt-9"/],
  ] as const) {
    const res = await start(variables);
    assert.equal(res.status, 400, `${label}: ${res.text}`);
    assert.ok(res.body.problems.some((p) => pattern.test(p)), `${label}: ${res.body.problems}`);
  }
  assert.deepEqual((await call('GET', '/runs')).body, []);

  const unbound = await call<{ problems: string[] }>('POST', '/workflows', {
    ...orbitTask(),
    steps: [step('planning', { bindings: { effort: 'fable_effort' } })],
    edges: [],
  });
  assert.equal(unbound.status, 400, unbound.text);
  assert.deepEqual(unbound.body.problems, ['"planning" binds effort to variable "fable_effort", which the workflow does not declare.']);
});

test('journey: a reviewer raises the implementer effort for the retry, and a bad value stops the run', async (t) => {
  const { settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const outcome = (id: string, from: string, to: string, label: string) => ({ id, from, to, rule: { kind: 'outcome', label } });
  const saved = await saveWorkflow({
    name: 'Implement until approved',
    initialStepId: 'implement',
    variables: [{ name: 'impl_effort', type: 'effort', default: 'medium' }],
    steps: [
      step('implement', { name: 'Implement', bindings: { effort: 'impl_effort' } }),
      step('review', { name: 'Review', model: 'gpt-6-astra' }),
      step('ship', { name: 'Ship' }),
    ],
    edges: [
      always('e1', 'implement', 'review'),
      outcome('e2', 'review', 'implement', 'changes'),
      outcome('e3', 'review', 'ship', 'approved'),
    ],
  });

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the first implementation is dispatched');
  assert.match(launch(run.id, 0).command, / --effort medium < /);
  await agentFinishes(run.id, 0, 'Done.');
  await settle(run.id, dispatched(1), 'the review is dispatched');
  await agentFinishes(run.id, 1, 'Needs more care.\nOUTCOME: changes\nVARS: {"impl_effort": "xhigh"}');

  const retrying = await settle(run.id, dispatched(2), 'the retry is dispatched');
  assert.match(launch(run.id, 2).command, / --effort xhigh < /);
  assert.equal(retrying.history[2].runner?.effort, 'xhigh');
  assert.equal(retrying.variables.impl_effort, 'medium', 'the run keeps the values it started with');

  await agentFinishes(run.id, 2, 'Done again.');
  await settle(run.id, dispatched(3), 'the second review is dispatched');
  await agentFinishes(run.id, 3, 'OUTCOME: changes\nVARS: {"impl_effort": "nope"}');
  const stopped = await settle(run.id, ended, 'the run stops');
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error ?? '', /^step "Implement" cannot be dispatched with the current variables: .*effort "nope"/);
  assert.equal(stopped.history.length, 4);
});

test('journey: a multi-line script variable reaches the script line for line, as default and as override', async (t) => {
  const { settle, dispatched, launch, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const checks = '#!/bin/bash\nnpm test';
  const saved = await saveWorkflow({
    name: 'Check',
    initialStepId: 'check',
    variables: [{ name: 'checks', type: 'string', default: checks }],
    steps: [step('check', { name: 'Check', kind: 'script', script: 'echo literal', bindings: { script: 'checks' } })],
    edges: [],
  });
  assert.equal(saved.variables[0].default, checks);

  const script = async (variables?: Record<string, string>) => {
    const run = await startRun(saved, context, '', variables);
    await settle(run.id, dispatched(0), 'the script is dispatched');
    return readFile(path.join(launch(run.id, 0).stepDir, 'script.sh'), 'utf8');
  };
  assert.equal(await script(), '#!/bin/bash\nnpm test\n');
  assert.equal(await script({ checks: 'set -e\nnpm run lint\nnpm test' }), 'set -e\nnpm run lint\nnpm test\n');
});

// ---------------------------------------------------------------------------
// Runs that ask
// ---------------------------------------------------------------------------

function outcome(id: string, from: string, to: string, label: string) {
  return { id, from, to, rule: { kind: 'outcome', label } };
}

/** An implementer that may ask, then a shipper once it reports done. */
function implementThenShip(implement: Record<string, unknown> = {}) {
  return {
    name: 'Implement then ship',
    initialStepId: 'implement',
    steps: [step('implement', { name: 'Implement', ...implement }), step('ship', { name: 'Ship', model: 'gpt-6-astra' })],
    edges: [outcome('e1', 'implement', 'ship', 'done')],
  };
}

const ASK_DEVICE = 'Built the login screen. Check it on the device.\nASK: {"title": "Does login work on the device?", "options": ["works", "broken"]}';

test('journey: a claude batch implementer asks, the inbox answers broken, and the continuation resumes its session', async (t) => {
  const { call, getRun, settle, dispatched, waiting, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow(implementThenShip());
  const run = await startRun(saved, context, 'Add a login screen');

  await settle(run.id, dispatched(0), 'the implementer is dispatched');
  assert.match(launch(run.id, 0).command, /^claude -p .*\| tee "[^"]+"$/m, 'batch is the default claude driver');
  assert.equal(launch(run.id, 0).env?.CLAUDE_CONFIG_DIR, undefined);
  await agentFinishes(run.id, 0, ASK_DEVICE, 'claude-session-1');
  const asked = await settle(run.id, waiting, 'the run waits for the answer');
  assert.deepEqual(asked.pending, []);
  assert.equal(asked.history[0].status, 'succeeded');
  assert.equal(asked.history[0].runner?.driver, 'batch');
  assert.equal(asked.history[0].session, 'claude-session-1');
  const [request] = asked.requests;
  assert.equal(asked.history[0].asked, request.id);
  assert.deepEqual(
    [request.status, request.title, request.options, request.to, request.stepName],
    ['open', 'Does login work on the device?', ['works', 'broken'], 'user', 'Implement'],
  );

  // The inbox and the runs list both show it.
  const inbox = await call<RequestSummary[]>('GET', '/requests?status=open');
  assert.equal(inbox.status, 200, inbox.text);
  assert.deepEqual(inbox.body, [
    { request, workflowName: 'Implement then ship', contextName: 'Project', runStatus: 'waiting', messageArtifact: '0-implement.md' },
  ]);
  assert.deepEqual((await call<RequestSummary[]>('GET', '/requests')).body, inbox.body, 'open is the default');
  const message = await call('GET', `/runs/${run.id}/artifacts/0-implement.md`);
  assert.match(message.text, /Check it on the device\./, 'the inbox can show what to check');
  const summaries = (await call<RunSummary[]>('GET', '/runs')).body;
  assert.deepEqual(summaries[0].openRequest, { id: request.id, title: 'Does login work on the device?' });

  // Answers the request cannot take are refused over HTTP; the run keeps waiting.
  const notAnOption = await call('POST', `/requests/${request.id}/answer`, { option: 'maybe', text: '' });
  assert.equal(notAnOption.status, 400, notAnOption.text);
  assert.match(notAnOption.body.error, /works, broken/);
  assert.equal((await call('POST', `/requests/${request.id}/answer`, { option: 'broken' })).status, 400, 'text is required');
  assert.equal((await call('POST', `/runs/${run.id}/pause`)).status, 409, 'pause waits for the answer');
  assert.equal((await getRun(run.id)).status, 'waiting');

  const answered = await call<Run>('POST', `/requests/${request.id}/answer`, { option: ' BROKEN ', text: 'The button does nothing.' });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.body.status, 'running');
  assert.deepEqual(answered.body.requests[0].answer && [answered.body.requests[0].answer.option, answered.body.requests[0].answer.text], ['broken', 'The button does nothing.']);
  assert.equal((await call('POST', `/requests/${request.id}/answer`, { option: 'works', text: '' })).status, 409, 'answered once');
  assert.deepEqual((await call('GET', '/requests')).body, []);
  assert.equal((await call<RequestSummary[]>('GET', '/requests?status=answered')).body.length, 1);

  // The continuation resumes the asking session with only the answer and the protocol.
  const continuing = await settle(run.id, dispatched(1), 'the continuation is dispatched');
  const continuation = launch(run.id, 1);
  assert.match(continuation.command, /\nclaude -p --output-format stream-json --verbose --model 'opus' --resume "claude-session-1" < "[^"]+" \| tee "[^"]+"\n/);
  assert.equal(continuation.env?.WF_ANSWER, 'The button does nothing.');
  assert.equal(continuation.env?.WF_ANSWER_OPTION, 'broken');
  assert.equal(continuation.env?.WF_REQUEST_TITLE, 'Does login work on the device?');
  const rec = continuing.history[1];
  assert.deepEqual(
    [rec.stepName, rec.runner?.harness, rec.runner?.account, rec.runner?.driver, rec.continues],
    ['Implement', 'claude', 'claude-work', 'batch', { request: request.id, resumed: true }],
  );
  assert.notEqual(rec.runner?.assignmentId, asked.history[0].runner?.assignmentId, 'a fresh runner on the same login');
  const prompt = (await call<PromptText>('GET', `/runs/${run.id}/steps/1/prompt`)).body.text;
  assert.match(prompt, /^# Answer\n/);
  assert.match(prompt, /Chosen option: broken\nAnswer:\nThe button does nothing\./);
  assert.doesNotMatch(prompt, /# Task|# Request/, 'the resumed session already has them');

  // It reports as usual and the run moves on.
  await agentFinishes(run.id, 1, 'Fixed the button.\nOUTCOME: done', 'claude-session-1');
  const shipping = await settle(run.id, dispatched(2), 'the shipper is dispatched');
  assert.deepEqual(
    shipping.history.map((r) => [r.stepName, r.status, r.asked !== undefined, r.continues?.resumed]),
    [
      ['Implement', 'succeeded', true, undefined],
      ['Implement', 'succeeded', false, true],
      ['Ship', 'running', false, undefined],
    ],
  );
  assert.match(launch(run.id, 2).command, /\ncodex /);
});

test('journey: a resumed claude session records what each attempt added, a failed attempt is kept but not counted, and the runs list sums the rest', async (t) => {
  const { call, settle, dispatched, waiting, ended, agentFinishes, createProject, saveWorkflow, startRun, reported } = await app(t);
  const context = await createProject();
  const run = await startRun(await saveWorkflow(implementThenShip()), context, 'Add a login screen');

  // The totals of a real resumed `claude -p` session: the continuation's modelUsage holds both attempts.
  const opus = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number, cacheCreationInputTokens: number) => ({
    modelUsage: { 'claude-opus-5-5': { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } },
  });
  await settle(run.id, dispatched(0), 'the implementer is dispatched');
  await agentFinishes(run.id, 0, ASK_DEVICE, 'claude-session-1', { result: opus(42, 11524, 2445427, 127571) });
  const asked = await settle(run.id, waiting, 'the run waits for the answer');
  assert.equal((await call('POST', `/requests/${asked.requests[0].id}/answer`, { option: 'works', text: 'It works.' })).status, 200);
  await settle(run.id, dispatched(1), 'the continuation resumes the session');
  await agentFinishes(run.id, 1, 'Polished.\nOUTCOME: done', 'claude-session-1', { result: opus(60, 15100, 3528900, 163460) });
  await settle(run.id, dispatched(2), 'the shipper is dispatched');
  await agentFinishes(run.id, 2, 'Could not push.', 'ship-thread', { exitCode: 1 });
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'failed');

  const asking = { input: 42 + 2445427 + 127571, output: 11524, cached: 2445427, cacheWrite: 127571 };
  const continued = { input: 18 + 1083473 + 35889, output: 3576, cached: 1083473, cacheWrite: 35889 };
  const shipped = { input: 500, output: 70, cached: 200 };
  assert.deepEqual(finished.history.map((r) => [r.status, r.session, r.tokens]), [
    ['succeeded', 'claude-session-1', asking],
    ['succeeded', 'claude-session-1', continued],
    ['failed', 'ship-thread', shipped],
  ]);
  const sessionTotal = { input: 60 + 3528900 + 163460, output: 15100, cached: 3528900, cacheWrite: 163460 };
  assert.deepEqual(finished.history.map((r) => r.sessionTokens), [asking, sessionTotal, shipped]);

  // The runs list counts the succeeded attempts: the whole claude session, not the failed shipper.
  const summaries = (await call<RunSummary[]>('GET', '/runs')).body;
  assert.deepEqual(summaries.find((s) => s.id === run.id)?.counted, [{ model: 'opus', attempts: 2, tokens: sessionTotal }]);

  // The broker hears what each attempt added and how it ended.
  const records = await reported(3);
  assert.deepEqual(records.map((r) => [r.report?.status, r.report?.tokens]), [
    ['succeeded', asking],
    ['succeeded', continued],
    ['failed', shipped],
  ]);
});

test('journey: a codex step asks, and without a resume template the continuation starts fresh with the answer', async (t) => {
  // A broker.json whose codex cannot continue a session: no resume template, so no `resume` capability.
  const noCodexResume = (config: BrokerConfig) => {
    const codex = config.harnesses.codex;
    codex.drivers = { batch: { command: codex.drivers.batch!.command } };
    codex.capabilities = codex.capabilities.filter((c) => c !== 'resume');
  };
  const { call, settle, dispatched, waiting, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t, { brokerConfig: noCodexResume });
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Release',
    initialStepId: 'release',
    steps: [step('release', { name: 'Release', model: 'gpt-6-astra', dispatch: 'Cut the release.' })],
    edges: [],
  });
  const run = await startRun(saved, context, 'Ship 1.2');

  await settle(run.id, dispatched(0), 'the release step is dispatched');
  await agentFinishes(run.id, 0, 'Tests pass; two branches could be released.\nASK: Which branch should I release?', 'codex-thread-1');
  const asked = await settle(run.id, waiting, 'the run waits');
  assert.equal(asked.history[0].session, 'codex-thread-1');
  const [request] = asked.requests;
  assert.deepEqual(request.options, [], 'a plain ASK line wants free text');

  const withOption = await call('POST', `/requests/${request.id}/answer`, { option: 'main', text: 'main' });
  assert.equal(withOption.status, 400, withOption.text);
  assert.equal((await call('POST', `/requests/${request.id}/answer`, { text: '   ' })).status, 400, 'blank text');
  assert.equal((await call('POST', `/requests/${request.id}/answer`, { text: 'release/1.2' })).status, 200);

  const continuing = await settle(run.id, dispatched(1), 'the continuation is dispatched');
  const command = launch(run.id, 1).command;
  assert.match(command, /\ncodex --no-daemon exec --skip-git-repo-check --json /);
  assert.doesNotMatch(command, /resume|codex-thread-1/);
  assert.deepEqual(continuing.history[1].continues, { request: request.id, resumed: false });
  assert.deepEqual([continuing.history[1].runner?.harness, continuing.history[1].runner?.account], ['codex', 'chatgpt']);

  const prompt = (await call<PromptText>('GET', `/runs/${run.id}/steps/1/prompt`)).body.text;
  assert.match(prompt, /# Task\n\nCut the release\./, 'a fresh session gets the whole prompt');
  assert.match(prompt, /Ship 1\.2/);
  assert.match(prompt, /# Previous step\n\nStep: Release\n[^]*0-release\.md/, 'the asking step is the previous step');
  assert.match(prompt, /# Answer\n[^]*Question: Which branch should I release\?\nAnswer:\nrelease\/1\.2/);
  assert.ok(prompt.indexOf('# Previous step') < prompt.indexOf('# Answer'), 'the answer comes after the previous step');

  await agentFinishes(run.id, 1, 'Released release/1.2.');
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'done', finished.error);
});

test('journey: a step that asks and moves the cwd in the same message gets a fresh continuation in the new cwd', async (t) => {
  const { call, settle, dispatched, waiting, launch, agentFinishes, createProject, saveWorkflow, startRun, projectDir } = await app(t);
  const context = await createProject();
  const worktree = path.join(projectDir, 'worktree');
  await mkdir(worktree);
  const saved = await saveWorkflow(implementThenShip());
  const run = await startRun(saved, context);

  await settle(run.id, dispatched(0), 'the implementer is dispatched');
  await agentFinishes(run.id, 0, `Made a worktree.\nVARS: {"cwd": "worktree"}\n${ASK_DEVICE.split('\n')[1]}`);
  const asked = await settle(run.id, waiting, 'the run waits');
  assert.equal(asked.current.vars.cwd, worktree, 'the asking report still applies its vars');
  await call('POST', `/requests/${asked.requests[0].id}/answer`, { option: 'works', text: '' });

  const continuing = await settle(run.id, dispatched(1), 'the continuation is dispatched');
  assert.equal(launch(run.id, 1).cwd, worktree);
  assert.doesNotMatch(launch(run.id, 1).command, /--resume/);
  assert.deepEqual(continuing.history[1].continues, { request: asked.requests[0].id, resumed: false });
  assert.match((await call<PromptText>('GET', `/runs/${run.id}/steps/1/prompt`)).body.text, /# Task/);
});

test('journey: an interactive claude step runs claude-step and resumes with the session its Stop hook saved', async (t) => {
  const { call, settle, dispatched, waiting, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow(implementThenShip({ needs: ['interactive'], model: 'opus' }));
  assert.deepEqual(saved.steps[0].needs, ['interactive']);
  const run = await startRun(saved, context);

  await settle(run.id, dispatched(0), 'the implementer is dispatched');
  assert.match(launch(run.id, 0).command, /\nclaude-step "[^"]+" "[^"]+" "[^"]+" --model 'opus'\n\)$/);
  await agentFinishes(run.id, 0, ASK_DEVICE, 'interactive-session');
  const asked = await settle(run.id, waiting, 'the run waits');
  assert.equal(asked.history[0].runner?.driver, 'interactive');
  await call('POST', `/requests/${asked.requests[0].id}/answer`, { option: 'works', text: 'Looks good.' });

  const continuing = await settle(run.id, dispatched(1), 'the continuation is dispatched');
  assert.match(launch(run.id, 1).command, /\nclaude-step "[^"]+" "[^"]+" "[^"]+" --model 'opus' --resume "interactive-session"\n\)$/);
  assert.deepEqual([continuing.history[1].runner?.driver, continuing.history[1].runner?.model], ['interactive', 'opus']);
});

test('journey: an interactive claude step saved without Ask for feedback is never told about ASK, and its ASK line does not park the run', async (t) => {
  const { call, getRun, settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow(implementThenShip({ needs: ['interactive'], ask: false }));
  assert.equal(saved.steps[0].ask, false);
  assert.ok(!('ask' in saved.steps[1]));
  const run = await startRun(saved, context);

  await settle(run.id, dispatched(0), 'the implementer is dispatched');
  const prompt = (await call<PromptText>('GET', `/runs/${run.id}/steps/0/prompt`)).body.text;
  assert.match(prompt, /# How to finish/);
  assert.doesNotMatch(prompt, /ASK/);
  assert.equal(launch(run.id, 0).env?.WF_ASK, '0');

  await agentFinishes(run.id, 0, 'Built the login screen.\nASK: Should I go on?', 'interactive-session');
  const shipping = await settle(run.id, dispatched(1), 'the shipper is dispatched without waiting');
  assert.equal(shipping.status, 'running');
  assert.deepEqual(shipping.requests, []);
  assert.equal(shipping.history[0].asked, undefined);
  assert.equal(shipping.history[0].protocol.ask, false);
  assert.equal(shipping.history[1].stepName, 'Ship');
  assert.equal(launch(run.id, 1).env?.WF_ASK, undefined);
  assert.deepEqual((await call<RequestSummary[]>('GET', '/requests?status=all')).body, []);
  assert.equal((await getRun(run.id)).status, 'running');
});

test('journey: cancelling a waiting run cancels its request, and declining one fails the run', async (t) => {
  const { call, getRun, settle, dispatched, waiting, agentFinishes, createProject, saveWorkflow, startRun, reported } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow(implementThenShip());

  // Cancelling a running step tells the broker the attempt was cancelled.
  const running = await startRun(saved, context, 'Zeroth');
  await settle(running.id, dispatched(0), 'the zeroth run is dispatched');
  assert.equal((await call<Run>('POST', `/runs/${running.id}/cancel`)).body.status, 'cancelled');
  const [cancelReport] = await reported(1);
  assert.deepEqual([cancelReport.key, cancelReport.report?.status], [`${running.id}/0`, 'cancelled']);

  const cancelled = await startRun(saved, context, 'First');
  await settle(cancelled.id, dispatched(0), 'the first run is dispatched');
  await agentFinishes(cancelled.id, 0, ASK_DEVICE);
  const firstAsk = (await settle(cancelled.id, waiting, 'the first run waits')).requests[0];
  assert.equal((await call<Run>('POST', `/runs/${cancelled.id}/cancel`)).body.status, 'cancelled');

  const all = (await call<RequestSummary[]>('GET', '/requests?status=all')).body;
  assert.deepEqual(all.map((s) => [s.request.id, s.request.status, s.runStatus]), [[firstAsk.id, 'cancelled', 'cancelled']]);
  assert.deepEqual((await call('GET', '/requests')).body, []);
  const late = await call('POST', `/requests/${firstAsk.id}/answer`, { option: 'works', text: '' });
  assert.equal(late.status, 409, late.text);
  assert.equal((await call('GET', '/requests?status=closed')).status, 400);

  const declined = await startRun(saved, context, 'Second');
  await settle(declined.id, dispatched(0), 'the second run is dispatched');
  await agentFinishes(declined.id, 0, ASK_DEVICE);
  const secondAsk = (await settle(declined.id, waiting, 'the second run waits')).requests[0];
  const failed = await call<Run>('POST', `/requests/${secondAsk.id}/decline`);
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.body.status, 'failed');
  assert.equal(failed.body.error, 'request declined: Does login work on the device?');
  assert.equal(failed.body.requests[0].status, 'cancelled');
  assert.equal((await call('POST', `/requests/${secondAsk.id}/decline`)).status, 409, 'declined once');
  assert.equal((await call('POST', '/requests/no-such-request/answer', { text: 'x' })).status, 404);
  assert.equal((await getRun(declined.id)).history.length, 1, 'nothing more is dispatched');

  const newestFirst = (await call<RequestSummary[]>('GET', '/requests?status=all')).body;
  assert.deepEqual(newestFirst.map((s) => s.request.id), [secondAsk.id, firstAsk.id]);
});

test('journey: team-solve: Plan -> split -> Ideate A and Ideate B in parallel -> join -> Solve -> Test', async (t) => {
  const { call, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const gateway = (id: string, name: string, kind: 'split' | 'join') => step(id, { name, kind, model: '', dispatch: '' });
  const saved = await saveWorkflow({
    name: 'Team solve',
    initialStepId: 'plan',
    variables: [],
    steps: [
      step('plan', { name: 'Plan', kind: 'script', model: '', dispatch: '', script: 'echo plan' }),
      gateway('split', 'Split', 'split'),
      step('a', { name: 'Ideate A', model: 'opus' }),
      step('b', { name: 'Ideate B', model: 'gpt-6-astra' }),
      gateway('join', 'Join', 'join'),
      step('solve', { name: 'Solve' }),
      step('test', { name: 'Test', kind: 'script', model: '', dispatch: '', script: 'echo test' }),
    ],
    edges: [
      always('e1', 'plan', 'split'),
      always('e2', 'split', 'a'),
      always('e3', 'split', 'b'),
      always('e4', 'a', 'join'),
      always('e5', 'b', 'join'),
      always('e6', 'join', 'solve'),
      always('e7', 'solve', 'test'),
    ],
  });
  /** A script finishes by leaving its log and its exit file, as run.sh does. */
  const scriptFinishes = async (runId: string, index: number, log: string) => {
    const { stepDir } = launch(runId, index);
    await writeFile(path.join(stepDir, 'log.txt'), log);
    await writeFile(path.join(stepDir, 'exit'), '0\n');
  };
  const prompt = async (runId: string, index: number) => (await call<PromptText>('GET', `/runs/${runId}/steps/${index}/prompt`)).body.text;

  const run = await startRun(saved, context, 'Solve the puzzle');
  await settle(run.id, dispatched(0), 'Plan is dispatched');
  await scriptFinishes(run.id, 0, 'Plan: try two angles.');
  const branched = await settle(run.id, (r) => dispatched(2)(r) && dispatched(3)(r), 'both ideators run');
  assert.deepEqual(branched.history.map((r) => [r.stepName, r.kind, r.status]), [
    ['Plan', 'script', 'succeeded'],
    ['Split', 'split', 'succeeded'],
    ['Ideate A', 'agent', 'running'],
    ['Ideate B', 'agent', 'running'],
  ]);
  assert.deepEqual([branched.history[2].runner?.model, branched.history[3].runner?.model], ['opus', 'gpt-6-astra']);
  const summary = (await call<RunSummary[]>('GET', '/runs')).body.find((r) => r.id === run.id);
  assert.deepEqual(summary?.currentStepNames, ['Ideate A', 'Ideate B']);
  for (const index of [2, 3]) assert.match(await prompt(run.id, index), /# Previous step[\s\S]*Plan/);

  await agentFinishes(run.id, 3, 'Idea B: work backwards.');
  await agentFinishes(run.id, 2, 'Idea A: brute force.');
  const solving = await settle(run.id, dispatched(5), 'Solve runs after the join');
  const join = solving.history[4];
  assert.deepEqual([join.stepName, join.kind, join.joined, join.messageArtifact], ['Join', 'join', [2, 3], '4-join.md']);
  const message = await call('GET', `/runs/${run.id}/artifacts/4-join.md`);
  assert.equal(message.text, '## Ideate A (#2, outcome none)\n\nIdea A: brute force.\n\n## Ideate B (#3, outcome none)\n\nIdea B: work backwards.\n');
  const solvePrompt = await prompt(run.id, 5);
  assert.match(solvePrompt, /# Previous step[\s\S]*Join/);
  for (const name of ['2-ideate-a.md', '3-ideate-b.md', '4-join.md']) assert.ok(solvePrompt.includes(name), name);

  await agentFinishes(run.id, 5, 'Solved.');
  await settle(run.id, dispatched(6), 'Test runs');
  await scriptFinishes(run.id, 6, 'All green.');
  const done = await settle(run.id, ended, 'the run ends');
  assert.equal(done.status, 'done', done.error);
});

test('journey (unit 3): Claude runs out on a long Settle design, which asks over HTTP; Wait resumes its session on the same login at the reset; a short Review switches by itself', async (t) => {
  const start = Date.parse('2026-12-14T16:26:08.477Z');
  const reset = '2026-12-14T20:30:00.000Z';
  let time = start;
  const h = await app(t, { now: () => time });
  const context = await h.createProject();
  const settleWf = await h.saveWorkflow({
    name: 'Feature', initialStepId: 'settle', steps: [step('settle', { name: 'Settle design', model: 'fable', effort: 'xhigh' })], edges: [],
  });
  const run = await h.startRun(settleWf, context);
  await h.settle(run.id, h.dispatched(0), 'Settle design starts');
  time += 33 * 60_000 + 2_137;
  h.broker.usage.exhaust('claude-work', exhaustedWindow({ resetsAt: reset }));
  const first = h.launch(run.id, 0);
  await writeFile(/ \| tee "([^"]+)"/.exec(first.command)![1], claudeLog('settle-design-0001', { limit: { resetsAt: 1797280200 } }));
  await writeFile(path.join(first.stepDir, 'exit'), '1\n');
  let r = await h.settle(run.id, h.waiting, 'the run waits for the owner');
  assert.deepEqual([r.history[0].failure, r.history[0].runner?.model, r.history[0].runner?.account, r.history[0].report], [
    { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: reset }, 'fable', 'claude-work', { vars: {} },
  ]);
  const open = (await h.call<RequestSummary[]>('GET', '/requests?status=open')).body;
  assert.equal(open.length, 1);
  const question = open[0].request;
  assert.deepEqual([question.purpose, question.options, question.title], ['quota', ['Wait', 'Switch now', 'Stop'],
    'Settle design used 33 minutes on fable with claude-work. Wait until 20:30 UTC on 14 Dec to try this session again, switch now to a fresh session with the files, or stop the whole run?']);
  assert.deepEqual((await h.reported(1)).map((x) => [x.report?.status, x.report?.failure?.kind]), [['failed', 'usage_limit']]);

  assert.equal((await h.call('POST', `/requests/${question.id}/answer`, { text: 'wait please' })).status, 400);
  assert.equal((await h.call('POST', `/requests/${question.id}/decline`)).status, 409);
  const answered = await h.call<Run>('POST', `/requests/${question.id}/answer`, { option: 'Wait', text: '' });
  assert.equal(answered.status, 200, answered.text);
  await h.tick();
  r = await h.getRun(run.id);
  assert.deepEqual([r.history.length, r.pending[0]?.selection?.kind === 'waiting' && r.pending[0].selection.notBefore], [1, reset], 'nothing runs before the reset');
  time = Date.parse(reset);
  h.broker.usage.set('claude-work');
  r = await h.settle(run.id, h.dispatched(1), 'the wait attempt starts at the reset');
  assert.deepEqual([r.history[1].retry, r.history[1].runner?.account, r.history[1].runner?.model], [{ kind: 'wait', of: 0, resumed: true }, 'claude-work', 'fable']);
  assert.match(h.launch(run.id, 1).command, /--resume "settle-design-0001"/);
  await h.agentFinishes(run.id, 1, 'Settled.', 'settle-design-0001');
  assert.equal((await h.settle(run.id, h.ended, 'the run ends')).status, 'done');

  const reviewWf = await h.saveWorkflow({ name: 'Review', initialStepId: 'review', steps: [step('review', { name: 'Review', effort: 'xhigh' })], edges: [] });
  const review = await h.startRun(reviewWf, context);
  await h.settle(review.id, h.dispatched(0), 'Review starts');
  time += 3 * 60_000 + 46_281;
  h.broker.usage.exhaust('claude-work', exhaustedWindow({ resetsAt: new Date(time + 3_600_000).toISOString() }));
  const launched = h.launch(review.id, 0);
  await writeFile(/ \| tee "([^"]+)"/.exec(launched.command)![1], claudeLog('review-0002', { limit: { resetsAt: Math.floor(time / 1000) + 3_600 } }));
  await writeFile(path.join(launched.stepDir, 'exit'), '1\n');
  r = await h.settle(review.id, h.dispatched(1), 'the fresh attempt starts');
  assert.deepEqual([r.requests.length, r.history[1].retry, r.history[1].runner?.model, r.history[1].runner?.account], [
    0, { kind: 'fresh', of: 0, resumed: false }, 'opus', 'claude-personal',
  ]);
  assert.doesNotMatch(h.launch(review.id, 1).command, /--resume/);
});

async function incident(
  h: Awaited<ReturnType<typeof app>>,
  context: Context,
  opts: { id: string; name: string; steps: [string, 'agent' | 'script', string][]; records: string[]; model: string; startedAt: string; finishedAt: string; asked?: boolean },
): Promise<{ run: Run; file: string; bytes: string }> {
  const steps = opts.steps.map(([id, kind, name]) => ({ ...step(id, { name, kind, model: kind === 'agent' ? opts.model : '', ...(kind === 'agent' ? { effort: 'xhigh' } : { script: 'true', dispatch: '' }) }) }));
  const edges = steps.slice(1).map((s, i) => ({ id: `e${i}`, from: steps[i].id, to: s.id, rule: { kind: 'always' as const } }));
  const runDir = path.join(h.dataDir, 'runs', opts.id);
  const artifactsDir = path.join(runDir, 'artifacts');
  const at = '2026-12-14T15:00:00.000Z';
  const tail = opts.records.length - 1;
  const history: StepRecord[] = opts.records.map((stepId, index) => {
    const s = steps.find((x) => x.id === stepId)!;
    const last = index === tail;
    return {
      index, stepId, stepName: s.name, kind: s.kind,
      ...(s.kind === 'agent' ? { runner: {
        assignmentId: `old-${index}`, harness: 'claude', kind: 'claude' as const, account: 'claude-work', model: opts.model, harnessModel: opts.model,
        effort: 'xhigh' as const, driver: 'batch' as const, reason: `preferred: claude on work account claude-work, the first with room for ${opts.model}`,
      } } : {}),
      ...(last ? { session: `${opts.id}-session` } : {}),
      ...(index > 0 ? { from: index - 1 } : {}),
      ...(opts.asked && index === 0 ? { asked: `${opts.id}-q0` } : {}),
      ...(opts.asked && index === 1 ? { continues: { request: `${opts.id}-q0`, resumed: true } } : {}),
      context: { vars: { cwd: h.projectDir }, artifacts: [] },
      protocol: { outcomes: [], outcomeRequired: false, artifactsDir },
      startedAt: last ? opts.startedAt : at, finishedAt: last ? opts.finishedAt : at,
      exitCode: last ? 1 : 0, status: last ? 'failed' : 'succeeded', report: { vars: {} }, artifactsOut: [],
    };
  });
  const run: Run = {
    id: opts.id, workflowId: `wf-${opts.id}`,
    workflow: { id: `wf-${opts.id}`, name: opts.name, version: 3, initialStepId: steps[0].id, variables: [], steps, edges, createdAt: at, updatedAt: at },
    contextId: context.id, context, request: 'Recover the incident.', variables: {}, current: { vars: { cwd: h.projectDir }, artifacts: [] },
    status: 'failed', pending: [], joins: {}, pauseRequested: false, history,
    requests: opts.asked ? [{
      id: `${opts.id}-q0`, runId: opts.id, stepIndex: 0, stepName: steps[0].name, title: 'Which scope?', options: [], to: 'user', status: 'answered',
      createdAt: at, answer: { text: 'the small one', by: 'user', at },
    }] : [],
    error: 'step exited 1', createdAt: at, updatedAt: opts.finishedAt,
  };
  await mkdir(path.join(runDir, 'steps', String(tail)), { recursive: true });
  await writeFile(path.join(runDir, 'steps', String(tail), 'log.txt'), claudeLog(`${opts.id}-session`, { limit: { resetsAt: 1797280200 } }));
  const file = path.join(runDir, 'run.json');
  const bytes = `${JSON.stringify(run, null, 2)}\n`;
  await writeFile(file, bytes);
  return { run, file, bytes };
}

test('journey (unit 4): both incidents, copied as saved, stay untouched on GET; Resume switches Review by itself and asks about Settle design (U4.1)', async (t) => {
  let time = Date.parse('2026-12-15T08:00:00.000Z');
  const h = await app(t, { now: () => time });
  const context = await h.createProject();
  const review = await incident(h, context, {
    id: 'a1061dba-review', name: 'pstack - review fixes', model: 'opus', asked: true,
    steps: [['frame', 'agent', 'Frame'], ['check', 'script', 'Check'], ['plan', 'agent', 'Plan'], ['build', 'agent', 'Build'], ['fix', 'agent', 'Fix'], ['prep', 'agent', 'Prep'], ['review', 'agent', 'Review']],
    records: ['frame', 'frame', 'check', 'plan', 'build', 'fix', 'prep', 'review'],
    startedAt: '2026-12-14T16:55:35.979Z', finishedAt: '2026-12-14T16:59:22.260Z',
  });
  const settle = await incident(h, context, {
    id: '5cf18e7b-settle', name: 'pstack - feature (units)-astra', model: 'fable',
    steps: [['frame', 'agent', 'Frame'], ['notes', 'script', 'Notes'], ['design', 'agent', 'Architect'], ['second', 'agent', 'Second opinion'], ['settle', 'agent', 'Settle design']],
    records: ['frame', 'notes', 'design', 'second', 'settle'],
    startedAt: '2026-12-14T16:26:08.477Z', finishedAt: '2026-12-14T16:59:10.614Z',
  });

  for (const { run, file, bytes } of [review, settle]) {
    assert.deepEqual(await h.getRun(run.id), run);
    await h.tick();
    assert.equal(await readFile(file, 'utf8'), bytes, `${run.id}: GET and ticks leave the file as it was`);
  }

  const bare = await h.call('POST', `/runs/${review.run.id}/resume`);
  assert.equal(bare.status, 409, `R25-F2: a Resume that names no version is refused: ${bare.text}`);
  assert.equal(await readFile(review.file, 'utf8'), review.bytes, 'R25-F2: the refusal leaves the file as it was');
  const resumed = await h.call<Run>('POST', `/runs/${review.run.id}/resume`, { expectedUpdatedAt: review.run.updatedAt });
  assert.equal(resumed.status, 200, resumed.text);
  let r = await h.getRun(review.run.id);
  assert.deepEqual([r.status, r.error, r.resumePoint, r.history.length], ['running', undefined, undefined, 8]);
  assert.deepEqual(r.history[7].failure, { kind: 'usage_limit', message: CLAUDE_LIMIT_TEXT, resetAt: '2026-12-14T20:30:00.000Z' });
  assert.deepEqual(r.pending, [{ stepId: 'review', from: 6, retry: { kind: 'fresh', stepIndex: 7 } }]);
  assert.deepEqual(r.requests.map((q) => [q.id, q.status]), [[`${review.run.id}-q0`, 'answered']], "Review's earlier answer stays");
  assert.equal(h.executor.launched.length, 0, 'nothing launches before a tick');
  r = await h.settle(review.run.id, h.dispatched(8), 'the fresh attempt starts');
  assert.deepEqual([r.history[8].retry, r.history[8].runner?.model, r.history[8].runner?.account], [{ kind: 'fresh', of: 7, resumed: false }, 'opus', 'claude-personal']);
  assert.doesNotMatch(h.launch(review.run.id, 8).command, /--resume/);

  const asked = await h.call<Run>('POST', `/runs/${settle.run.id}/resume`, { expectedUpdatedAt: settle.run.updatedAt });
  assert.equal(asked.status, 200, asked.text);
  r = await h.getRun(settle.run.id);
  assert.deepEqual([r.status, r.pending, r.requests.length], ['waiting', [], 1]);
  const [question] = r.requests;
  assert.deepEqual([question.purpose, question.stepIndex, question.status, r.history[4].asked], ['quota', 4, 'open', question.id]);
  assert.equal(question.title,
    'Settle design used 33 minutes on fable with claude-work. Wait until 20:30 UTC on 14 Dec to try this session again, switch now to a fresh session with the files, or stop the whole run?');
  const open = (await h.call<RequestSummary[]>('GET', '/requests?status=open')).body;
  assert.deepEqual(open.map((s) => s.request.id), [question.id]);

  assert.equal((await h.call('POST', `/requests/${question.id}/answer`, { option: 'Wait', text: '' })).status, 200);
  time += 1_000;
  r = await h.settle(settle.run.id, h.dispatched(5), 'the wait attempt starts');
  assert.deepEqual([r.history[5].retry, r.history[5].runner?.account, r.history[5].runner?.model], [{ kind: 'wait', of: 4, resumed: true }, 'claude-work', 'fable']);
  assert.match(h.launch(settle.run.id, 5).command, /--resume "5cf18e7b-settle-session"/);
  assert.equal((await h.call('POST', `/runs/${settle.run.id}/resume`)).status, 200, 'a bodyless Resume of a running run does nothing');
});

test('journey (unit 4): Resume over HTTP checks its body and version, restores once under racing calls, and survives a lost answer or a crash (U4.4)', async (t) => {
  const h = await app(t);
  const context = await h.createProject();
  const wf = await h.saveWorkflow({
    name: 'Pair', initialStepId: 'split',
    steps: [step('split', { kind: 'split', model: '', dispatch: '' }), step('a'), step('b')],
    edges: [always('s-a', 'split', 'a'), always('s-b', 'split', 'b')],
  });
  const run = await h.startRun(wf, context);
  await h.settle(run.id, h.dispatched(2), 'both branches start');
  await h.agentFinishes(run.id, 1, 'Pick one.\nASK: Which one?');
  await h.agentFinishes(run.id, 2, 'Broke.', undefined, { exitCode: 1 });
  let r = await h.settle(run.id, h.ended, 'the run fails');
  assert.deepEqual([r.status, r.requests.map((q) => q.status), r.resumePoint?.reopen], ['failed', ['cancelled'], [r.requests[0].id]]);
  const failed = r;

  assert.equal((await h.call('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: 7 })).status, 400);
  assert.equal((await h.call('POST', '/runs/no-such-run/resume')).status, 404);
  const stale = await h.call('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: run.updatedAt });
  assert.equal(stale.status, 409, stale.text);
  assert.deepEqual(await h.getRun(run.id), failed);

  h.crash.dead = true;
  assert.equal((await h.call('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: failed.updatedAt })).status, 500);
  h.restart();
  assert.deepEqual(await h.getRun(run.id), failed);

  const launched = h.executor.launched.length;
  const clicks = await Promise.all([1, 2].map(() => h.call('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: failed.updatedAt })));
  assert.deepEqual(clicks.map((c) => c.status).sort(), [200, 409]);
  r = await h.getRun(run.id);
  assert.deepEqual([r.status, r.requests.map((q) => q.status), r.pending.map((p) => p.retry)], ['running', ['cancelled', 'open'], [{ kind: 'fresh', stepIndex: 2 }]]);
  assert.equal(r.history[1].asked, r.requests[1].id);
  assert.equal(h.executor.launched.length, launched);
  const restored = r;
  assert.equal((await h.call('POST', `/requests/${failed.requests[0].id}/answer`, { text: 'old' })).status, 409);

  await h.settle(run.id, h.dispatched(3), 'the fresh attempt starts');
  await h.agentFinishes(run.id, 3, 'Broke again.', undefined, { exitCode: 1 });
  r = await h.settle(run.id, h.ended, 'the run fails again');
  for (const version of [failed.updatedAt, restored.updatedAt]) {
    assert.equal((await h.call('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: version })).status, 409);
  }
  assert.deepEqual(await h.getRun(run.id), r);
  assert.deepEqual(r.resumePoint?.reopen, [restored.requests[1].id]);

  const [resume, cancel] = await Promise.all([
    h.call<Run>('POST', `/runs/${run.id}/resume`, { expectedUpdatedAt: r.updatedAt }),
    h.call<Run>('POST', `/runs/${run.id}/cancel`),
  ]);
  const after = await h.getRun(run.id);
  if (cancel.status === 200) {
    assert.deepEqual([resume.status, after.status, after.pending, after.requests.at(-1)?.status], [200, 'cancelled', [], 'cancelled']);
  } else {
    assert.deepEqual([cancel.status, resume.status, after.status, after.requests.at(-1)?.status], [409, 200, 'running', 'open']);
  }
});
