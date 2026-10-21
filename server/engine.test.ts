import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import type { Context, Edge, EdgeRule, Run, Step, VariableDef, Workflow } from '../shared/types';
import { createEngine, EngineError, messageArtifactName, slug } from './engine';
import type { AgentConfig, AppConfig } from './interfaces';
import {
  FAKE_AGENTS,
  FakeAgentRegistry,
  FakeAllocator,
  FakeCatalog,
  FakeExecutor,
  FakeFsm,
  FakeScriptRunner,
  MemoryStore,
} from './testing/fakes';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

function agentConfig(id: 'claude' | 'codex'): AgentConfig {
  const agent = FAKE_AGENTS.find((a) => a.id === id)!;
  return { label: agent.label, command: '', efforts: [...agent.efforts], models: agent.models.map((m) => m.id), weeklyQuota: 10 };
}

async function harness(opts: { maxStepsPerRun?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'engine-test-'));
  roots.push(root);
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const store = new MemoryStore(path.join(root, 'data'));
  const allocator = new FakeAllocator();
  const catalog = new FakeCatalog();
  const agents = new FakeAgentRegistry();
  const scripts = new FakeScriptRunner();
  const executor = new FakeExecutor();
  const fsm = new FakeFsm();
  const config: AppConfig = {
    port: 0,
    tickMs: 1000,
    maxStepsPerRun: opts.maxStepsPerRun ?? 30,
    agents: { claude: agentConfig('claude'), codex: agentConfig('codex') },
    fallback: { claude: 'codex', codex: 'claude' },
  };
  const deps = { store, allocator, catalog, agents, scripts, executor, fsm, config };
  const engine = createEngine(deps);

  const now = new Date().toISOString();
  const context: Context = { id: 'ctx1', name: 'proj', cwd: projectDir, text: 'A TypeScript project.', createdAt: now, updatedAt: now };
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
    await executor.finish(dir, code);
    return dir;
  }

  function promptOf(runId: string, index: number): Promise<string> {
    return readFile(path.join(store.stepDir(runId, index), 'prompt.md'), 'utf8');
  }

  return { root, projectDir, store, allocator, catalog, agents, scripts, executor, fsm, config, deps, engine, context, addWorkflow, start, getRun, finishCurrent, promptOf };
}

function agentStep(id: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'agent', agent: 'claude', dispatch: `do ${id}`, script: '', position: { x: 0, y: 0 }, ...extra };
}

function scriptStep(id: string, script: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'script', agent: 'codex', dispatch: '', script, position: { x: 0, y: 0 }, ...extra };
}

function edge(from: string, to: string, rule: EdgeRule = { kind: 'always' }): Edge {
  return { id: `${from}->${to}:${rule.kind}${rule.kind === 'outcome' ? `:${rule.label}` : ''}`, from, to, rule };
}

const on = (label: string): EdgeRule => ({ kind: 'outcome', label });
const onError: EdgeRule = { kind: 'error' };
const fallback: EdgeRule = { kind: 'fallback' };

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
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b', { agent: 'codex' })], [edge('a', 'b')]);
    const run = await h.start(wf, 'Fix bug #12');

    assert.equal(run.status, 'running');
    assert.equal(run.pendingStepId, 'a');
    assert.equal(run.pauseRequested, false);
    assert.deepEqual(run.workflow, wf);
    assert.deepEqual(run.context, h.context);
    assert.equal(run.request, 'Fix bug #12');
    assert.deepEqual(run.current, { vars: { cwd: h.projectDir }, artifacts: [] });
    assert.deepEqual(run.history, []);
    assert.deepEqual(await h.getRun(run.id), run);
    assert.equal(h.executor.steps.length, 0);

    // The snapshot does not follow later edits of the workflow.
    await h.store.workflows.put({ ...wf, steps: [] });

    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history.length, 1);
    const rec = r.history[0];
    const stepDir = h.store.stepDir(run.id, 0);
    const artifactsDir = h.store.artifactsDir(run.id);
    assert.equal(rec.index, 0);
    assert.equal(rec.stepId, 'a');
    assert.equal(rec.stepName, 'A');
    assert.equal(rec.kind, 'agent');
    assert.equal(rec.status, 'running');
    assert.equal(rec.agent, 'claude');
    assert.equal(rec.preferredAgent, 'claude');
    assert.equal(rec.allocationReason, 'preferred');
    assert.deepEqual(rec.context, run.current);
    assert.deepEqual(rec.protocol, { outcomes: [], outcomeRequired: false, artifactsDir });
    assert.deepEqual(rec.artifactsOut, []);
    assert.ok(rec.prompt);
    assert.equal(rec.report, undefined);
    assert.equal(rec.messageArtifact, undefined);

    assert.deepEqual(h.executor.ensured, [{ runId: run.id, cwd: h.projectDir }]);
    assert.equal(h.executor.steps.length, 1);
    assert.deepEqual(h.executor.steps[0], {
      runId: run.id,
      stepIndex: 0,
      cwd: h.projectDir,
      command: `fake-claude < "${path.join(stepDir, 'prompt.md')}" | tee "${path.join(stepDir, 'log.txt')}"`,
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
      },
      stepDir,
    });

    assert.deepEqual(h.agents.adapters.claude.commands[0], {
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

    assert.deepEqual(h.allocator.requests, [{ preferred: 'claude', runId: run.id, stepId: 'a' }]);
    assert.deepEqual(h.allocator.recorded, [{ agent: 'claude', runId: run.id }]);

    // Ticking again while the step runs changes nothing.
    await h.engine.tick();
    assert.equal(h.executor.steps.length, 1);
    assert.deepEqual(await h.getRun(run.id), r);
  });

  test('start rejects an unknown workflow or context with 404', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await rejectsWithStatus(h.engine.start({ workflowId: 'nope', contextId: 'ctx1', request: '' }), 404);
    await rejectsWithStatus(h.engine.start({ workflowId: wf.id, contextId: 'nope', request: '' }), 404);
    assert.equal((await h.store.runs.list()).length, 0);
  });

  test('start rejects an invalid workflow with 409 and its problems, and one without an initial step', async () => {
    const h = await harness();
    const badModel = await h.addWorkflow([agentStep('a', { model: 'gpt-5' })], []);
    await assert.rejects(h.start(badModel), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 409);
      assert.ok(err.problems && err.problems.length > 0, 'problems are attached');
      assert.ok(err.message.includes(err.problems[0]), 'the message carries the problems');
      return true;
    });

    const noDispatch = await h.addWorkflow([agentStep('x', { dispatch: '  ' })], []);
    await rejectsWithStatus(h.start(noDispatch), 409);

    const noInitial = await h.addWorkflow([agentStep('y')], [], null);
    await rejectsWithStatus(h.start(noInitial), 409);

    assert.equal((await h.store.runs.list()).length, 0);
  });

  test('allocator fallback is recorded on the step and used for the command', async () => {
    const h = await harness();
    h.allocator.exhausted.add('claude');
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();
    const rec = (await h.getRun(run.id)).history[0];
    assert.equal(rec.preferredAgent, 'claude');
    assert.equal(rec.agent, 'codex');
    assert.match(rec.allocationReason, /quota exceeded/);
    assert.equal(h.agents.adapters.codex.commands.length, 1);
    assert.equal(h.agents.adapters.claude.commands.length, 0);
    assert.deepEqual(h.allocator.recorded, [{ agent: 'codex', runId: run.id }]);
  });
});

describe('engine model settings', () => {
  test('dispatches an agent step with its model and effort and records them', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a', { model: 'opus', effort: 'high' })], []);
    const run = await h.start(wf);
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.claude.settings, [{ model: 'opus', effort: 'high' }]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.equal(rec.model, 'opus');
    assert.equal(rec.effort, 'high');
  });

  test('a fallback agent drops the model and keeps only an effort it lists', async () => {
    const h = await harness();
    h.allocator.exhausted.add('claude');
    const wf = await h.addWorkflow(
      [agentStep('a', { model: 'opus', effort: 'max' }), agentStep('b', { model: 'opus', effort: 'high' })],
      [edge('a', 'b')],
    );
    const run = await h.start(wf);
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'ok');
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.codex.settings, [{}, { effort: 'high' }]);
    const [a, b] = (await h.getRun(run.id)).history;
    assert.equal(a.agent, 'codex');
    assert.ok(!('model' in a) && !('effort' in a));
    assert.equal(b.model, undefined);
    assert.equal(b.effort, 'high');
  });

  test('a step without settings leaves the agent on its defaults', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.claude.settings, [{}]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.ok(!('model' in rec) && !('effort' in rec));
  });

  test('fails the run with the adapter error when settings cannot be applied', async () => {
    const h = await harness();
    h.agents.adapters.claude.rejectSettings = 'agents.claude.command has no {model_args} placeholder';
    const wf = await h.addWorkflow([agentStep('a', { effort: 'low' })], []);
    const run = await h.start(wf);
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /\{model_args\} placeholder/);
    assert.equal(h.executor.steps.length, 0);
  });
});

describe('engine run variables', () => {
  const effortVar: VariableDef = { name: 'planning_effort', type: 'effort', default: 'medium' };

  async function boundWorkflow(h: Awaited<ReturnType<typeof harness>>, steps: Step[], edges: Edge[] = [], variables = [effortVar]) {
    return h.addWorkflow(steps, edges, steps[0]?.id ?? null, variables);
  }

  test('start records the variables with defaults applied and seeds them after cwd', async () => {
    const h = await harness();
    const ticket: VariableDef = { name: 'ticket', type: 'string', default: 'none' };
    const wf = await boundWorkflow(h, [agentStep('a')], [], [effortVar, ticket]);
    const run = await h.start(wf, '', { ticket: 'T-7' });

    assert.deepEqual(run.variables, { planning_effort: 'medium', ticket: 'T-7' });
    assert.deepEqual(run.current.vars, { cwd: h.projectDir, planning_effort: 'medium', ticket: 'T-7' });
    assert.deepEqual(Object.keys(run).slice(5, 8), ['request', 'variables', 'current']);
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
    const wf = await boundWorkflow(h, [agentStep('a', { agent: 'codex', bindings: { effort: 'planning_effort' } })]);
    await assert.rejects(h.start(wf, '', { planning_effort: 'max' }), (err: unknown) => {
      assert.ok(err instanceof EngineError);
      assert.equal(err.status, 400);
      assert.match(err.problems?.[0] ?? '', /effort "max".*bound to variable "planning_effort"/);
      return true;
    });
  });

  test('a bound effort, model and agent reach the allocator, the adapter and the record', async () => {
    const h = await harness();
    const wf = await boundWorkflow(
      h,
      [agentStep('a', { model: 'opus', bindings: { agent: 'who', model: 'which', effort: 'planning_effort' } })],
      [],
      [effortVar, { name: 'who', type: 'agent', default: 'claude' }, { name: 'which', type: 'model', default: '' }],
    );
    const run = await h.start(wf, '', { who: 'codex', which: 'gpt-5', planning_effort: 'xhigh' });
    await h.engine.tick();

    assert.deepEqual(h.allocator.requests, [{ preferred: 'codex', runId: run.id, stepId: 'a' }]);
    assert.deepEqual(h.agents.adapters.codex.settings, [{ model: 'gpt-5', effort: 'xhigh' }]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.equal(rec.preferredAgent, 'codex');
    assert.equal(rec.model, 'gpt-5');
    assert.equal(rec.effort, 'xhigh');
    assert.ok(!('bindings' in h.fsm.composed[0].step), 'the prompt gets the resolved step');
  });

  test('an empty model or effort value leaves the agent on its default', async () => {
    const h = await harness();
    const wf = await boundWorkflow(h, [agentStep('a', { effort: 'max', bindings: { effort: 'planning_effort' } })]);
    const run = await h.start(wf, '', { planning_effort: '' });
    await h.engine.tick();
    assert.deepEqual(h.agents.adapters.claude.settings, [{}]);
    assert.ok(!('effort' in (await h.getRun(run.id)).history[0]));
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
    assert.equal(h.executor.steps[1].env?.WF_VAR_CHECK, 'npm test');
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

    assert.deepEqual(h.agents.adapters.claude.settings.map((s) => s.effort), ['medium', 'max']);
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
    assert.equal(h.executor.steps.length, 1);
  });
});

describe('engine run context', () => {
  test('the request reaches every step: later prompts and script environments', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('plan'), scriptStep('check', 'npm test'), agentStep('review', { agent: 'codex' })],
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
    assert.deepEqual(h.executor.steps.map((s) => s.env?.WF_REQUEST), ['Add a login page', 'Add a login page', 'Add a login page']);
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
    const dir = h.executor.steps[0].env?.WF_ARTIFACTS_DIR;
    assert.equal(dir, h.store.artifactsDir(run.id));
    assert.equal(h.executor.steps[0].env?.WF_ARTIFACTS_JSON, '[]');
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
    assert.deepEqual(JSON.parse(h.executor.steps[1].env!.WF_ARTIFACTS_JSON), r.current.artifacts);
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
      [agentStep('setup'), agentStep('work', { agent: 'codex' }), scriptStep('more', 'ls')],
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
    const call = h.executor.steps[1];
    assert.equal(call.cwd, worktree);
    assert.equal(call.stepIndex, 1);
    assert.equal(call.env?.WF_CWD, worktree);
    assert.equal(call.env?.WF_VAR_CWD, worktree);
    assert.deepEqual(h.fsm.composed[1].project, { text: 'A TypeScript project.', cwd: worktree });
    assert.equal(h.agents.adapters.codex.commands[0].cwd, worktree);
    assert.ok((await h.promptOf(run.id, 1)).includes(worktree));

    await h.finishCurrent(run.id, 0, 'VARS: {"cwd": "sub"}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.current.vars.cwd, path.join(worktree, 'sub'));
    assert.equal(h.executor.steps[2].cwd, path.join(worktree, 'sub'));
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
    assert.equal(h.executor.steps.length, 1);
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
    const env = h.executor.steps[1].env!;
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
    assert.equal(h.executor.steps[2].env?.WF_VAR_TESTS, '12');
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
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].status, 'succeeded');
    assert.equal(h.executor.killed.length, 0, 'session kept for inspection');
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
    assert.equal(r.pendingStepId, null);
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
    assert.equal(r.pendingStepId, 'b');
    assert.equal(r.history.length, 1);
    assert.equal(r.history[0].status, 'succeeded');

    await h.engine.tick();
    assert.equal(h.executor.steps.length, 1, 'paused run is not dispatched');
    await rejectsWithStatus(h.engine.pause(run.id), 409);

    r = await h.engine.resume(run.id);
    assert.equal(r.status, 'running');
    assert.equal(r.pauseRequested, false);
    assert.equal(r.pendingStepId, 'b');
    assert.equal(h.executor.steps.length, 1, 'resume does not dispatch by itself');

    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].stepId, 'b');
    assert.equal(h.executor.steps.length, 2);
  });

  test('pause before the first dispatch, and resume withdrawing a pending pause', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.pause(run.id);
    await h.engine.tick();
    assert.equal((await h.getRun(run.id)).status, 'paused');
    assert.equal(h.executor.steps.length, 0);
    await h.engine.resume(run.id);
    await h.engine.tick();
    assert.equal(h.executor.steps.length, 1);

    // A pause requested during a step can be withdrawn before the boundary.
    await h.engine.pause(run.id);
    const r = await h.engine.resume(run.id);
    assert.equal(r.pauseRequested, false);
    assert.equal(r.status, 'running');
    await h.finishCurrent(run.id, 0);
    await h.engine.tick();
    assert.equal(h.executor.steps.length, 2);
  });

  test('cancel kills the session, fails the running step and stops the run', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();
    assert.ok(h.executor.sessions.has(run.id));

    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].error, 'cancelled');
    assert.ok(r.history[0].finishedAt);
    assert.deepEqual(h.executor.killed, [run.id]);
    assert.ok(!h.executor.sessions.has(run.id));
    assert.deepEqual(await h.getRun(run.id), r);

    // Even if the step's exit lands later, a cancelled run is never advanced.
    await h.executor.finish(h.store.stepDir(run.id, 0), 0);
    await h.engine.tick();
    assert.deepEqual(await h.getRun(run.id), r);
    assert.equal(h.executor.steps.length, 1);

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
  test('script steps skip the allocator, get no prompt, and report through their log', async () => {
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
    assert.equal(rec.agent, 'codex');
    assert.equal(rec.preferredAgent, 'codex');
    assert.equal(rec.allocationReason, 'script');
    assert.equal(rec.prompt, undefined);
    assert.deepEqual(rec.protocol, { outcomes: ['green', 'red'], outcomeRequired: true, artifactsDir: h.store.artifactsDir(run.id) });
    assert.equal(h.allocator.requests.length, 0);
    assert.equal(h.allocator.recorded.length, 0);
    assert.equal(h.agents.adapters.codex.commands.length, 0);
    assert.equal(h.fsm.composed.length, 0);
    assert.equal(h.scripts.calls.length, 1);
    assert.equal(h.scripts.calls[0].source, 'npm test\necho "OUTCOME: green"');
    const stepDir = h.store.stepDir(run.id, 0);
    assert.equal(h.scripts.calls[0].inv.promptFile, path.join(stepDir, 'prompt.md'));
    assert.ok(!existsSync(path.join(stepDir, 'prompt.md')), 'no prompt for scripts');
    assert.match(h.executor.steps[0].command, /script\.sh/);
    assert.equal(h.executor.steps[0].env?.WF_RUN_ID, run.id);
    assert.equal(h.executor.steps[0].env?.WF_REQUEST, 'ship it');

    await h.finishCurrent(run.id, 0, '12 passing\nOUTCOME: green\nVARS: {"tests": 12}\n');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.history[0].report, { outcome: 'green', vars: { tests: '12' } });
    assert.equal(await h.engine.artifact(run.id, '0-check.md'), '12 passing\nOUTCOME: green\nVARS: {"tests": 12}');
    assert.deepEqual(r.current.vars, { cwd: h.projectDir, tests: '12' });
    assert.equal(r.history[1].stepId, 'ship');
    assert.equal(h.allocator.requests.length, 1);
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
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history.length, 2);
    assert.equal(h.executor.steps.length, 2);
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

  test('after a restart a running step with no exit file and a dead session fails with 137', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    await h.engine.tick();

    // Session still alive: still running.
    const restarted = createEngine(h.deps);
    await restarted.tick();
    assert.equal((await h.getRun(run.id)).history[0].status, 'running');

    h.executor.sessions.clear(); // the session died with the machine
    await restarted.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].exitCode, 137);
    assert.match(r.history[0].error ?? '', /session ended/);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'step exited 137');
  });

  test('a dead session with no exit file follows the error edge when present', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('rescue')], [edge('a', 'b'), edge('a', 'rescue', onError)]);
    const run = await h.start(wf);
    await h.engine.tick();
    h.executor.sessions.clear();
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].exitCode, 137);
    assert.equal(r.history[1].stepId, 'rescue');
    assert.ok(h.executor.sessions.has(run.id), 'session recreated for the next step');
  });

  test('a run that fails does not stop the pass: it is failed with its error and the others advance', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const bad = await h.start(wf);
    const good = await h.start(wf);
    // Corrupt the bad run's snapshot so dispatch throws.
    const b = await h.getRun(bad.id);
    b.pendingStepId = 'ghost';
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

  test('a running run with neither a pending nor a running step is failed as stalled', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    const stored = await h.getRun(run.id);
    stored.pendingStepId = null;
    await h.store.runs.put(stored);
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'run has no pending or running step');
  });

  test('runStep failure marks the step and run failed', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    h.executor.failRunStep = 'tmux exploded';
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.history[0].status, 'failed');
    assert.match(r.error ?? '', /could not start step: tmux exploded/);
  });

  test('the step record is saved before the executor launches it', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.start(wf);
    let seen: Run | undefined;
    const runStep = h.executor.runStep.bind(h.executor);
    h.executor.runStep = async (opts) => {
      seen = await h.store.runs.get(opts.runId);
      return runStep(opts);
    };
    await h.engine.tick();
    assert.ok(seen);
    assert.equal(seen.history.length, 1);
    assert.equal(seen.history[0].status, 'running');
    assert.equal(seen.pendingStepId, null);
  });

  test('concurrent ticks do not dispatch the same step twice', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await h.start(wf);
    await Promise.all([h.engine.tick(), h.engine.tick(), h.engine.tick()]);
    assert.equal(h.executor.steps.length, 1);
    const tick = h.engine.tick;
    await tick(); // unbound call, as with setInterval(engine.tick)
    assert.equal(h.executor.steps.length, 1);
  });

  test('a pause issued while a tick is dispatching waits for it and is not lost', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.start(wf);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const allocate = h.allocator.allocate.bind(h.allocator);
    h.allocator.allocate = async (req) => {
      entered();
      await gate;
      return allocate(req);
    };

    const ticking = h.engine.tick();
    await inside;
    const pausing = h.engine.pause(run.id);
    release();
    await ticking;
    const paused = await pausing;
    assert.equal(paused.pauseRequested, true);
    assert.equal(paused.history.length, 1, 'pause ran after the dispatch was saved');
    const r = await h.getRun(run.id);
    assert.equal(r.pauseRequested, true);
    assert.equal(r.history.length, 1);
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

  test('attachCommand is the executor command for the run', async () => {
    const h = await harness();
    assert.equal(h.engine.attachCommand('abc'), 'tmux attach -t wf-abc');
  });

  test('message artifact names use a slug of the step name', () => {
    assert.equal(slug('Review Code!'), 'review-code');
    assert.equal(slug('  Plan & Implement v2 '), 'plan-implement-v2');
    assert.equal(slug('CI'), 'ci');
    assert.equal(slug('---'), 'step');
    assert.equal(messageArtifactName(3, 'Write PR'), '3-write-pr.md');
  });
});
