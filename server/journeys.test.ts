// User journeys over HTTP with every real module wired as in index.ts, except tmux:
// the fake executor records each step's command instead of running it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Context, Run, Step, Workflow } from '../shared/types';
import { createAgentRegistry, createScriptRunner } from './agents/index';
import { createAllocator } from './allocator';
import { apiErrorHandler, createApi } from './api';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import type { AppConfig } from './interfaces';
import { createStore } from './store';
import { FakeExecutor } from './testing/fakes';

const shippedConfig: AppConfig = JSON.parse(
  readFileSync(fileURLToPath(new URL('../config.json', import.meta.url)), 'utf8'),
);

async function app(t: TestContext, config: AppConfig = shippedConfig) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rails-journey-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const dataDir = path.join(root, 'data');

  const store = createStore(dataDir);
  const allocator = createAllocator(config, dataDir);
  const executor = new FakeExecutor();
  const engine = createEngine({
    store,
    allocator,
    agents: createAgentRegistry(config),
    scripts: createScriptRunner(),
    executor,
    fsm: createFsm(),
    config,
  });

  const server = express().use(express.json()).use('/api', createApi({ store, allocator, runs: engine })).use(apiErrorHandler).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  async function call<T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(base + route, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  /** The command line the engine launched for step `index` of the newest dispatch. */
  function commandOf(index: number): string {
    const launched = executor.steps.find((s) => s.windowName === `step-${index}`);
    assert.ok(launched, `step ${index} was launched`);
    return launched.command;
  }

  /** Makes the running agent step finish with `message`, as the real CLI would leave it. */
  async function agentFinishes(run: Run, index: number, message: string): Promise<void> {
    const stepDir = store.stepDir(run.id, index);
    const agent = (await call<Run>('GET', `/runs/${run.id}`)).body.history[index].agent;
    if (agent === 'claude') await writeFile(path.join(stepDir, 'log.txt'), JSON.stringify({ type: 'result', result: message }) + '\n');
    else await writeFile(path.join(stepDir, 'last.md'), message);
    await executor.finish(stepDir, 0);
  }

  async function createProject(): Promise<Context> {
    const res = await call<Context>('POST', '/contexts', { name: 'Project', cwd: projectDir, text: '' });
    assert.equal(res.status, 201);
    return res.body;
  }

  return { call, engine, commandOf, agentFinishes, createProject };
}

/** A step as the editor sends it; blank model/effort fields mean the agent default. */
function step(id: string, extra: Partial<Step> | { model?: string; effort?: string } = {}): Step {
  return { id, name: id, kind: 'agent', agent: 'claude', dispatch: `Do ${id}.`, script: '', position: { x: 0, y: 0 }, ...extra } as Step;
}

test('journey: a planner on opus at max effort hands over to an implementer on codex at high effort', async (t) => {
  const { call, engine, commandOf, agentFinishes, createProject } = await app(t);
  const context = await createProject();

  const saved = await call<Workflow>('POST', '/workflows', {
    name: 'Plan then implement',
    initialStepId: 'plan',
    steps: [
      step('plan', { agent: 'claude', model: 'opus', effort: 'max' }),
      step('implement', { agent: 'codex', model: 'gpt-5.5', effort: 'high' }),
    ],
    edges: [{ id: 'e1', from: 'plan', to: 'implement', outcome: '' }],
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const reloaded = (await call<Workflow>('GET', `/workflows/${saved.body.id}`)).body;
  assert.deepEqual(
    reloaded.steps.map((s) => [s.id, s.model, s.effort]),
    [['plan', 'opus', 'max'], ['implement', 'gpt-5.5', 'high']],
  );

  const run = (await call<Run>('POST', '/runs', { workflowId: saved.body.id, contextId: context.id })).body;
  await engine.tick();
  assert.match(commandOf(0), /^claude -p .*--model 'opus' --effort max < /);

  await agentFinishes(run, 0, 'Plan ready.');
  await engine.tick();
  assert.match(commandOf(1), /^codex .*exec .*-m 'gpt-5.5' -c 'model_reasoning_effort="high"' -o /);

  await agentFinishes(run, 1, 'Implemented.');
  await engine.tick();
  const finished = (await call<Run>('GET', `/runs/${run.id}`)).body;
  assert.equal(finished.status, 'done');
  assert.deepEqual(
    finished.history.map((r) => [r.stepName, r.agent, r.model, r.effort]),
    [['plan', 'claude', 'opus', 'max'], ['implement', 'codex', 'gpt-5.5', 'high']],
  );
});

test('journey: when claude is out of quota the codex fallback keeps the effort but not the claude model', async (t) => {
  const outOfClaude: AppConfig = {
    ...shippedConfig,
    agents: { ...shippedConfig.agents, claude: { ...shippedConfig.agents.claude, weeklyQuota: 0 } },
  };
  const { call, engine, commandOf, createProject } = await app(t, outOfClaude);
  const context = await createProject();
  const saved = await call<Workflow>('POST', '/workflows', {
    name: 'Review',
    initialStepId: 'review',
    steps: [step('review', { model: 'opus', effort: 'max' })],
    edges: [],
  });

  const run = (await call<Run>('POST', '/runs', { workflowId: saved.body.id, contextId: context.id })).body;
  await engine.tick();

  const command = commandOf(0);
  assert.match(command, /^codex /);
  assert.match(command, /-c 'model_reasoning_effort="xhigh"'/);
  assert.doesNotMatch(command, /opus| -m /);
  const record = (await call<Run>('GET', `/runs/${run.id}`)).body.history[0];
  assert.deepEqual([record.preferredAgent, record.agent, record.model, record.effort], ['claude', 'codex', undefined, 'max']);
});

test('journey: a step left on defaults runs the agent without model flags', async (t) => {
  const { call, engine, commandOf, createProject } = await app(t);
  const context = await createProject();
  const saved = await call<Workflow>('POST', '/workflows', {
    name: 'Defaults',
    initialStepId: 'work',
    steps: [step('work', { model: '', effort: '' })],
    edges: [],
  });

  await call<Run>('POST', '/runs', { workflowId: saved.body.id, contextId: context.id });
  await engine.tick();
  assert.doesNotMatch(commandOf(0), /--model|--effort/);
});

test('journey: saving a step with an unknown effort or an unsafe model is refused', async (t) => {
  const { call } = await app(t);
  const save = (extra: { model?: string; effort?: string }) =>
    call<{ error: string }>('POST', '/workflows', { name: 'Bad', initialStepId: 'a', steps: [step('a', extra)], edges: [] });

  const effort = await save({ effort: 'ultra' });
  assert.equal(effort.status, 400);
  assert.match(effort.body.error, /effort must be one of: low, medium, high, xhigh, max/);

  const model = await save({ model: '$(curl evil)' });
  assert.equal(model.status, 400);
  assert.match(model.body.error, /model must be a model name/);

  assert.deepEqual((await call<Workflow[]>('GET', '/workflows')).body, []);
});
