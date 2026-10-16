import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import type { Context, Edge, Run, Step, Workflow } from '../shared/types';
import { createEngine, EngineError } from './engine';
import { createFsm } from './fsm';
import type { AppConfig } from './interfaces';
import { FakeAgentRegistry, FakeAllocator, FakeExecutor, FakeScriptRunner, MemoryStore } from './testing/fakes';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function harness(opts: { maxStepsPerRun?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'engine-test-'));
  roots.push(root);
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  const store = new MemoryStore(path.join(root, 'data'));
  const allocator = new FakeAllocator();
  const agents = new FakeAgentRegistry();
  const scripts = new FakeScriptRunner();
  const executor = new FakeExecutor();
  const fsm = createFsm();
  const config: AppConfig = {
    port: 0,
    tickMs: 1000,
    maxStepsPerRun: opts.maxStepsPerRun ?? 30,
    agents: { claude: { command: '', weeklyQuota: 10 }, codex: { command: '', weeklyQuota: 10 } },
    fallback: { claude: 'codex', codex: 'claude' },
  };
  const deps = { store, allocator, agents, scripts, executor, fsm, config };
  const engine = createEngine(deps);

  const now = new Date().toISOString();
  const context: Context = { id: 'ctx1', name: 'proj', cwd: projectDir, text: 'A TypeScript project.', createdAt: now, updatedAt: now };
  await store.contexts.put(context);

  async function addWorkflow(steps: Step[], edges: Edge[], initialStepId: string | null = steps[0]?.id ?? null) {
    const wf: Workflow = { id: `wf-${steps.map((s) => s.id).join('-')}`, name: 'wf', version: 1, initialStepId, steps, edges, createdAt: now, updatedAt: now };
    await store.workflows.put(wf);
    return wf;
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
    const step = run.workflow.steps.find((s) => s.id === rec.stepId)!;
    if (output !== undefined) await writeFile(path.join(dir, step.kind === 'script' ? 'log.txt' : 'last.md'), output);
    await executor.finish(dir, code);
    return dir;
  }

  return { root, projectDir, store, allocator, agents, scripts, executor, fsm, config, deps, engine, context, addWorkflow, getRun, finishCurrent };
}

function agentStep(id: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'agent', agent: 'claude', dispatch: `do ${id}`, script: '', position: { x: 0, y: 0 }, ...extra };
}

function scriptStep(id: string, script: string, extra: Partial<Step> = {}): Step {
  return { id, name: id.toUpperCase(), kind: 'script', agent: 'codex', dispatch: '', script, position: { x: 0, y: 0 }, ...extra };
}

function edge(from: string, to: string, outcome = ''): Edge {
  return { id: `${from}->${to}:${outcome}`, from, to, outcome };
}

async function rejectsWithStatus(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof EngineError);
    assert.equal((err as EngineError).status, status);
    return true;
  });
}

describe('engine start', () => {
  test('start snapshots and does not dispatch; tick dispatches the initial step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b', { agent: 'codex' })], [edge('a', 'b')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: 'Fix bug #12' });

    assert.equal(run.status, 'running');
    assert.equal(run.pendingStepId, 'a');
    assert.equal(run.tmuxSession, `wf-${run.id}`);
    assert.deepEqual(run.workflow, wf);
    assert.deepEqual(run.history, []);
    assert.equal(h.executor.steps.length, 0);

    // The snapshot does not follow later edits of the workflow.
    await h.store.workflows.put({ ...wf, steps: [] });

    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history.length, 1);
    const rec = r.history[0];
    assert.equal(rec.index, 0);
    assert.equal(rec.stepId, 'a');
    assert.equal(rec.stepName, 'A');
    assert.equal(rec.status, 'running');
    assert.equal(rec.agent, 'claude');
    assert.equal(rec.preferredAgent, 'claude');
    assert.equal(rec.allocationReason, 'preferred');

    const stepDir = h.store.stepDir(run.id, 0);
    assert.deepEqual(h.executor.ensured, [{ session: `wf-${run.id}`, cwd: h.projectDir }]);
    assert.equal(h.executor.steps.length, 1);
    const call = h.executor.steps[0];
    assert.equal(call.session, `wf-${run.id}`);
    assert.equal(call.windowName, 'step-0');
    assert.equal(call.cwd, h.projectDir);
    assert.equal(call.stepDir, stepDir);
    assert.equal(call.command, `fake-claude < "${path.join(stepDir, 'prompt.md')}" | tee "${path.join(stepDir, 'log.txt')}"`);
    assert.deepEqual(call.env, {
      WF_RUN_ID: run.id,
      WF_STEP_INDEX: '0',
      WF_STEP_DIR: stepDir,
      WF_CWD: h.projectDir,
      WF_VARS_JSON: '{}',
    });

    const inv = h.agents.adapters.claude.commands[0];
    assert.deepEqual(inv, {
      promptFile: path.join(stepDir, 'prompt.md'),
      logFile: path.join(stepDir, 'log.txt'),
      lastMessageFile: path.join(stepDir, 'last.md'),
      cwd: h.projectDir,
    });
    const prompt = await readFile(inv.promptFile, 'utf8');
    assert.match(prompt, /# Project context\n\nA TypeScript project\./);
    assert.match(prompt, /# Task\n\ndo a\n\nFix bug #12/);
    assert.ok(!prompt.includes('# Previous step'));

    assert.deepEqual(h.allocator.requests, [{ preferred: 'claude', runId: run.id, stepId: 'a' }]);
    assert.deepEqual(h.allocator.recorded, [{ agent: 'claude', runId: run.id }]);

    // Ticking again while the step runs changes nothing.
    await h.engine.tick();
    assert.equal(h.executor.steps.length, 1);
    assert.deepEqual((await h.getRun(run.id)).history, r.history);
  });

  test('start rejects unknown workflow/context with 404 and a workflow without initial step with 409', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await rejectsWithStatus(h.engine.start({ workflowId: 'nope', contextId: 'ctx1', initialDispatch: '' }), 404);
    await rejectsWithStatus(h.engine.start({ workflowId: wf.id, contextId: 'nope', initialDispatch: '' }), 404);
    const empty = await h.addWorkflow([agentStep('x')], [], null);
    await rejectsWithStatus(h.engine.start({ workflowId: empty.id, contextId: 'ctx1', initialDispatch: '' }), 409);
    assert.equal((await h.store.runs.list()).length, 0);
  });

  test('allocator fallback is recorded on the step and used for the command', async () => {
    const h = await harness();
    h.allocator.exhausted.add('claude');
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.claude.settings, [{ model: 'opus', effort: 'high' }]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.equal(rec.model, 'opus');
    assert.equal(rec.effort, 'high');
  });

  test('a fallback agent keeps the effort but runs its own default model', async () => {
    const h = await harness();
    h.allocator.exhausted.add('claude');
    const wf = await h.addWorkflow([agentStep('a', { model: 'opus', effort: 'max' })], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.codex.settings, [{ effort: 'max' }]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.equal(rec.agent, 'codex');
    assert.equal(rec.model, undefined);
    assert.equal(rec.effort, 'max');
  });

  test('a step without settings leaves the agent on its defaults', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    assert.deepEqual(h.agents.adapters.claude.settings, [{}]);
    const rec = (await h.getRun(run.id)).history[0];
    assert.ok(!('model' in rec) && !('effort' in rec));
  });

  test('fails the run with the adapter error when settings cannot be applied', async () => {
    const h = await harness();
    h.agents.adapters.claude.rejectSettings = 'agents.claude.command has no {model_args} placeholder';
    const wf = await h.addWorkflow([agentStep('a', { effort: 'low' })], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /\{model_args\} placeholder/);
    assert.equal(h.executor.steps.length, 0);
  });
});

describe('engine transitions', () => {
  test('OUTCOME selects the matching edge and the next prompt sees the previous step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('review'), agentStep('merge'), agentStep('fix')],
      [edge('review', 'merge', 'approved'), edge('review', 'fix', 'changes')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    const firstPrompt = await readFile(path.join(h.store.stepDir(run.id, 0), 'prompt.md'), 'utf8');
    assert.match(firstPrompt, /OUTCOME: <label>` where <label> is exactly one of: approved, changes/);

    const dir0 = await h.finishCurrent(run.id, 0, 'Two issues found.\n**OUTCOME:** Changes');
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const rec = r.history[0];
    assert.equal(rec.status, 'succeeded');
    assert.equal(rec.exitCode, 0);
    assert.equal(rec.outcome, 'Changes');
    assert.equal(rec.lastMessage, 'Two issues found.\n**OUTCOME:** Changes');
    assert.deepEqual(rec.varsOut, {});
    assert.ok(rec.finishedAt);
    assert.equal(await readFile(path.join(dir0, 'last.md'), 'utf8'), rec.lastMessage);

    // Finish processing and the next dispatch happen in the same tick.
    assert.equal(r.history.length, 2);
    assert.equal(r.history[1].stepId, 'fix');
    assert.equal(r.history[1].status, 'running');
    const prompt = await readFile(path.join(h.store.stepDir(run.id, 1), 'prompt.md'), 'utf8');
    assert.match(prompt, /# Previous step\n\nStep: REVIEW\nOutcome: Changes\n\nLast message:\n\nTwo issues found\./);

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
      [edge('a', 'b'), edge('a', 'recover', 'error')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 2, 'crashed');
    await h.engine.tick();
    let r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].exitCode, 2);
    assert.equal(r.history[1].stepId, 'recover');

    await h.finishCurrent(run.id, 1);
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'agent exited 1');
    assert.equal(r.history[1].status, 'failed');
    assert.equal(r.history[1].lastMessage, undefined);
  });

  test('an unmatched outcome without a wildcard fails the run', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('a'), agentStep('b'), agentStep('c')],
      [edge('a', 'b', 'yes'), edge('a', 'c', 'no')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'OUTCOME: maybe');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'no edge for outcome maybe');
    assert.equal(r.history[0].status, 'succeeded');
    assert.equal(r.pendingStepId, null);
  });

  test('VARS merge into run.vars, reach later steps as env and prompt, and cwd overrides the directory', async () => {
    const h = await harness();
    const worktree = path.join(h.root, 'worktree');
    await mkdir(path.join(worktree, 'sub'), { recursive: true });
    const wf = await h.addWorkflow(
      [agentStep('setup'), agentStep('work', { agent: 'codex' }), agentStep('more')],
      [edge('setup', 'work'), edge('work', 'more')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, `done\nVARS: {"cwd": "${worktree}", "branch": "feat/x", "pr-number": 42}`);
    await h.engine.tick();

    let r = await h.getRun(run.id);
    assert.deepEqual(r.history[0].varsOut, { cwd: worktree, branch: 'feat/x', 'pr-number': '42' });
    assert.deepEqual(r.vars, { cwd: worktree, branch: 'feat/x', 'pr-number': '42' });

    const call = h.executor.steps[1];
    assert.equal(call.cwd, worktree);
    assert.equal(call.windowName, 'step-1');
    assert.equal(call.env?.WF_CWD, worktree);
    assert.equal(call.env?.WF_STEP_INDEX, '1');
    assert.equal(call.env?.WF_VAR_CWD, worktree);
    assert.equal(call.env?.WF_VAR_BRANCH, 'feat/x');
    assert.equal(call.env?.WF_VAR_PR_NUMBER, '42');
    assert.deepEqual(JSON.parse(call.env!.WF_VARS_JSON), r.vars);
    assert.equal(h.agents.adapters.codex.commands[0].cwd, worktree);

    const prompt = await readFile(path.join(h.store.stepDir(run.id, 1), 'prompt.md'), 'utf8');
    assert.match(prompt, new RegExp(`Working directory: ${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(prompt, /# Variables\n\ncwd: .*\nbranch: feat\/x\npr-number: 42/);
    assert.ok(!prompt.includes('do setup'), 'run dispatch and other steps stay out');

    // Later VARS override earlier keys; a relative cwd resolves against the emitting step's cwd.
    await h.finishCurrent(run.id, 0, 'VARS: {"branch": "feat/y", "cwd": "sub"}');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.deepEqual(r.vars, { cwd: path.join(worktree, 'sub'), branch: 'feat/y', 'pr-number': '42' });
    assert.equal(h.executor.steps[2].cwd, path.join(worktree, 'sub'));
  });

  test('a cwd var pointing at a missing directory fails the run with a clear error', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"cwd": "/definitely/not/here"}');
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'working directory does not exist: /definitely/not/here');
    assert.equal(r.history.length, 1);
    assert.equal(h.executor.steps.length, 1);
  });

  test('re-entering the initial step repeats the run dispatch', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [agentStep('impl'), agentStep('review')],
      [edge('impl', 'review'), edge('review', 'impl', 'changes'), edge('review', 'impl', 'unused'), edge('review', 'impl', '*')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: 'Add login' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'implemented');
    await h.engine.tick();
    const reviewPrompt = await readFile(path.join(h.store.stepDir(run.id, 1), 'prompt.md'), 'utf8');
    assert.ok(!reviewPrompt.includes('Add login'));
    await h.finishCurrent(run.id, 0, 'OUTCOME: changes');
    await h.engine.tick();
    const again = await readFile(path.join(h.store.stepDir(run.id, 2), 'prompt.md'), 'utf8');
    assert.match(again, /do impl\n\nAdd login/);
    assert.match(again, /Step: REVIEW\nOutcome: changes/);
  });
});

describe('engine pause, resume, cancel', () => {
  test('pause takes effect at the step boundary and resume dispatches the pending step', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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

  test('pause before the first dispatch, and resume clearing a pending request', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b')], [edge('a', 'b')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    assert.ok(h.executor.sessions.has(run.tmuxSession));

    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.equal(r.pendingStepId, null);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].error, 'cancelled');
    assert.ok(r.history[0].finishedAt);
    assert.deepEqual(h.executor.killed, [run.tmuxSession]);
    assert.ok(!h.executor.sessions.has(run.tmuxSession));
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
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.pause(run.id);
    await h.engine.tick();
    const r = await h.engine.cancel(run.id);
    assert.equal(r.status, 'cancelled');
    assert.equal(r.pauseRequested, false);
    await rejectsWithStatus(h.engine.pause('missing'), 404);
    await rejectsWithStatus(h.engine.resume('missing'), 404);
    await rejectsWithStatus(h.engine.cancel('missing'), 404);
    await rejectsWithStatus(h.engine.stepLog('missing', 0), 404);
  });
});

describe('engine script steps and limits', () => {
  test('script steps bypass the allocator and report through their log', async () => {
    const h = await harness();
    const wf = await h.addWorkflow(
      [scriptStep('check', 'npm test\necho "OUTCOME: green"'), agentStep('ship'), agentStep('fix')],
      [edge('check', 'ship', 'green'), edge('check', 'fix', 'red')],
    );
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: 'ignored by scripts' });
    await h.engine.tick();

    let r = await h.getRun(run.id);
    const rec = r.history[0];
    assert.equal(rec.agent, 'codex');
    assert.equal(rec.preferredAgent, 'codex');
    assert.equal(rec.allocationReason, 'script');
    assert.equal(h.allocator.requests.length, 0);
    assert.equal(h.allocator.recorded.length, 0);
    assert.equal(h.agents.adapters.codex.commands.length, 0);
    assert.equal(h.scripts.calls.length, 1);
    assert.equal(h.scripts.calls[0].source, 'npm test\necho "OUTCOME: green"');
    const stepDir = h.store.stepDir(run.id, 0);
    assert.equal(h.scripts.calls[0].inv.promptFile, path.join(stepDir, 'prompt.md'));
    assert.ok(!existsSync(path.join(stepDir, 'prompt.md')), 'no prompt for scripts');
    assert.match(h.executor.steps[0].command, /script\.sh/);
    assert.equal(h.executor.steps[0].env?.WF_RUN_ID, run.id);

    await h.finishCurrent(run.id, 0, '12 passing\nOUTCOME: green\nVARS: {"tests": 12}\n');
    await h.engine.tick();
    r = await h.getRun(run.id);
    assert.equal(r.history[0].outcome, 'green');
    assert.equal(r.history[0].lastMessage, '12 passing\nOUTCOME: green\nVARS: {"tests": 12}');
    assert.deepEqual(r.vars, { tests: '12' });
    assert.equal(await readFile(path.join(stepDir, 'last.md'), 'utf8'), r.history[0].lastMessage);
    assert.equal(r.history[1].stepId, 'ship');
    assert.equal(h.allocator.requests.length, 1);
  });

  test('a run that would exceed maxStepsPerRun fails with "step limit reached"', async () => {
    const h = await harness({ maxStepsPerRun: 2 });
    const wf = await h.addWorkflow([agentStep('loop')], [edge('loop', 'loop')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await h.finishCurrent(run.id, 0, 'VARS: {"k": "v"}');

    // Simulate a server restart: a new engine over the same store, tmux and files.
    const restarted = createEngine(h.deps);
    await restarted.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'succeeded');
    assert.deepEqual(r.vars, { k: 'v' });
    assert.equal(r.history[1].stepId, 'b');
    assert.equal(r.history[1].status, 'running');
  });

  test('after a restart a running step with no exit file and a dead session fails with 137', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('c')], [edge('a', 'b')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();

    // Session still alive: still running.
    const restarted = createEngine(h.deps);
    await restarted.tick();
    assert.equal((await h.getRun(run.id)).history[0].status, 'running');

    h.executor.sessions.clear(); // tmux server died with the machine
    await restarted.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].status, 'failed');
    assert.equal(r.history[0].exitCode, 137);
    assert.match(r.history[0].error ?? '', /tmux session ended/);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'agent exited 137');
  });

  test('a dead session with no exit file follows the error edge when present', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a'), agentStep('b'), agentStep('rescue')], [edge('a', 'b'), edge('a', 'rescue', 'error')]);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    h.executor.sessions.clear();
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.history[0].exitCode, 137);
    assert.equal(r.history[1].stepId, 'rescue');
    assert.ok(h.executor.sessions.has(run.tmuxSession), 'session recreated for the next step');
  });

  test('one bad run is failed with its error and the others still advance', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const bad = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    const good = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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
    const bad = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    const good = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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

  test('runStep failure marks the step and run failed', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    h.executor.failRunStep = 'tmux exploded';
    await h.engine.tick();
    const r = await h.getRun(run.id);
    assert.equal(r.status, 'failed');
    assert.equal(r.history[0].status, 'failed');
    assert.match(r.error ?? '', /could not start step: tmux exploded/);
  });

  test('concurrent ticks do not dispatch the same step twice', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await Promise.all([h.engine.tick(), h.engine.tick(), h.engine.tick()]);
    assert.equal(h.executor.steps.length, 1);
    const tick = h.engine.tick;
    await tick(); // unbound call, as with setInterval(engine.tick)
    assert.equal(h.executor.steps.length, 1);
  });
});

describe('engine logs and attach', () => {
  test('stepLog returns the tail of log.txt', async () => {
    const h = await harness();
    const wf = await h.addWorkflow([agentStep('a')], []);
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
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
    const run = await h.engine.start({ workflowId: wf.id, contextId: 'ctx1', initialDispatch: '' });
    await h.engine.tick();
    await writeFile(path.join(h.store.stepDir(run.id, 0), 'log.txt'), 'ééé');
    assert.equal(await h.engine.stepLog(run.id, 0, 3), 'é');
  });

  test('attachCommand targets the run session', async () => {
    const h = await harness();
    assert.equal(h.engine.attachCommand('abc'), 'tmux attach -t wf-abc');
  });
});
