import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resumePlan, type ResumePlan } from './recovery';
import type { Edge, PendingStep, Request, ResumePoint, Run, Step, StepRecord } from './types';

const AT = '2026-12-14T16:00:00.000Z';

function step(id: string, kind: Step['kind'] = 'agent'): Step {
  return { id, name: id.toUpperCase(), kind, model: kind === 'agent' ? 'opus' : '', dispatch: '', script: '', position: { x: 0, y: 0 } };
}

function edge(from: string, to: string, rule: Edge['rule'] = { kind: 'always' }): Edge {
  return { id: `${from}->${to}`, from, to, rule };
}

function rec(index: number, stepId: string, over: Partial<StepRecord> = {}): StepRecord {
  return {
    index, stepId, stepName: stepId.toUpperCase(), kind: 'agent', context: { vars: {}, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' }, startedAt: AT, finishedAt: AT,
    exitCode: 0, status: 'succeeded', report: { vars: {} }, artifactsOut: [], ...over,
  };
}

function failed(index: number, stepId: string, over: Partial<StepRecord> = {}): StepRecord {
  return rec(index, stepId, { exitCode: 1, status: 'failed', ...over });
}

function request(id: string, stepIndex: number, status: Request['status'], over: Partial<Request> = {}): Request {
  return { id, runId: 'r', stepIndex, stepName: 'S', title: `Q ${id}`, options: [], to: 'user', status, createdAt: AT, ...over };
}

function failedRun(steps: Step[], edges: Edge[], history: StepRecord[], over: Partial<Run> = {}): Run {
  return {
    execution: 'supervised', id: 'r', workflowId: 'w',
    workflow: { id: 'w', name: 'w', version: 1, initialStepId: steps[0].id, variables: [], steps, edges, createdAt: AT, updatedAt: AT },
    contextId: 'c', context: { id: 'c', name: 'c', cwd: '/p', text: '', createdAt: AT, updatedAt: AT },
    request: '', variables: {}, current: { vars: {}, artifacts: [] }, status: 'failed', pending: [], joins: {},
    pauseRequested: false, history, requests: [], error: 'step exited 1', createdAt: AT, updatedAt: AT, ...over,
  };
}

function fresh(source: StepRecord): PendingStep {
  return { stepId: source.stepId, ...(source.from !== undefined ? { from: source.from } : {}), retry: { kind: 'fresh', stepIndex: source.index } };
}

function reason(plan: ResumePlan): string {
  assert.equal(plan.ok, false, 'no plan');
  return plan.ok ? '' : plan.reason;
}

const line = [step('a'), step('b'), step('c')];
const lineEdges = [edge('a', 'b'), edge('b', 'c')];

describe('resumePlan with a saved point', () => {
  function saved(over: Partial<ResumePoint> = {}, runOver: Partial<Run> = {}) {
    const steps = [step('plan'), step('split', 'split'), step('x'), step('y'), step('z'), step('join', 'join'), step('after')];
    const edges = [edge('plan', 'split'), edge('split', 'x'), edge('split', 'y'), edge('split', 'z'), edge('x', 'join'), edge('y', 'join'), edge('z', 'join'), edge('join', 'after')];
    const history = [
      rec(0, 'plan', { asked: 'q-old' }), rec(1, 'split', { kind: 'split', from: 0 }), rec(2, 'x', { from: 1 }), failed(3, 'y', { from: 1 }),
    ];
    const point: ResumePoint = {
      pending: [fresh(history[3]), { stepId: 'z', from: 1 }],
      joins: { join: { 'x->join': 2 } },
      reopen: ['q-old'],
      ...over,
    };
    return failedRun(steps, edges, history, { requests: [request('q-old', 0, 'cancelled')], resumePoint: point, ...runOver });
  }

  test('F6.C, F1.S: the plan is a copy of the point; changing it never changes the run', () => {
    const run = saved();
    const plan = resumePlan(run);
    assert.ok(plan.ok);
    assert.deepEqual(plan, { ok: true, pending: run.resumePoint!.pending, joins: run.resumePoint!.joins, reopen: ['q-old'] });
    plan.pending.push({ stepId: 'after' });
    plan.joins.join['y->join'] = 3;
    assert.equal(run.resumePoint!.pending.length, 2);
    assert.deepEqual(run.resumePoint!.joins, { join: { 'x->join': 2 } });
  });

  test('F1.L, U4.2: null, another status, an answered Stop or live work never resume', () => {
    assert.match(reason(resumePlan(saved({}, { resumePoint: null, error: 'request declined: Go?' }))), /not safe to resume: request declined: Go\?/);
    for (const status of ['running', 'waiting', 'paused', 'done', 'cancelled'] as const) {
      assert.match(reason(resumePlan(saved({}, { status }))), new RegExp(`it is ${status}, not failed`));
    }
    const stop = request('q-stop', 3, 'answered', { purpose: 'quota', options: ['Wait', 'Switch now', 'Stop'], answer: { option: 'Stop', text: '', by: 'user', at: AT } });
    assert.match(reason(resumePlan(saved({}, { requests: [request('q-old', 0, 'cancelled'), stop] }))), /owner chose Stop/);
    assert.match(reason(resumePlan(saved({}, { pending: [{ stepId: 'after' }] }))), /still has queued work/);
    assert.match(reason(resumePlan(saved({}, { joins: { join: { 'x->join': 2 } } }))), /still has queued work/);
    assert.match(reason(resumePlan(saved({}, { requests: [request('q-old', 0, 'open')] }))), /question is still open/);
  });

  test('U4.2, F2.W: a point that does not fit the run is refused with what is wrong', () => {
    const cases: [Partial<ResumePoint>, RegExp][] = [
      [{ pending: [], reopen: [] }, /holds no work/],
      [{ pending: [{ stepId: 'gone' }] }, /queues step "gone", which the run's workflow does not have/],
      [{ pending: [{ stepId: 'z', from: 9 }] }, /queues step "Z" after no finished step/],
      [{ pending: [{ stepId: 'x', retry: { kind: 'fresh', stepIndex: 3 } }] }, /queues step "X" to run again an attempt it does not have/],
      [{ pending: [{ stepId: 'split', retry: { kind: 'fresh', stepIndex: 1 } }] }, /to run again an attempt it does not have/],
      [{ pending: [{ stepId: 'y', retry: { kind: 'wait', stepIndex: 3 } }] }, /to wait for a login it never ran on/],
      [{ pending: [{ stepId: 'y', retry: { stepIndex: 3, attempt: 1, maxAttempts: 3, notBefore: AT } }] }, /capacity retry of no capacity failure/],
      [{ pending: [fresh(failed(3, 'y', { from: 1 })), fresh(failed(3, 'y', { from: 1 }))] }, /runs step 3 again twice/],
      [{ pending: [{ stepId: 'z', answer: 'q-old' }] }, /with an answer to no answered question of that step/],
      [{ pending: [{ stepId: 'x', from: 2, call: { id: 'other', result: { state: 'done', outputs: {}, at: AT } } }] }, /tool result that does not match/],
      [{ pending: [{ stepId: 'z', selection: { kind: 'waiting', notBefore: 'soon', reason: 'x' } }] }, /malformed runner selection/],
      [{ pending: [{ stepId: 'z', selection: { kind: 'asking', request: { key: 'r/4', model: 'opus' }, context: { vars: {} } } }] }, /malformed runner selection/],
      [{ pending: [{ stepId: 'z', selection: { kind: 'asking', request: { key: 'r/4', model: 'opus' }, assignmentId: 7 as unknown as string } }] }, /malformed runner selection/],
      [{
        pending: [
          { stepId: 'z', selection: { kind: 'asking', request: { key: 'r/4', model: 'opus' } } },
          { stepId: 'after', selection: { kind: 'asking', request: { key: 'r/4', model: 'opus' } } },
        ],
      }, /reserves more than one runner lookup/],
      [{ pending: [{ stepId: 'join', joined: [2, 3] }] }, /queues step "JOIN" with arrivals that do not match its incoming edges/],
      [{ pending: [{ stepId: 'join', joined: [3, 2, 0] }] }, /arrivals that do not match/],
      [{ pending: [{ stepId: 'z', joined: [2] }] }, /queues step "Z" with join arrivals/],
      [{ joins: { after: { 'x->join': 2 } } }, /holds arrivals at "after", which is no join/],
      [{ joins: { join: {} } }, /empty or complete set of arrivals/],
      [{ joins: { join: { 'x->join': 2, 'y->join': 3, 'z->join': 0 } } }, /empty or complete set of arrivals/],
      [{ joins: { join: { 'x->join': 3 } } }, /does not match its edge "x->join"/],
      [{ joins: { join: { 'plan->split': 0 } } }, /does not match its edge "plan->split"/],
      [{ reopen: ['q-old', 'q-old'] }, /reopens a question twice/],
      [{ reopen: ['q-none'] }, /reopens question "q-none", which this failure did not close/],
      [{ pending: 'x' as unknown as PendingStep[] }, /is malformed/],
    ];
    for (const [point, pattern] of cases) assert.match(reason(resumePlan(saved(point))), pattern, JSON.stringify(point));
    const relinked = saved();
    relinked.history[0].asked = 'q-newer';
    assert.match(reason(resumePlan(relinked)), /reopens question "q-old", which this failure did not close/);
    const answered = saved({}, { requests: [request('q-old', 0, 'answered')] });
    assert.match(reason(resumePlan(answered)), /which this failure did not close/);
  });

  test('F3.T: an edge or join named like an Object property is an own key of the plan, and is checked like any other', () => {
    const steps = [step('split', 'split'), step('x'), step('y'), step('__proto__', 'join')];
    const edges = [edge('split', 'x'), edge('split', 'y'), { ...edge('x', '__proto__'), id: '__proto__' }, { ...edge('y', '__proto__'), id: 'constructor' }];
    const history = [rec(0, 'split', { kind: 'split' }), rec(1, 'x', { from: 0 }), failed(2, 'y', { from: 0 })];
    const joins = JSON.parse('{"__proto__":{"__proto__":1}}') as Run['joins'];
    const run = failedRun(steps, edges, history, { resumePoint: { pending: [fresh(history[2])], joins, reopen: [] } });
    const plan = resumePlan(run);
    assert.ok(plan.ok, plan.ok ? '' : plan.reason);
    assert.ok(Object.hasOwn(plan.joins, '__proto__') && Object.hasOwn(plan.joins.__proto__, '__proto__'));
    assert.equal(plan.joins.__proto__.__proto__, 1);
    assert.equal(Object.getPrototypeOf(plan.joins), Object.prototype, 'the copy sets no prototype');

    const wrong = failedRun(steps, edges, history, { resumePoint: { pending: [fresh(history[2])], joins: JSON.parse('{"__proto__":{"__proto__":2}}'), reopen: [] } });
    assert.match(reason(resumePlan(wrong)), /does not match its edge "__proto__"/);
  });
});

test('an old failure stays closed with or without a recovery point, even if its last step looks retryable', () => {
  const history = [rec(0, 'a'), rec(1, 'b'), failed(2, 'c', { from: 1 })];
  const saved = { pending: [fresh(history[2])], joins: {}, reopen: [] };
  for (const resumePoint of [undefined, saved]) {
    const old = failedRun(line, lineEdges, history, { execution: undefined, resumePoint });
    assert.match(reason(resumePlan(old)), /predates supervised execution/);
  }
});
