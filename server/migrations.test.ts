import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Artifact, Run, StepRecord, Workflow } from '../shared/types';
import { resolveStep, variableDefaults } from '../shared/variables';
import { migrateRun, migrateWorkflow } from './migrations';

let tmp: string;
let artifactsDir: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-migrations-'));
  artifactsDir = path.join(tmp, 'runs', 'r1', 'artifacts');
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const T = (minute: number) => `2026-10-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

// ---------------------------------------------------------------------------
// v1 fixtures, exactly as the v1 engine wrote them
// ---------------------------------------------------------------------------

function v1Workflow() {
  return {
    id: 'w1',
    name: 'Plan, review, check',
    version: 7,
    initialStepId: 'plan',
    steps: [
      { id: 'plan', name: 'Plan', kind: 'agent', agent: 'claude', model: 'opus', effort: 'max', dispatch: 'Plan it', script: '', position: { x: 0, y: 0 } },
      { id: 'review', name: 'Review & Fix: API v2!', kind: 'agent', agent: 'claude', dispatch: 'Review', script: '', position: { x: 200, y: 0 } },
      { id: 'check', name: 'Check', kind: 'script', agent: 'codex', dispatch: '', script: 'npm test', position: { x: 400, y: 0 } },
    ],
    edges: [
      { id: 'e1', from: 'plan', to: 'review', outcome: '' },
      { id: 'e2', from: 'review', to: 'plan', outcome: 'needs_work' },
      { id: 'e3', from: 'review', to: 'check', outcome: ' Approved ' },
      { id: 'e4', from: 'review', to: 'plan', outcome: '*' },
      { id: 'e5', from: 'check', to: 'review', outcome: 'Error' },
      { id: 'e6', from: 'review', to: 'plan', outcome: 'NEEDS_WORK' },
    ],
    createdAt: T(0),
    updatedAt: T(1),
  };
}

const MSG0 = 'Plan written, café ready.\nVARS: {"cwd": "/repo/.worktrees/dark", "ticket": "T-7"}';
const MSG1 = 'Needs work.\nOUTCOME: needs_work';

function v1Run() {
  return {
    id: 'r1',
    workflowId: 'w1',
    workflow: v1Workflow(),
    contextId: 'c1',
    context: { id: 'c1', name: 'Repo', cwd: '/repo', text: 'Notes', createdAt: T(0), updatedAt: T(0) },
    initialDispatch: 'Add dark mode',
    status: 'running',
    vars: { cwd: '/repo/.worktrees/dark', ticket: 'T-7' },
    pendingStepId: null,
    pauseRequested: false,
    history: [
      {
        index: 0,
        stepId: 'plan',
        stepName: 'Plan',
        preferredAgent: 'claude',
        agent: 'claude',
        allocationReason: 'preferred agent claude has quota',
        model: 'opus',
        effort: 'max',
        startedAt: T(2),
        finishedAt: T(3),
        exitCode: 0,
        status: 'succeeded',
        lastMessage: MSG0,
        varsOut: { cwd: '/repo/.worktrees/dark', ticket: 'T-7' },
      },
      {
        index: 1,
        stepId: 'review',
        stepName: 'Review & Fix: API v2!',
        preferredAgent: 'claude',
        agent: 'codex',
        allocationReason: 'claude over quota, using fallback codex',
        startedAt: T(4),
        finishedAt: T(5),
        exitCode: 0,
        status: 'succeeded',
        outcome: 'needs_work',
        lastMessage: MSG1,
        varsOut: {},
      },
      {
        index: 2,
        stepId: 'check',
        stepName: 'Check',
        preferredAgent: 'codex',
        agent: 'codex',
        allocationReason: 'script',
        startedAt: T(6),
        status: 'running',
      },
    ],
    tmuxSession: 'wf-r1',
    createdAt: T(0),
    updatedAt: T(6),
  };
}

// ---------------------------------------------------------------------------

describe('migrateWorkflow', () => {
  it('turns v1 edge outcomes into rules (reserved labels trimmed, case-insensitive)', () => {
    const raw = v1Workflow();
    const before = structuredClone(raw);
    const wf = migrateWorkflow(raw);

    assert.deepEqual(wf.edges, [
      { id: 'e1', from: 'plan', to: 'review', rule: { kind: 'always' } },
      { id: 'e2', from: 'review', to: 'plan', rule: { kind: 'outcome', label: 'needs_work' } },
      { id: 'e3', from: 'review', to: 'check', rule: { kind: 'outcome', label: 'Approved' } },
      { id: 'e4', from: 'review', to: 'plan', rule: { kind: 'fallback' } },
      { id: 'e5', from: 'check', to: 'review', rule: { kind: 'error' } },
      { id: 'e6', from: 'review', to: 'plan', rule: { kind: 'outcome', label: 'NEEDS_WORK' } },
    ]);
    // Everything else is untouched apart from the added variables and the steps' models, and the
    // input is not mutated.
    const { edges: _e, steps: _s, ...rest } = wf;
    const { edges: _b, steps: _t, ...restBefore } = before;
    assert.deepEqual(rest, { ...restBefore, variables: [] });
    assert.deepEqual(raw, before);
  });

  it('gives a workflow without variables an empty list, right after initialStepId', () => {
    const v2 = JSON.parse(JSON.stringify(migrateWorkflow(v1Workflow()))) as Record<string, unknown>;
    delete v2.variables;
    const wf = migrateWorkflow(v2);
    assert.notEqual(wf, v2);
    assert.deepEqual(wf.variables, []);
    assert.deepEqual(Object.keys(wf).slice(3, 5), ['initialStepId', 'variables']);
    assert.equal('variables' in v2, false, 'input not mutated');
  });

  it('returns a workflow already in the new shape as the same object', () => {
    const wf = migrateWorkflow(v1Workflow());
    const roundTripped = JSON.parse(JSON.stringify(wf)) as Workflow;
    assert.equal(migrateWorkflow(roundTripped), roundTripped);

    const noEdges = { ...roundTripped, edges: [] };
    assert.equal(migrateWorkflow(noEdges), noEdges);

    const withVariables = { ...roundTripped, variables: [{ name: 'effort', type: 'effort', default: 'high' }] };
    assert.equal(migrateWorkflow(withVariables), withVariables);
  });

  it('converts only the edges still in the v1 shape', () => {
    const current = { id: 'e1', from: 'a', to: 'b', rule: { kind: 'outcome', label: 'ok' } };
    const wf = migrateWorkflow({ ...v1Workflow(), edges: [current, { id: 'e2', from: 'a', to: 'c', outcome: 'error' }] });
    assert.equal(wf.edges[0], current);
    assert.deepEqual(wf.edges[1], { id: 'e2', from: 'a', to: 'c', rule: { kind: 'error' } });
  });

  it('rejects non-objects', () => {
    for (const bad of [null, [], 'x', 3]) {
      assert.throws(() => migrateWorkflow(bad), /not a JSON object/);
    }
  });
});

describe('migrateRun', () => {
  it('migrates a v1 run fixture', async () => {
    const raw = v1Run();
    const before = structuredClone(raw);
    const run = await migrateRun(raw, artifactsDir);

    const vars = { cwd: '/repo/.worktrees/dark', ticket: 'T-7' };
    const art0: Artifact = {
      name: '0-plan.md',
      producedBy: { stepIndex: 0, stepName: 'Plan' },
      createdAt: T(3),
      bytes: Buffer.byteLength(MSG0, 'utf8'),
    };
    const art1: Artifact = {
      name: '1-review-fix-api-v2.md',
      producedBy: { stepIndex: 1, stepName: 'Review & Fix: API v2!' },
      createdAt: T(5),
      bytes: Buffer.byteLength(MSG1, 'utf8'),
    };
    assert.notEqual(art0.bytes, MSG0.length, 'bytes counts UTF-8 bytes, not characters');

    const history: StepRecord[] = [
      {
        index: 0,
        stepId: 'plan',
        stepName: 'Plan',
        kind: 'agent',
        runner: {
          assignmentId: 'legacy',
          harness: 'claude',
          kind: 'claude',
          account: 'claude-work',
          model: 'opus',
          harnessModel: 'opus',
          effort: 'max',
          driver: 'batch',
          reason: 'preferred agent claude has quota',
        },
        context: { vars, artifacts: [] },
        protocol: { outcomes: [], outcomeRequired: false, artifactsDir },
        startedAt: T(2),
        finishedAt: T(3),
        exitCode: 0,
        status: 'succeeded',
        report: { vars },
        messageArtifact: '0-plan.md',
        artifactsOut: [],
      },
      {
        index: 1,
        stepId: 'review',
        stepName: 'Review & Fix: API v2!',
        kind: 'agent',
        runner: {
          assignmentId: 'legacy',
          harness: 'codex',
          kind: 'codex',
          account: 'chatgpt',
          model: 'gpt-6-astra',
          harnessModel: 'gpt-6-astra',
          driver: 'batch',
          reason: 'claude over quota, using fallback codex',
        },
        context: { vars, artifacts: [art0] },
        // v1 prompts listed outcome labels once, case-insensitively.
        protocol: { outcomes: ['needs_work', 'Approved'], outcomeRequired: true, artifactsDir },
        startedAt: T(4),
        finishedAt: T(5),
        exitCode: 0,
        status: 'succeeded',
        report: { outcome: 'needs_work', vars: {} },
        messageArtifact: '1-review-fix-api-v2.md',
        artifactsOut: [],
      },
      {
        index: 2,
        stepId: 'check',
        stepName: 'Check',
        kind: 'script',
        context: { vars, artifacts: [art0, art1] },
        protocol: { outcomes: [], outcomeRequired: false, artifactsDir },
        startedAt: T(6),
        status: 'running',
        artifactsOut: [],
      },
    ];
    const expected: Run = {
      id: 'r1',
      workflowId: 'w1',
      workflow: migrateWorkflow(v1Workflow()),
      contextId: 'c1',
      context: before.context,
      request: 'Add dark mode',
      variables: {},
      current: { vars, artifacts: [art0, art1] },
      status: 'running',
      pending: [],
      joins: {},
      pauseRequested: false,
      history,
      requests: [],
      createdAt: T(0),
      updatedAt: T(6),
    };
    assert.deepEqual(run, expected);
    assert.deepEqual(Object.keys(run).slice(0, 8), ['id', 'workflowId', 'workflow', 'contextId', 'context', 'request', 'variables', 'current']);

    // Message artifacts are on disk with the exact message, and nothing else is.
    assert.deepEqual((await readdir(artifactsDir)).sort(), ['0-plan.md', '1-review-fix-api-v2.md']);
    assert.equal(await readFile(path.join(artifactsDir, '0-plan.md'), 'utf8'), MSG0);
    assert.equal(await readFile(path.join(artifactsDir, '1-review-fix-api-v2.md'), 'utf8'), MSG1);

    // The input is not mutated, and record contexts do not alias the live context.
    assert.deepEqual(raw, before);
    run.current.artifacts.push({ ...art0, name: 'later.md' });
    run.current.vars.extra = 'x';
    assert.deepEqual(run.history[2].context, { vars, artifacts: [art0, art1] });
  });

  it('seeds vars.cwd from context.cwd when the v1 run had none or a blank one', async () => {
    const noVars = { ...v1Run(), history: [] } as Record<string, unknown>;
    delete noVars.vars;
    assert.deepEqual((await migrateRun(noVars, artifactsDir)).current, { vars: { cwd: '/repo' }, artifacts: [] });

    const blank = { ...v1Run(), history: [], vars: { cwd: '', ticket: 'T-7' } };
    const run = await migrateRun(blank, artifactsDir);
    assert.deepEqual(run.current, { vars: { cwd: '/repo', ticket: 'T-7' }, artifacts: [] });
    assert.deepEqual(Object.keys(run.current.vars), ['cwd', 'ticket'], 'cwd listed first');

    const noDispatch = { ...v1Run(), history: [] } as Record<string, unknown>;
    delete noDispatch.initialDispatch;
    assert.equal((await migrateRun(noDispatch, artifactsDir)).request, '');
    assert.equal(existsSync(artifactsDir), false, 'no message, no directory');
  });

  it('records of steps missing from the snapshot, unfinished or cancelled get no report or message', async () => {
    const raw = {
      ...v1Run(),
      history: [
        { index: 0, stepId: 'gone', stepName: 'Old script', preferredAgent: 'codex', agent: 'codex', allocationReason: 'script', startedAt: T(2), finishedAt: T(3), status: 'failed', error: 'cancelled' },
        { index: 1, stepId: 'gone2', stepName: '', preferredAgent: 'claude', agent: 'claude', allocationReason: 'preferred', startedAt: T(4), status: 'failed', exitCode: 1, lastMessage: '' },
      ],
    };
    const run = await migrateRun(raw, artifactsDir);
    const [a, b] = run.history;
    assert.equal(a.kind, 'script', 'v1 script records are recognised by their allocation reason');
    assert.equal(a.report, undefined);
    assert.equal(a.messageArtifact, undefined);
    assert.equal(a.error, 'cancelled');
    assert.deepEqual(a.protocol, { outcomes: [], outcomeRequired: false, artifactsDir });

    assert.equal(b.kind, 'agent');
    // An empty message is still a message; a name that slugs to nothing keeps its index.
    assert.equal(b.messageArtifact, '1-.md');
    assert.equal(await readFile(path.join(artifactsDir, '1-.md'), 'utf8'), '');
    assert.deepEqual(run.current.artifacts.map((x) => [x.name, x.bytes, x.createdAt]), [['1-.md', 0, T(4)]]);
  });

  it('returns a run already in the new shape as the same object and writes nothing', async () => {
    const migrated = await migrateRun(v1Run(), path.join(tmp, 'first'));
    const roundTripped = JSON.parse(JSON.stringify(migrated)) as Run;
    assert.equal(await migrateRun(roundTripped, artifactsDir), roundTripped);
    assert.equal(existsSync(artifactsDir), false);

    const fresh: Run = { ...roundTripped, history: [], current: { vars: { cwd: '/repo' }, artifacts: [] } };
    assert.equal(await migrateRun(fresh, artifactsDir), fresh);
  });

  it('addresses a run with no parent\'s requests to "caller" to the person; a child run and a current run are untouched', async () => {
    const current = JSON.parse(JSON.stringify(await migrateRun(v1Run(), path.join(tmp, 'first')))) as Run;
    const ask = { id: 'q1', runId: current.id, stepIndex: 0, stepName: 'Plan', title: 'Ship it?', options: ['yes'], status: 'open' as const, createdAt: T(9) };
    const old = { ...current, status: 'waiting' as const, requests: [{ ...ask, to: 'caller' }, { ...ask, id: 'q2', to: 'user' }] };
    const before = structuredClone(old);
    const run = await migrateRun(old, artifactsDir);
    assert.deepEqual(run.requests.map((r) => [r.id, r.to]), [['q1', 'user'], ['q2', 'user']]);
    assert.deepEqual(old, before, 'input not mutated');
    assert.equal(await migrateRun(run, artifactsDir), run, 'a migrated run is the same object');

    const child = { ...old, parent: { runId: 'p', callId: 'c', tool: 't', chain: ['wf'] } };
    assert.equal(await migrateRun(child, artifactsDir), child);
    const plain = { ...current, requests: [{ ...ask, to: 'user' }] };
    assert.equal(await migrateRun(plain, artifactsDir), plain);
  });

  it('migrates a new-shape run whose workflow snapshot still has v1 edges', async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const mixed = { ...migrated, workflow: v1Workflow() };
    const run = await migrateRun(mixed, artifactsDir);
    assert.notEqual(run, mixed);
    assert.deepEqual(run, migrated);
  });

  it('gives a v2 run without variables an empty map, and its snapshot an empty list', async () => {
    const v2 = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Record<string, unknown>;
    delete v2.variables;
    delete (v2.workflow as Record<string, unknown>).variables;
    const run = await migrateRun(v2, artifactsDir);
    assert.notEqual(run, v2);
    assert.deepEqual(run.variables, {});
    assert.deepEqual(run.workflow.variables, []);
    assert.deepEqual(Object.keys(run).slice(5, 8), ['request', 'variables', 'current']);
  });

  /** A run as round 9 saved it: the single pending pointer instead of the pending list. */
  async function round9Run(pointer: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Record<string, unknown>;
    const { pending: _pending, joins: _joins, ...rest } = run;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      out[k] = v;
      if (k === 'status') Object.assign(out, { pendingStepId: null, pendingAnswer: null }, pointer);
    }
    return out;
  }

  it('turns a round-9 pending step with an answer into one pending entry, and leaves its records alone', async () => {
    const old = await round9Run({ pendingStepId: 'review', pendingAnswer: 'q1' });
    const before = structuredClone(old);
    const run = await migrateRun(old, artifactsDir);
    assert.notEqual(run, old);
    assert.deepEqual(old, before, 'input not mutated');
    assert.deepEqual(run.pending, [{ stepId: 'review', answer: 'q1' }]);
    assert.deepEqual(run.joins, {});
    for (const key of ['pendingStepId', 'pendingAnswer', 'pendingRetry']) assert.equal(key in run, false, key);
    assert.equal(run.history, old.history, 'records are not touched');
    const keys = Object.keys(run);
    assert.deepEqual(keys.slice(keys.indexOf('status'), keys.indexOf('status') + 3), ['status', 'pending', 'joins']);
    // Already migrated: the same object.
    assert.equal(await migrateRun(run, artifactsDir), run);
  });

  it('turns a round-9 capacity retry into a pending entry that carries it', async () => {
    const retry = { stepIndex: 0, attempt: 1, maxAttempts: 3, notBefore: T(9) };
    const run = await migrateRun(await round9Run({ pendingStepId: 'plan', pendingRetry: retry }), artifactsDir);
    assert.deepEqual(run.pending, [{ stepId: 'plan', retry }]);
  });

  it('passes a run with fresh and wait attempts, saved lookups and quota failures through as it is', async () => {
    const run = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const recovering: Run = {
      ...run,
      history: [
        { ...run.history[0], status: 'failed', failure: { kind: 'usage_limit', message: 'limit', resetAt: T(9) } },
        { ...run.history[1], retry: { kind: 'fresh', of: 0, resumed: false } },
      ],
      pending: [
        { stepId: 'plan', retry: { kind: 'wait', stepIndex: 0 }, selection: { kind: 'waiting', notBefore: T(9), reason: 'wait for claude-work' } },
        { stepId: 'review', selection: { kind: 'asking', request: { key: 'run/2', model: 'opus', blocked: [{ account: 'claude-work', until: T(9) }] } } },
      ],
    };
    const before = structuredClone(recovering);
    assert.equal(await migrateRun(recovering, artifactsDir), recovering);
    assert.deepEqual(recovering, before);
  });

  it('gives an ended round-9 run (no pending step) an empty pending list', async () => {
    const run = await migrateRun(await round9Run({ status: 'done' }), artifactsDir);
    assert.deepEqual(run.pending, []);
    assert.deepEqual(run.joins, {});
  });

  it('a split or join record is not legacy and keeps its kind', async () => {
    const run = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const gatewayRun: Run = {
      ...run,
      history: [...run.history, { ...run.history[0], index: 2, kind: 'split' }, { ...run.history[0], index: 3, kind: 'join', joined: [0, 1] }],
    };
    assert.equal(await migrateRun(gatewayRun, artifactsDir), gatewayRun);
  });

  it('gives a round-4 run no requests and the new pending shape, with no pendingAnswer key', async () => {
    const round4 = await round9Run({ pendingStepId: 'plan' });
    delete round4.requests;
    delete round4.pendingAnswer;
    const run = await migrateRun(round4, artifactsDir);
    assert.deepEqual(run.requests, []);
    assert.deepEqual(run.pending, [{ stepId: 'plan' }]);
    assert.equal('pendingAnswer' in run, false);
    assert.ok(run.history.every((rec) => !('driver' in rec)), 'driver stays absent when unknown');
    const keys = Object.keys(run);
    assert.deepEqual(keys.slice(keys.indexOf('history'), keys.indexOf('history') + 2), ['history', 'requests']);
  });

  it('rejects non-objects', async () => {
    for (const bad of [null, [], 'x']) {
      await assert.rejects(migrateRun(bad, artifactsDir), /not a JSON object/);
    }
  });
});

// ---------------------------------------------------------------------------
// Round 7: a step names a model; a record keeps the runner the broker assigned
// ---------------------------------------------------------------------------

describe('round 7: models instead of agents', () => {
  /** A workflow as round 6 saved it: v2 edges and variables, steps that name an agent. */
  function round6Workflow() {
    return {
      id: 'w6',
      name: 'Plan and build',
      version: 12,
      initialStepId: 'plan',
      variables: [
        { name: 'planning_agent', type: 'agent', default: 'claude', description: 'Who plans' },
        { name: 'planning_model', type: 'model', default: 'fable' },
        { name: 'reviewer', type: 'agent', default: 'codex' },
        { name: 'odd', type: 'agent', default: 'gemini' },
        { name: 'planning_effort', type: 'effort', default: 'xhigh' },
      ],
      steps: [
        {
          id: 'plan',
          name: 'Plan',
          kind: 'agent',
          agent: 'claude',
          model: 'fable',
          effort: 'xhigh',
          dispatch: 'Plan it',
          script: '',
          bindings: { effort: 'planning_effort', agent: 'planning_agent', model: 'planning_model' },
          position: { x: 0, y: 0 },
        },
        { id: 'design', name: 'Design', kind: 'agent', agent: 'claude', driver: 'interactive', dispatch: 'Draw it', script: '', position: { x: 100, y: 0 } },
        { id: 'build', name: 'Build', kind: 'agent', agent: 'codex', dispatch: 'Build it', script: '', position: { x: 200, y: 0 } },
        { id: 'review', name: 'Review', kind: 'agent', agent: 'codex', driver: 'batch', dispatch: 'Review', script: '', bindings: { agent: 'reviewer' }, position: { x: 300, y: 0 } },
        { id: 'check', name: 'Check', kind: 'script', agent: 'claude', dispatch: '', script: 'npm test', position: { x: 400, y: 0 } },
      ],
      edges: [{ id: 'e1', from: 'plan', to: 'design', rule: { kind: 'always' } }],
      createdAt: T(0),
      updatedAt: T(1),
    };
  }

  const stepOf = (wf: Workflow, id: string) => wf.steps.find((s) => s.id === id)!;

  it('an old claude step without a model now names opus; an old codex step names gpt-6-astra', () => {
    const raw = round6Workflow();
    const before = structuredClone(raw);
    const wf = migrateWorkflow(raw);

    assert.deepEqual(stepOf(wf, 'design').model, 'opus');
    assert.deepEqual(stepOf(wf, 'build'), {
      id: 'build',
      name: 'Build',
      kind: 'agent',
      model: 'gpt-6-astra',
      dispatch: 'Build it',
      script: '',
      position: { x: 200, y: 0 },
    });
    assert.deepEqual(Object.keys(stepOf(wf, 'build')).slice(0, 4), ['id', 'name', 'kind', 'model'], 'the model takes the place of the agent');
    // A step that named a model keeps it; a script step maps like any other.
    assert.equal(stepOf(wf, 'plan').model, 'fable');
    assert.equal(stepOf(wf, 'check').model, 'opus');
    for (const step of wf.steps) assert.ok(!('agent' in step) && !('driver' in step), step.id);

    assert.equal(wf.version, 12, 'a migration is not a save');
    assert.deepEqual(raw, before, 'input not mutated');
  });

  it('an old step of an unknown agent keeps a blank model for validation to report', () => {
    const wf = migrateWorkflow({
      ...round6Workflow(),
      steps: [
        { id: 'a', name: 'A', kind: 'agent', agent: 'gemini', dispatch: 'Go', script: '', position: { x: 0, y: 0 } },
        { id: 'b', name: 'B', kind: 'agent', agent: 'gemini', model: 'gemini-3', dispatch: 'Go', script: '', position: { x: 0, y: 0 } },
        { id: 'c', name: 'C', kind: 'agent', agent: 'constructor', model: ' ', dispatch: 'Go', script: '', position: { x: 0, y: 0 } },
      ],
    });
    assert.deepEqual(wf.steps.map((s) => s.model), ['', 'gemini-3', '']);
  });

  it('an old interactive claude step now needs interactive', () => {
    const wf = migrateWorkflow(round6Workflow());
    assert.deepEqual(stepOf(wf, 'design').needs, ['interactive']);
    assert.ok(!('needs' in stepOf(wf, 'review')), 'a batch driver needs nothing');

    const merged = migrateWorkflow({
      ...round6Workflow(),
      steps: [
        { id: 'a', name: 'A', kind: 'agent', agent: 'claude', driver: 'interactive', needs: ['skill:x'], dispatch: 'Go', script: '', position: { x: 0, y: 0 } },
        { id: 'b', name: 'B', kind: 'agent', agent: 'claude', driver: 'interactive', needs: ['interactive'], dispatch: 'Go', script: '', position: { x: 0, y: 0 } },
      ],
    });
    assert.deepEqual(merged.steps.map((s) => s.needs), [['skill:x', 'interactive'], ['interactive']]);
  });

  it('an old agent variable becomes a model variable with the mapped default and its bindings follow', () => {
    const wf = migrateWorkflow(round6Workflow());
    // reviewer is still bound (by review); planning_agent and odd are not (see the next test).
    assert.deepEqual(wf.variables, [
      { name: 'planning_model', type: 'model', default: 'fable' },
      { name: 'reviewer', type: 'model', default: 'gpt-6-astra' },
      { name: 'planning_effort', type: 'effort', default: 'xhigh' },
    ]);
    const bound = migrateWorkflow({
      ...round6Workflow(),
      steps: [
        ...round6Workflow().steps,
        { id: 'odd', name: 'Odd', kind: 'agent', agent: 'codex', dispatch: 'Go', script: '', bindings: { agent: 'odd' }, position: { x: 0, y: 0 } },
      ],
    });
    // An unknown agent default maps to '', and then takes the model the bound step's literal agent runs.
    assert.deepEqual(bound.variables.find((v) => v.name === 'odd'), { name: 'odd', type: 'model', default: 'gpt-6-astra' });
    // A step that binds its model already drops the agent binding; otherwise the model takes it.
    assert.deepEqual(stepOf(wf, 'plan').bindings, { effort: 'planning_effort', model: 'planning_model' });
    assert.deepEqual(stepOf(wf, 'review').bindings, { model: 'reviewer' });
  });

  it('an old agent variable that no step binds any more is dropped, in workflows and in run start values', async () => {
    const raw = round6Workflow();
    const wf = migrateWorkflow(raw);
    // plan bound its model already, so its agent binding was dropped; nothing binds odd at all.
    assert.deepEqual(wf.variables.map((v) => v.name), ['planning_model', 'reviewer', 'planning_effort']);
    assert.ok(wf.steps.every((step) => !Object.values(step.bindings ?? {}).includes('planning_agent')));
    assert.equal(raw.variables.length, 5, 'input not mutated');
    const fresh = JSON.parse(JSON.stringify(wf)) as Workflow;
    assert.equal(migrateWorkflow(fresh), fresh, 'migrated once');

    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const recordVars = { ...migrated.history[0].context.vars, planning_agent: 'claude' };
    const run = await migrateRun(
      {
        ...migrated,
        workflow: raw,
        variables: { planning_agent: 'claude', planning_model: 'fable', reviewer: 'codex', odd: 'gemini', planning_effort: 'xhigh' },
        current: { ...migrated.current, vars: { ...migrated.current.vars, planning_agent: 'claude', odd: 'gemini' } },
        history: [{ ...migrated.history[0], context: { ...migrated.history[0].context, vars: recordVars } }],
      },
      artifactsDir,
    );
    assert.deepEqual(run.workflow.variables.map((v) => v.name), ['planning_model', 'reviewer', 'planning_effort']);
    assert.deepEqual(run.variables, { planning_model: 'fable', reviewer: 'gpt-6-astra', planning_effort: 'xhigh' });
    assert.deepEqual(run.current.vars, migrated.current.vars);
    // A record's context stays as history.
    assert.deepEqual(run.history[0].context.vars, recordVars);
  });

  it('an old step with its own model keeps it when its agent binding is dropped', () => {
    const position = { x: 0, y: 0 };
    const wf = migrateWorkflow({
      ...round6Workflow(),
      steps: [
        { id: 'own', name: 'Own', kind: 'agent', agent: 'claude', model: 'fable', dispatch: 'Go', script: '', bindings: { agent: 'planning_agent', effort: 'planning_effort' }, position },
        { id: 'blank', name: 'Blank', kind: 'agent', agent: 'codex', model: ' ', dispatch: 'Go', script: '', bindings: { agent: 'reviewer' }, position },
      ],
    });
    assert.equal(stepOf(wf, 'own').model, 'fable');
    assert.deepEqual(stepOf(wf, 'own').bindings, { effort: 'planning_effort' });
    // The step still runs fable whatever the old agent variable now holds.
    assert.equal(resolveStep(stepOf(wf, 'own'), variableDefaults(wf.variables)).model, 'fable');
    // A blank model is no model of its own: the agent binding becomes the model binding.
    assert.equal(stepOf(wf, 'blank').model, 'gpt-6-astra');
    assert.deepEqual(stepOf(wf, 'blank').bindings, { model: 'reviewer' });
  });

  it("an old model variable with the agent default now defaults to the bound step's model", () => {
    const position = { x: 0, y: 0 };
    const raw = {
      ...round6Workflow(),
      variables: [
        { name: 'reviewer_model', type: 'model', default: '', description: 'Agent default' },
        { name: 'planner_model', type: 'model', default: '' },
        { name: 'spare_model', type: 'model', default: '' },
        { name: 'chosen_model', type: 'model', default: 'fable' },
      ],
      steps: [
        { id: 'check', name: 'Check', kind: 'script', agent: 'claude', model: 'opus', dispatch: '', script: 'npm test', bindings: { script: 'x' }, position },
        { id: 'review', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'Review', script: '', bindings: { model: 'reviewer_model' }, position },
        { id: 'plan', name: 'Plan', kind: 'agent', agent: 'codex', model: 'opus', dispatch: 'Plan', script: '', bindings: { model: 'planner_model' }, position },
        { id: 'again', name: 'Again', kind: 'agent', agent: 'codex', dispatch: 'Again', script: '', bindings: { model: 'reviewer_model' }, position },
        { id: 'pick', name: 'Pick', kind: 'agent', agent: 'codex', dispatch: 'Pick', script: '', bindings: { model: 'chosen_model' }, position },
        { id: 'odd', name: 'Odd', kind: 'agent', agent: 'gemini', model: 'gemini-3', dispatch: 'Odd', script: '', bindings: { model: 'odd_model' }, position },
      ],
    };
    raw.variables.push({ name: 'odd_model', type: 'model', default: '' });
    const before = structuredClone(raw);
    const wf = migrateWorkflow(raw);
    assert.deepEqual(wf.variables, [
      // Every agent step binding it ran its agent's default; a bound step's own model was ignored.
      { name: 'reviewer_model', type: 'model', default: 'gpt-6-astra', description: 'Agent default' },
      { name: 'planner_model', type: 'model', default: 'gpt-6-astra' },
      // No step binds it: the editor asks for a model.
      { name: 'spare_model', type: 'model', default: '' },
      { name: 'chosen_model', type: 'model', default: 'fable' },
      // An unknown agent has no default: its own model stands in.
      { name: 'odd_model', type: 'model', default: 'gemini-3' },
    ]);
    // Every bound step resolves to a model with the defaults, so the workflow still starts.
    const vars = variableDefaults(wf.variables);
    assert.deepEqual(
      wf.steps.filter((step) => step.kind === 'agent').map((step) => resolveStep(step, vars).model),
      ['gpt-6-astra', 'gpt-6-astra', 'gpt-6-astra', 'fable', 'gemini-3'],
    );
    assert.deepEqual(stepOf(wf, 'review').bindings, { model: 'reviewer_model' }, 'the bindings stay');
    assert.deepEqual(raw, before, 'input not mutated');

    // A workflow in the new shape keeps its blank default: same object.
    const fresh = { ...wf, variables: [...wf.variables, { name: 'later', type: 'model', default: '' }] } as Workflow;
    fresh.steps = [...fresh.steps, { ...fresh.steps[1], id: 'later', bindings: { model: 'later' } }];
    assert.equal(migrateWorkflow(fresh), fresh);
  });

  it('a blank model variable shared by a codex and a claude step leaves each step on its own model', async () => {
    const position = { x: 0, y: 0 };
    const snapshot = {
      ...round6Workflow(),
      variables: [
        { name: 'reviewer_model', type: 'model', default: '' },
        { name: 'planning_effort', type: 'effort', default: 'high' },
      ],
      steps: [
        { id: 'review', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'Review', script: '', bindings: { model: 'reviewer_model', effort: 'planning_effort' }, position },
        { id: 'again', name: 'Again', kind: 'agent', agent: 'claude', model: 'fable', dispatch: 'Again', script: '', bindings: { model: 'reviewer_model' }, position },
        { id: 'third', name: 'Third', kind: 'agent', agent: 'codex', dispatch: 'Third', script: '', bindings: { model: 'reviewer_model' }, position },
      ],
    };
    const before = structuredClone(snapshot);
    const wf = migrateWorkflow(snapshot);
    assert.deepEqual(wf.variables[0], { name: 'reviewer_model', type: 'model', default: '' });
    // Each step names the model its agent ran by default (a bound step's own model was ignored).
    assert.deepEqual(
      wf.steps.map((step) => [step.id, step.model, step.bindings]),
      [
        ['review', 'gpt-6-astra', { effort: 'planning_effort' }],
        ['again', 'opus', {}],
        ['third', 'gpt-6-astra', {}],
      ],
    );
    assert.deepEqual(snapshot, before, 'input not mutated');
    const fresh = JSON.parse(JSON.stringify(wf)) as Workflow;
    assert.equal(migrateWorkflow(fresh), fresh, 'migrated once');

    // A run of it: the blank value stays blank, and each step still resolves to its own model.
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const raw = {
      ...migrated,
      workflow: snapshot,
      variables: { reviewer_model: '', planning_effort: 'high' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, reviewer_model: '' } },
    };
    const run = await migrateRun(raw, artifactsDir);
    assert.deepEqual(run.workflow, wf);
    assert.deepEqual(run.variables, { reviewer_model: '', planning_effort: 'high' });
    assert.equal(run.current.vars.reviewer_model, '');
    assert.deepEqual(
      run.workflow.steps.map((step) => resolveStep(step, run.current.vars).model),
      ['gpt-6-astra', 'opus', 'gpt-6-astra'],
    );
  });

  it("an old run's blank model variable value is filled the same way", async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const snapshot = {
      ...round6Workflow(),
      variables: [
        { name: 'reviewer_model', type: 'model', default: '' },
        { name: 'spare_model', type: 'model', default: '' },
      ],
      steps: [
        { id: 'review', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'Review', script: '', bindings: { model: 'reviewer_model' }, position: { x: 0, y: 0 } },
      ],
    };
    const raw = {
      ...migrated,
      workflow: snapshot,
      variables: { reviewer_model: '', spare_model: '' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, reviewer_model: '' } },
    };
    const run = await migrateRun(raw, artifactsDir);
    assert.deepEqual(run.workflow.variables.map((v) => v.default), ['gpt-6-astra', '']);
    assert.deepEqual(run.variables, { reviewer_model: 'gpt-6-astra', spare_model: '' });
    assert.equal(run.current.vars.reviewer_model, 'gpt-6-astra');
    assert.equal(raw.variables.reviewer_model, '', 'input not mutated');

    // A value the run started with is kept.
    const chosen = await migrateRun({ ...raw, variables: { reviewer_model: 'gpt-6-luna', spare_model: '' } }, artifactsDir);
    assert.equal(chosen.variables.reviewer_model, 'gpt-6-luna');
  });

  it("an old run that chose the agent default gets the bound step's legacy model, not the variable's default", async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const position = { x: 0, y: 0 };
    const snapshot = {
      ...round6Workflow(),
      variables: [
        { name: 'reviewer_model', type: 'model', default: 'fable' },
        { name: 'planning_agent', type: 'agent', default: 'claude' },
        { name: 'planner_model', type: 'model', default: 'gpt-6-luna' },
        { name: 'spare_model', type: 'model', default: 'gpt-6-luna' },
        { name: 'blank_model', type: 'model', default: '' },
      ],
      steps: [
        { id: 'review', name: 'Review', kind: 'agent', agent: 'claude', dispatch: 'Review', script: '', bindings: { model: 'reviewer_model' }, position },
        // The run picked codex for planning_agent: the planner ran codex's default.
        { id: 'plan', name: 'Plan', kind: 'agent', agent: 'claude', model: 'fable', dispatch: 'Plan', script: '', bindings: { agent: 'planning_agent', model: 'planner_model' }, position },
        { id: 'again', name: 'Again', kind: 'agent', agent: 'claude', dispatch: 'Again', script: '', bindings: { agent: 'planning_agent' }, position },
      ],
    };
    const raw = {
      ...migrated,
      workflow: snapshot,
      // Started with "agent default" for the models, which the old engine let each step's agent fill in.
      variables: { reviewer_model: '', planning_agent: 'codex', planner_model: '', spare_model: '', blank_model: '' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, reviewer_model: '', planner_model: '', planning_agent: 'codex' } },
    };
    const before = structuredClone(raw);
    const run = await migrateRun(raw, artifactsDir);

    // The bound step's agent default wins over the declared default; with no bound step the declared
    // default fills in; blank with no bound step and no default stays blank.
    assert.deepEqual(run.variables, {
      reviewer_model: 'opus',
      planning_agent: 'gpt-6-astra',
      planner_model: 'gpt-6-astra',
      spare_model: 'gpt-6-luna',
      blank_model: '',
    });
    assert.equal(run.current.vars.reviewer_model, 'opus');
    assert.equal(run.current.vars.planner_model, 'gpt-6-astra');
    // The declared defaults of the snapshot stay as they were.
    assert.deepEqual(run.workflow.variables.map((v) => [v.name, v.default]), [
      ['reviewer_model', 'fable'],
      ['planning_agent', 'opus'],
      ['planner_model', 'gpt-6-luna'],
      ['spare_model', 'gpt-6-luna'],
      ['blank_model', ''],
    ]);
    // Every agent step of the snapshot resolves to the model it ran with the run's values.
    assert.deepEqual(
      run.workflow.steps.map((step) => resolveStep(step, run.current.vars).model),
      ['opus', 'gpt-6-astra', 'gpt-6-astra'],
    );
    assert.deepEqual(raw, before, 'input not mutated');

    // A run already in the new shape keeps a blank value: same object.
    const fresh = JSON.parse(JSON.stringify(run)) as Run;
    fresh.variables = { ...fresh.variables, reviewer_model: '' };
    assert.equal(await migrateRun(fresh, artifactsDir), fresh);
  });

  it('a run whose step blanked a model variable mid-run fills the live value from the live bindings', async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const snapshot = {
      ...round6Workflow(),
      variables: [{ name: 'm', type: 'model', default: 'sonnet' }],
      steps: [
        { id: 'review', name: 'Review', kind: 'agent', agent: 'claude', dispatch: 'Review', script: '', bindings: { model: 'm' }, position: { x: 0, y: 0 } },
      ],
    };
    // Started with sonnet; a step then set m to '' (the agent default) for the steps after it.
    const raw = {
      ...migrated,
      workflow: snapshot,
      variables: { m: 'sonnet' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, m: '' } },
    };
    const run = await migrateRun(raw, artifactsDir);
    assert.deepEqual(run.variables, { m: 'sonnet' }, 'the start value stays');
    assert.equal(run.current.vars.m, 'opus', "the live value is the bound claude step's default");
    assert.equal(resolveStep(run.workflow.steps[0], run.current.vars).model, 'opus');
    assert.deepEqual(run.workflow.variables, [{ name: 'm', type: 'model', default: 'sonnet' }]);
  });

  it("a run whose step switched the bound agent mid-run gets that agent's model in the live value", async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const snapshot = {
      ...round6Workflow(),
      variables: [
        { name: 'worker', type: 'agent', default: 'claude' },
        { name: 'm', type: 'model', default: '' },
      ],
      steps: [
        { id: 'build', name: 'Build', kind: 'agent', agent: 'claude', dispatch: 'Build', script: '', bindings: { agent: 'worker', model: 'm' }, position: { x: 0, y: 0 } },
      ],
    };
    // Started on claude with the agent default; a step then switched worker to codex.
    const raw = {
      ...migrated,
      workflow: snapshot,
      variables: { worker: 'claude', m: '' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, worker: 'codex', m: '' } },
    };
    const run = await migrateRun(raw, artifactsDir);
    // The step bound its model, so worker is no longer bound and goes; each map keeps its own agent.
    assert.deepEqual(run.variables, { m: 'opus' });
    assert.deepEqual(run.current.vars, { ...migrated.current.vars, m: 'gpt-6-astra' });
    assert.deepEqual(run.workflow.variables, [{ name: 'm', type: 'model', default: 'gpt-6-astra' }]);
    assert.equal(resolveStep(run.workflow.steps[0], run.current.vars).model, 'gpt-6-astra');
  });

  it("an old step bound to an agent variable maps its model from that variable's default", () => {
    const position = { x: 0, y: 0 };
    const wf = migrateWorkflow({
      ...round6Workflow(),
      variables: [
        { name: 'worker', type: 'agent', default: 'claude' },
        { name: 'worker_model', type: 'model', default: '' },
        { name: 'other_model', type: 'model', default: '' },
      ],
      steps: [
        // Literal codex, but the agent binding says claude: it ran claude's default.
        { id: 'a', name: 'A', kind: 'agent', agent: 'codex', dispatch: 'Go', script: '', bindings: { agent: 'worker', model: 'worker_model' }, position },
        { id: 'b', name: 'B', kind: 'agent', agent: 'claude', dispatch: 'Go', script: '', bindings: { model: 'worker_model' }, position },
        // The agent variable is missing: the literal agent counts.
        { id: 'c', name: 'C', kind: 'agent', agent: 'codex', dispatch: 'Go', script: '', bindings: { agent: 'gone', model: 'other_model' }, position },
        { id: 'd', name: 'D', kind: 'agent', agent: 'codex', dispatch: 'Go', script: '', bindings: { agent: 'worker' }, position },
      ],
    });
    // a and b both ran opus, so they agree and keep the binding.
    assert.deepEqual(wf.variables, [
      { name: 'worker', type: 'model', default: 'opus' },
      { name: 'worker_model', type: 'model', default: 'opus' },
      { name: 'other_model', type: 'model', default: 'gpt-6-astra' },
    ]);
    assert.deepEqual(wf.steps.map((step) => step.bindings), [{ model: 'worker_model' }, { model: 'worker_model' }, { model: 'other_model' }, { model: 'worker' }]);
    const vars = variableDefaults(wf.variables);
    assert.deepEqual(wf.steps.map((step) => resolveStep(step, vars).model), ['opus', 'opus', 'gpt-6-astra', 'opus']);
  });

  it('an old step record shows the harness, the account and the reason it ran with', async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    // The records as round 6 wrote them: no runner, the agent and what it ran.
    const [plan, review, check] = migrated.history.map(({ runner: _runner, ...rec }) => rec);
    const history = [
      {
        ...plan,
        preferredAgent: 'claude',
        agent: 'claude',
        allocationReason: 'preferred agent claude has weekly quota left (67/1000 used)',
        model: 'fable',
        effort: 'high',
        driver: 'interactive',
      },
      { ...review, preferredAgent: 'codex', agent: 'codex', allocationReason: 'continues step 0', driver: 'batch' },
      { ...review, agent: 'claude-personal', model: '' },
      { ...review, agent: 'pi' },
      { ...check, preferredAgent: 'claude', agent: 'claude', allocationReason: 'script' },
    ];
    const raw = { ...migrated, history };
    const before = structuredClone(raw);
    const run = await migrateRun(raw, artifactsDir);

    assert.deepEqual(
      run.history.map((rec) => rec.runner),
      [
        {
          assignmentId: 'legacy',
          harness: 'claude',
          kind: 'claude',
          account: 'claude-work',
          model: 'fable',
          harnessModel: 'fable',
          effort: 'high',
          driver: 'interactive',
          reason: 'preferred agent claude has weekly quota left (67/1000 used)',
        },
        {
          assignmentId: 'legacy',
          harness: 'codex',
          kind: 'codex',
          account: 'chatgpt',
          model: 'gpt-6-astra',
          harnessModel: 'gpt-6-astra',
          driver: 'batch',
          reason: 'continues step 0',
        },
        // An unknown agent id is kept as harness and account; its kind follows its name.
        {
          assignmentId: 'legacy',
          harness: 'claude-personal',
          kind: 'claude',
          account: 'claude-personal',
          model: '',
          harnessModel: '',
          driver: 'batch',
          reason: 'legacy',
        },
        { assignmentId: 'legacy', harness: 'pi', kind: 'codex', account: 'pi', model: '', harnessModel: '', driver: 'batch', reason: 'legacy' },
        // A script record gets no runner.
        undefined,
      ],
    );
    for (const rec of run.history) {
      for (const key of ['preferredAgent', 'agent', 'allocationReason', 'model', 'effort', 'driver']) {
        assert.ok(!(key in rec), `${rec.index}: ${key}`);
      }
    }
    assert.deepEqual(Object.keys(run.history[0]).slice(3, 5), ['kind', 'runner'], 'the runner follows the kind');
    assert.deepEqual(raw, before, 'input not mutated');
  });

  it("a run's values of an old agent variable name the agent's model", async () => {
    const migrated = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Run;
    const raw = {
      ...migrated,
      workflow: round6Workflow(),
      variables: { planning_agent: 'codex', planning_model: 'fable', reviewer: 'someone', planning_effort: 'high' },
      current: { ...migrated.current, vars: { ...migrated.current.vars, planning_agent: 'codex', reviewer: 'claude' } },
    };
    const run = await migrateRun(raw, artifactsDir);
    // planning_agent is no longer bound, so its values go (see the test above); reviewer maps.
    assert.deepEqual(run.variables, { planning_model: 'fable', reviewer: 'someone', planning_effort: 'high' });
    assert.deepEqual(run.current.vars, { ...migrated.current.vars, reviewer: 'opus' });
    assert.deepEqual(run.workflow, migrateWorkflow(round6Workflow()));
    assert.equal(run.history, raw.history, 'records in the new shape are not touched');
    assert.equal(raw.variables.planning_agent, 'codex', 'input not mutated');
  });

  it('a workflow and a run already in the new shape are returned unchanged (same reference)', async () => {
    const wf = JSON.parse(JSON.stringify(migrateWorkflow(round6Workflow()))) as Workflow;
    assert.equal(migrateWorkflow(wf), wf);
    const fresh: Workflow = {
      ...wf,
      steps: [{ id: 'a', name: 'A', kind: 'agent', model: '', effort: 'low', needs: ['interactive'], dispatch: 'Go', script: '', position: { x: 0, y: 0 } }],
    };
    assert.equal(migrateWorkflow(fresh), fresh);

    const migrated = await migrateRun({ ...v1Run(), workflow: round6Workflow() }, path.join(tmp, 'first'));
    const run = JSON.parse(JSON.stringify(migrated)) as Run;
    assert.equal(await migrateRun(run, artifactsDir), run);
    const withRunner: Run = {
      ...run,
      history: [{ ...run.history[0], runner: { ...run.history[0].runner!, assignmentId: 'a-1', reason: 'preference' } }],
    };
    assert.equal(await migrateRun(withRunner, artifactsDir), withRunner);
    assert.equal(existsSync(artifactsDir), false, 'nothing written');
  });

  it("keeps a step's working directory, its cwd binding and a record's directory: nothing is rewritten", async () => {
    const wf = JSON.parse(JSON.stringify(migrateWorkflow(round6Workflow()))) as Workflow;
    const inWorktree: Workflow = {
      ...wf,
      steps: wf.steps.map((s) => (s.id === 'build' ? { ...s, cwd: '/repo/wt-1' } : s.id === 'check' ? { ...s, bindings: { cwd: 'wt_2' } } : s)),
    };
    assert.equal(migrateWorkflow(inWorktree), inWorktree);

    // A step still in the round-6 shape keeps them through its own migration.
    const old = round6Workflow();
    const build = old.steps.find((s) => s.id === 'build') as Record<string, unknown>;
    Object.assign(build, { cwd: 'packages/app', bindings: { cwd: 'wt_1' } });
    const migrated = stepOf(migrateWorkflow(old), 'build');
    assert.deepEqual([migrated.model, migrated.cwd, migrated.bindings], ['gpt-6-astra', 'packages/app', { cwd: 'wt_1' }]);

    const run = JSON.parse(JSON.stringify(await migrateRun({ ...v1Run(), workflow: round6Workflow() }, path.join(tmp, 'first')))) as Run;
    const ranInWorktree: Run = { ...run, history: [{ ...run.history[0], cwd: '/repo/wt-1' }] };
    assert.equal(await migrateRun(ranInWorktree, artifactsDir), ranInWorktree);
    const fromRound6: Run = { ...run, workflow: { ...run.workflow, steps: old.steps as unknown as Workflow['steps'] } };
    const rerun = await migrateRun(JSON.parse(JSON.stringify(fromRound6)), artifactsDir);
    assert.equal(stepOf(rerun.workflow, 'build').cwd, 'packages/app');
  });
});

describe('context personal: the step flag moves to the context', () => {
  function stepFlagWorkflow() {
    return {
      id: 'wp',
      name: 'Home project',
      version: 3,
      initialStepId: 'plan',
      variables: [{ name: 'planner', type: 'model', default: '' }],
      steps: [
        { id: 'plan', name: 'Plan', kind: 'agent', model: 'fable', personal: true, dispatch: 'Plan it', script: '', bindings: { model: 'planner' }, position: { x: 0, y: 0 } },
        { id: 'build', name: 'Build', kind: 'agent', model: 'gpt-6-astra', dispatch: 'Build it', script: '', position: { x: 100, y: 0 } },
      ],
      edges: [{ id: 'e1', from: 'plan', to: 'build', rule: { kind: 'always' } }],
      createdAt: T(0),
      updatedAt: T(1),
    };
  }

  async function modernRun(): Promise<Run> {
    return JSON.parse(JSON.stringify(await migrateRun(v1Run(), path.join(tmp, 'first')))) as Run;
  }

  it('a stored workflow loses the flag and keeps its blank model-variable default; a second migration changes nothing', () => {
    const raw = stepFlagWorkflow();
    const before = structuredClone(raw);
    const { personal: _personal, ...plan } = raw.steps[0];
    const wf = migrateWorkflow(raw);
    assert.deepEqual(wf, { ...raw, steps: [plan, raw.steps[1]] });
    assert.equal(wf.variables[0].default, '', 'the start form still asks for the planner');
    assert.equal(migrateWorkflow(wf), wf);
    assert.deepEqual(raw, before, 'input not mutated');

    const { variables: _variables, ...older } = raw;
    assert.deepEqual(migrateWorkflow(older), { ...older, variables: [], steps: [plan, raw.steps[1]] });
  });

  it('a run saved with a personal step only loses the flag: it stays a work run, and a second migration changes nothing', async () => {
    const base = await modernRun();
    const raw = { ...base, workflow: stepFlagWorkflow() };
    const before = structuredClone(raw);
    const run = await migrateRun(raw, artifactsDir);
    assert.ok(run.workflow.steps.every((s) => !('personal' in s)), JSON.stringify(run.workflow.steps));
    assert.deepEqual(run.context, base.context, 'Plan now runs as a work step');
    assert.deepEqual(run, { ...base, workflow: migrateWorkflow(stepFlagWorkflow()) }, 'the steps lose the flag and nothing else changes');
    assert.equal(await migrateRun(run, artifactsDir), run, 'a second migration changes nothing');
    assert.deepEqual(raw, before, 'input not mutated');
  });

  it('a run without a personal step is returned as it is', async () => {
    const base = await modernRun();
    const [flagged, build] = stepFlagWorkflow().steps;
    const { personal: _personal, ...plan } = flagged;
    const work = { ...base, workflow: { ...stepFlagWorkflow(), steps: [plan, build] } };
    assert.equal(await migrateRun(work, artifactsDir), work);
  });
});
