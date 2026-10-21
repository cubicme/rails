import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Artifact, Run, StepRecord, Workflow } from '../shared/types';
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
    // Everything else is untouched apart from the added variables, and the input is not mutated.
    const { edges: _e, ...rest } = wf;
    const { edges: _b, ...restBefore } = before;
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
        preferredAgent: 'claude',
        agent: 'claude',
        allocationReason: 'preferred agent claude has quota',
        model: 'opus',
        effort: 'max',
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
        preferredAgent: 'claude',
        agent: 'codex',
        allocationReason: 'claude over quota, using fallback codex',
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
        preferredAgent: 'codex',
        agent: 'codex',
        allocationReason: 'script',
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
      pendingStepId: null,
      pauseRequested: false,
      history,
      requests: [],
      pendingAnswer: null,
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

  it('gives a round-4 run no requests and no pending answer, and leaves its records alone', async () => {
    const round4 = JSON.parse(JSON.stringify(await migrateRun(v1Run(), artifactsDir))) as Record<string, unknown>;
    delete round4.requests;
    delete round4.pendingAnswer;
    const before = structuredClone(round4);
    const run = await migrateRun(round4, artifactsDir);
    assert.notEqual(run, round4);
    assert.deepEqual(round4, before, 'input not mutated');
    assert.deepEqual(run.requests, []);
    assert.equal(run.pendingAnswer, null);
    assert.equal(run.history, round4.history, 'records are not touched');
    assert.ok(run.history.every((rec) => !('driver' in rec)), 'driver stays absent when unknown');
    const keys = Object.keys(run);
    assert.deepEqual(keys.slice(keys.indexOf('history'), keys.indexOf('history') + 3), ['history', 'requests', 'pendingAnswer']);

    // Either field missing on its own is migrated too; the other one is kept.
    const asked = { ...run, requests: [{ id: 'q1' }] } as Record<string, unknown>;
    delete asked.pendingAnswer;
    const migrated = await migrateRun(asked, artifactsDir);
    assert.deepEqual(migrated.requests, [{ id: 'q1' }]);
    assert.equal(migrated.pendingAnswer, null);
    const pending = { ...run, pendingAnswer: 'q1', requests: 'bad' };
    const fixed = await migrateRun(pending, artifactsDir);
    assert.deepEqual(fixed.requests, []);
    assert.equal(fixed.pendingAnswer, 'q1');

    // Already migrated: the same object.
    assert.equal(await migrateRun(run, artifactsDir), run);
  });

  it('rejects non-objects', async () => {
    for (const bad of [null, [], 'x']) {
      await assert.rejects(migrateRun(bad, artifactsDir), /not a JSON object/);
    }
  });
});
