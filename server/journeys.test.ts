// User journeys over HTTP with every real module wired as in index.ts, except tmux:
// a recording executor stands in for it, and the test plays each agent by leaving the
// files its CLI would leave (the last-message file claude's Stop hook or codex -o writes).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { PromptText } from '../shared/api';
import type { Agent, Context, Run, Step, Workflow } from '../shared/types';
import { createCatalog } from './agents/catalog';
import { createAgentRegistry, createScriptRunner } from './agents/index';
import { createAllocator } from './allocator';
import { apiErrorHandler, createApi } from './api';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import type { AppConfig, Executor, RunStepOptions } from './interfaces';
import { createStore } from './store';

const shippedConfig: AppConfig = JSON.parse(
  readFileSync(fileURLToPath(new URL('../config.json', import.meta.url)), 'utf8'),
);

/**
 * The shipped command templates (so flags render exactly as in production) with a
 * fixed model and effort list, so the journeys do not depend on what config.json offers today.
 */
const journeyConfig: AppConfig = {
  ...shippedConfig,
  maxStepsPerRun: 30,
  agents: {
    claude: {
      ...shippedConfig.agents.claude,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      models: ['sonnet', { id: 'opus', label: 'Opus' }],
      weeklyQuota: 1000,
    },
    codex: {
      ...shippedConfig.agents.codex,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      models: ['gpt-5.5'],
      weeklyQuota: 1000,
    },
  },
  fallback: { claude: 'codex', codex: 'claude' },
};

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

async function app(t: TestContext, config: AppConfig = journeyConfig) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rails-journey-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const dataDir = path.join(root, 'data');

  const store = createStore(dataDir);
  const allocator = createAllocator(config, dataDir);
  const catalog = createCatalog(config);
  const executor = new RecordingExecutor();
  const engine = createEngine({
    store,
    allocator,
    catalog,
    agents: createAgentRegistry(config),
    scripts: createScriptRunner(),
    executor,
    fsm: createFsm(),
    config,
  });

  const server = express()
    .use(express.json())
    .use('/api', createApi({ store, allocator, catalog, runs: engine }))
    .use(apiErrorHandler)
    .listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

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
  const ended = (run: Run) => run.status !== 'running' && run.status !== 'paused';

  /** What the engine handed the executor for step `index` of a run. */
  function launch(runId: string, index: number): RunStepOptions {
    const found = executor.launched.filter((l) => l.runId === runId && l.stepIndex === index).at(-1);
    assert.ok(found, `step ${index} of run ${runId} was launched`);
    return found;
  }

  /** Makes the running agent step finish with `message`, as the real CLI would leave it. */
  async function agentFinishes(runId: string, index: number, message: string): Promise<void> {
    const { command, stepDir } = launch(runId, index);
    const agent = (await getRun(runId)).history[index].agent;
    if (agent === 'claude') {
      const lastMessageFile = /claude-step "[^"]+" "([^"]+)"/.exec(command)?.[1];
      assert.ok(lastMessageFile, `claude command names its last-message file: ${command}`);
      await writeFile(lastMessageFile, message);
    } else {
      const lastMessageFile = / -o "([^"]+)"/.exec(command)?.[1];
      assert.ok(lastMessageFile, `codex command names its last-message file: ${command}`);
      await writeFile(lastMessageFile, message);
    }
    await writeFile(path.join(stepDir, 'exit'), '0\n');
  }

  async function createProject(): Promise<Context> {
    const res = await call<Context>('POST', '/contexts', { name: 'Project', cwd: projectDir, text: 'A web app.' });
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
    call,
    getRun,
    settle,
    dispatched,
    ended,
    launch,
    agentFinishes,
    createProject,
    saveWorkflow,
    startRun,
    projectDir,
  };
}

/** A step as the editor sends it; blank model/effort fields mean the agent default. Extras may be invalid on purpose. */
function step(id: string, extra: Record<string, unknown> = {}): Step {
  return { id, name: id, kind: 'agent', agent: 'claude', dispatch: `Do ${id}.`, script: '', position: { x: 0, y: 0 }, ...extra } as Step;
}

function always(id: string, from: string, to: string) {
  return { id, from, to, rule: { kind: 'always' } };
}

test('journey: a planner on opus at max effort hands over to an implementer on codex at high effort', async (t) => {
  const { call, settle, dispatched, ended, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();

  const saved = await saveWorkflow({
    name: 'Plan then implement',
    initialStepId: 'plan',
    steps: [
      step('plan', { agent: 'claude', model: 'opus', effort: 'max' }),
      step('implement', { agent: 'codex', model: 'gpt-5.5', effort: 'high' }),
    ],
    edges: [always('e1', 'plan', 'implement')],
  });
  const reloaded = (await call<Workflow>('GET', `/workflows/${saved.id}`)).body;
  assert.deepEqual(
    reloaded.steps.map((s) => [s.id, s.model, s.effort]),
    [['plan', 'opus', 'max'], ['implement', 'gpt-5.5', 'high']],
  );

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the planner is dispatched');
  assert.match(launch(run.id, 0).command, /^\(\nexport PATH='[^']*\/bin':"\$PATH" CLAUDE_STEP_NODE='[^']+'\nclaude-step "[^"]+" "[^"]+" "[^"]+" --model 'opus' --effort max\n\)$/);

  await agentFinishes(run.id, 0, 'Plan ready.');
  await settle(run.id, dispatched(1), 'the implementer is dispatched');
  assert.match(launch(run.id, 1).command, /^codex .*exec .*-m 'gpt-5\.5' -c 'model_reasoning_effort="high"' -o /);

  await agentFinishes(run.id, 1, 'Implemented.');
  const finished = await settle(run.id, ended, 'the run ends');
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(
    finished.history.map((r) => [r.stepName, r.agent, r.model, r.effort, r.status]),
    [
      ['plan', 'claude', 'opus', 'max', 'succeeded'],
      ['implement', 'codex', 'gpt-5.5', 'high', 'succeeded'],
    ],
  );
});

test('journey: when claude is out of quota, codex keeps an effort it lists but never the claude model', async (t) => {
  const outOfClaude: AppConfig = {
    ...journeyConfig,
    agents: { ...journeyConfig.agents, claude: { ...journeyConfig.agents.claude, weeklyQuota: 0 } },
  };
  const { settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t, outOfClaude);
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Review twice',
    initialStepId: 'review',
    steps: [step('review', { model: 'opus', effort: 'high' }), step('recheck', { model: 'sonnet', effort: 'max' })],
    edges: [always('e1', 'review', 'recheck')],
  });

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the review is dispatched');
  const review = launch(run.id, 0).command;
  assert.match(review, /^codex /);
  assert.match(review, /-c 'model_reasoning_effort="high"'/);
  assert.doesNotMatch(review, /opus| -m /);

  await agentFinishes(run.id, 0, 'Looks fine.');
  const after = await settle(run.id, dispatched(1), 'the recheck is dispatched');
  const recheck = launch(run.id, 1).command;
  assert.match(recheck, /^codex /);
  // codex does not list max, so it runs at its default effort rather than a made-up one.
  assert.doesNotMatch(recheck, /model_reasoning_effort|sonnet| -m /);

  assert.deepEqual(
    after.history.map((r) => [r.preferredAgent, r.agent, r.model, r.effort]),
    [
      ['claude', 'codex', undefined, 'high'],
      ['claude', 'codex', undefined, undefined],
    ],
  );
});

test('journey: steps left on defaults run their agents without model or effort flags', async (t) => {
  const { settle, dispatched, launch, agentFinishes, createProject, saveWorkflow, startRun } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow({
    name: 'Defaults',
    initialStepId: 'work',
    steps: [step('work', { model: '', effort: '' }), step('check', { agent: 'codex', model: '', effort: '' })],
    edges: [always('e1', 'work', 'check')],
  });
  assert.ok(saved.steps.every((s) => !('model' in s) && !('effort' in s)), JSON.stringify(saved.steps));

  const run = await startRun(saved, context);
  await settle(run.id, dispatched(0), 'the claude step is dispatched');
  assert.match(launch(run.id, 0).command, /^claude-step "[^"]+" "[^"]+" "[^"]+" $/m);
  assert.doesNotMatch(launch(run.id, 0).command, /--model|--effort/);

  await agentFinishes(run.id, 0, 'Done.');
  await settle(run.id, dispatched(1), 'the codex step is dispatched');
  assert.match(launch(run.id, 1).command, /^codex /);
  assert.doesNotMatch(launch(run.id, 1).command, / -m |model_reasoning_effort/);
});

test('journey: a model or effort the agent does not offer is refused at save', async (t) => {
  const { call } = await app(t);

  const agents = (await call<Agent[]>('GET', '/agents')).body;
  assert.deepEqual(
    agents.map((a) => [a.id, a.models.map((m) => m.id), a.efforts]),
    [
      ['claude', ['sonnet', 'opus'], ['low', 'medium', 'high', 'xhigh', 'max']],
      ['codex', ['gpt-5.5'], ['low', 'medium', 'high', 'xhigh']],
    ],
  );

  const save = (extra: Record<string, unknown>) =>
    call<{ error: string; problems: string[] }>('POST', '/workflows', {
      name: 'Bad',
      initialStepId: 'a',
      steps: [step('a', extra)],
      edges: [],
    });

  for (const [label, extra, offending] of [
    ['an effort nobody knows', { effort: 'ultra' }, 'ultra'],
    ['a codex model on a claude step', { model: 'gpt-5.5' }, 'gpt-5.5'],
    ['an effort codex does not list', { agent: 'codex', effort: 'max' }, 'max'],
    ['shell syntax as a model', { model: '$(curl evil)' }, '$(curl evil)'],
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
    steps: [step('plan', { dispatch: 'Write the plan to plan.md.' }), step('review', { agent: 'codex', dispatch: 'Review the plan.' })],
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
      { name: 'reviewer_model', type: 'model', default: '' },
    ],
    steps: [
      step('planning', { name: 'Planning', bindings: { effort: 'planning_effort' } }),
      step('review', { name: 'Review', agent: 'codex', bindings: { model: 'reviewer_model' } }),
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
    ['reviewer_model', 'model', ''],
  ]);
  assert.deepEqual(saved.steps[0].bindings, { effort: 'planning_effort' });

  // An easy task: the defaults.
  const easy = await startRun(saved, context, 'Rename a label');
  assert.deepEqual(easy.variables, { planning_effort: 'medium', reviewer_model: '' });
  assert.deepEqual(easy.current.vars, { cwd: projectDir, planning_effort: 'medium', reviewer_model: '' });
  await settle(easy.id, dispatched(0), 'easy planning is dispatched');
  assert.match(launch(easy.id, 0).command, / --effort medium\n/);

  // A hard task: the same workflow, Planning at xhigh, the reviewer on a chosen model.
  const hard = await startRun(saved, context, 'Rework notifications', { planning_effort: 'xhigh', reviewer_model: 'gpt-5.5' });
  assert.deepEqual(hard.variables, { planning_effort: 'xhigh', reviewer_model: 'gpt-5.5' });
  await settle(hard.id, dispatched(0), 'hard planning is dispatched');
  assert.match(launch(hard.id, 0).command, / --effort xhigh\n/);
  const prompt = (await call<PromptText>('GET', `/runs/${hard.id}/steps/0/prompt`)).body.text;
  assert.match(prompt, /# Variables\n\n.*\n\nplanning_effort: xhigh\nreviewer_model: gpt-5\.5/);

  await agentFinishes(hard.id, 0, 'Planned.');
  await settle(hard.id, dispatched(1), 'the review is dispatched');
  assert.match(launch(hard.id, 1).command, /^codex .* -m 'gpt-5\.5' /);
  await agentFinishes(hard.id, 1, 'Reviewed.');
  const reporting = await settle(hard.id, dispatched(2), 'the report script is dispatched');
  assert.equal(launch(hard.id, 2).env?.WF_VAR_PLANNING_EFFORT, 'xhigh');
  assert.deepEqual(
    reporting.history.map((r) => [r.stepName, r.effort, r.model]),
    [
      ['Planning', 'xhigh', undefined],
      ['Review', undefined, 'gpt-5.5'],
      ['Report', undefined, undefined],
    ],
  );

  // The easy run's review leaves codex on its default model.
  await agentFinishes(easy.id, 0, 'Planned.');
  await settle(easy.id, dispatched(1), 'the easy review is dispatched');
  assert.doesNotMatch(launch(easy.id, 1).command, / -m /);
});

test('journey: values a run cannot use are refused at start, and bindings to nothing at save', async (t) => {
  const { call, createProject, saveWorkflow } = await app(t);
  const context = await createProject();
  const saved = await saveWorkflow({
    ...orbitTask(),
    steps: [step('planning', { name: 'Planning', agent: 'codex', bindings: { effort: 'planning_effort' } })],
    edges: [],
  });
  const start = (variables: Record<string, unknown>) =>
    call<{ error: string; problems: string[] }>('POST', '/runs', { workflowId: saved.id, contextId: context.id, variables });

  for (const [label, variables, pattern] of [
    ['an effort nobody knows', { planning_effort: 'turbo' }, /"planning_effort".*"turbo"/],
    ['an effort the bound agent does not list', { planning_effort: 'max' }, /"Planning" uses effort "max".*bound to variable "planning_effort"/],
    ['a variable the workflow does not declare', { fable_effort: 'high' }, /"fable_effort"/],
    ['a model no agent offers', { reviewer_model: 'gpt-9' }, /"reviewer_model".*"gpt-9"/],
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
      step('review', { name: 'Review', agent: 'codex' }),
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
  assert.match(launch(run.id, 0).command, / --effort medium\n/);
  await agentFinishes(run.id, 0, 'Done.');
  await settle(run.id, dispatched(1), 'the review is dispatched');
  await agentFinishes(run.id, 1, 'Needs more care.\nOUTCOME: changes\nVARS: {"impl_effort": "xhigh"}');

  const retrying = await settle(run.id, dispatched(2), 'the retry is dispatched');
  assert.match(launch(run.id, 2).command, / --effort xhigh\n/);
  assert.equal(retrying.history[2].effort, 'xhigh');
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
