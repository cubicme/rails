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
    id: 'r', workflowId: 'w',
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
    assert.deepEqual(plan, { ok: true, pending: run.resumePoint!.pending, joins: run.resumePoint!.joins, reopen: ['q-old'], legacy: false });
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

describe('resumePlan of a run that failed before points were saved', () => {
  test('U4.1: a linear tail queues one fresh attempt with its from; without from (older records) the entry has none', () => {
    const history = [rec(0, 'a'), rec(1, 'b', { from: 0 }), failed(2, 'c', { from: 1 })];
    assert.deepEqual(resumePlan(failedRun(line, lineEdges, history)), {
      ok: true, pending: [{ stepId: 'c', from: 1, retry: { kind: 'fresh', stepIndex: 2 } }], joins: {}, reopen: [], legacy: true,
    });
    const older = [rec(0, 'a'), rec(1, 'b'), failed(2, 'c')];
    const plan = resumePlan(failedRun(line, lineEdges, older, { error: 'agent exited 1' }));
    assert.ok(plan.ok);
    assert.deepEqual(plan.pending, [{ stepId: 'c', retry: { kind: 'fresh', stepIndex: 2 } }]);
  });

  test('U4.1, F2.L: a completed capacity series is one failure; the plan retries its last attempt only', () => {
    const message = 'Selected model is at capacity. Retry limit reached (3 retries).';
    const capacity = { kind: 'capacity' as const, message: 'Selected model is at capacity.' };
    const history = [
      rec(0, 'a'),
      failed(1, 'b', { from: 0, failure: capacity }),
      failed(2, 'b', { from: 0, failure: capacity, retry: { of: 1, attempt: 1, resumed: true } }),
      failed(3, 'b', { from: 0, failure: capacity, retry: { of: 1, attempt: 2, resumed: true } }),
      failed(4, 'b', { from: 0, failure: capacity, retry: { of: 1, attempt: 3, resumed: true }, error: message }),
    ];
    const plan = resumePlan(failedRun(line, lineEdges, history, { error: `step exited 1: ${message}` }));
    assert.ok(plan.ok, plan.ok ? '' : plan.reason);
    assert.deepEqual(plan.pending, [{ stepId: 'b', from: 0, retry: { kind: 'fresh', stepIndex: 4 } }]);
  });

  test('U4.1: a refusal and a launch failure are the tail\'s cause too; a continuation keeps its answer', () => {
    for (const error of ['no runner: no room', 'could not start step: tmux is gone']) {
      const plan = resumePlan(failedRun(line, lineEdges, [rec(0, 'a'), failed(1, 'b', { from: 0, error, ...(error.startsWith('could') ? { exitCode: undefined } : {}) })], { error }));
      assert.ok(plan.ok, error);
    }
    const asked = request('q1', 1, 'answered', { answer: { text: 'yes', by: 'user', at: AT } });
    const history = [rec(0, 'a'), rec(1, 'b', { from: 0, asked: 'q1' }), failed(2, 'b', { from: 1, continues: { request: 'q1', resumed: true } })];
    const plan = resumePlan(failedRun(line, lineEdges, history, { requests: [asked] }));
    assert.ok(plan.ok);
    assert.deepEqual(plan.pending, [{ stepId: 'b', from: 1, answer: 'q1', retry: { kind: 'fresh', stepIndex: 2 } }]);
  });

  test('U4.1, F3.L: one closed split before the tail is accepted, a branch with an intermediate step included', () => {
    const steps = [step('plan'), step('split', 'split'), step('x'), step('x2'), step('y'), step('join', 'join'), step('c')];
    const edges = [edge('plan', 'split'), edge('split', 'x'), edge('split', 'y'), edge('x', 'x2'), edge('x2', 'join'), edge('y', 'join'), edge('join', 'c')];
    const history = [
      rec(0, 'plan'), rec(1, 'split', { kind: 'split', from: 0 }), rec(2, 'y', { from: 1 }), rec(3, 'x', { from: 1 }), rec(4, 'x2', { from: 3 }),
      rec(5, 'join', { kind: 'join', from: 4, joined: [4, 2] }), failed(6, 'c', { from: 5 }),
    ];
    const plan = resumePlan(failedRun(steps, edges, history));
    assert.ok(plan.ok, plan.ok ? '' : plan.reason);
    assert.deepEqual(plan.pending, [{ stepId: 'c', from: 5, retry: { kind: 'fresh', stepIndex: 6 } }]);

    const partial = [rec(0, 'plan'), rec(1, 'split', { kind: 'split', from: 0 }), rec(2, 'y', { from: 1 }), failed(3, 'x', { from: 1 })];
    assert.match(reason(resumePlan(failedRun(steps, edges, partial))), /parallel branches cannot be told apart/);
    const stoppedBefore = [...partial.slice(0, 2), failed(2, 'y', { from: 1, error: 'run failed: step exited 1' }), failed(3, 'x', { from: 1 })];
    assert.match(reason(resumePlan(failedRun(steps, edges, stoppedBefore))), /step 2 "Y" did not finish either/);
    const rescuable = failedRun([...steps, step('rescue')], [...edges, edge('y', 'rescue', { kind: 'error' })], stoppedBefore);
    assert.match(reason(resumePlan(rescuable)), /step 2 "Y" did not finish either/);
    const stoppedAfter = [...partial.slice(0, 2), failed(2, 'x', { from: 1 }), failed(3, 'y', { from: 1, error: 'run failed: step exited 1' })];
    assert.match(reason(resumePlan(failedRun(steps, edges, stoppedAfter))), /does not name the failure of its last step "Y"/);
    const misjoined = history.map((r) => (r.index === 5 ? { ...r, joined: [2, 4] } : r));
    assert.match(reason(resumePlan(failedRun(steps, edges, misjoined))), /its join does not name one finished step per incoming edge/);
    const twice = history.map((r) => (r.index === 2 ? { ...r, stepId: 'x', stepName: 'X' } : r)).map((r) => (r.index === 5 ? { ...r, joined: [4, 2] } : r));
    assert.match(reason(resumePlan(failedRun(steps, edges, twice))), /join does not name|not the split's branches/);
    const third = failedRun([...steps, step('z')], [...edges, edge('split', 'z')], history);
    assert.match(reason(resumePlan(third)), /its joined branches are not the split's branches/);
    const inBranch = [...history.slice(0, 6), failed(6, 'x', { from: 1 })];
    assert.match(reason(resumePlan(failedRun(steps, edges, inBranch))), /failed in a branch whose join had not fired/);
  });

  test('U4.1, F2.L, F4.L: ambiguous tails, handled edges, missing causes, kill errors and closed questions are refused', () => {
    const base = [rec(0, 'a'), rec(1, 'b', { from: 0 }), failed(2, 'c', { from: 1 })];
    const cases: [Partial<Run>, StepRecord[], RegExp][] = [
      [{}, [rec(0, 'a'), failed(1, 'b', { from: 0 }), failed(2, 'c', { from: 1 })], /step 1 "B" did not finish either/],
      [{ error: undefined }, base, /names no cause/],
      [{ error: "step exited 1 (could not kill the run's session: tmux is gone)" }, base, /session could not be killed/],
      [{ error: 'step exited 2' }, base, /does not name the failure of its last step "C"/],
      [{ error: 'stuck: join "J" waits for "X"' }, base, /does not name the failure/],
      [{}, [...base.slice(0, 2), rec(2, 'c', { from: 1 })], /last step is not a failed agent or script step/],
      [{}, [...base.slice(0, 2), failed(2, 'c', { from: 1, kind: 'join' })], /last step is not a failed agent or script step/],
      [{}, [...base.slice(0, 2), failed(2, 'c', { from: 1, error: 'run failed: step exited 1' })], /does not name the failure/],
      [{ requests: [request('q1', 0, 'cancelled')] }, base, /closed a question that cannot be asked again/],
      [{ history: [] }, [], /last step is not a failed agent or script step/],
      [{}, [rec(0, 'a'), rec(1, 'b', { from: 0 }), failed(2, 'c', { from: 3 })], /names no earlier step/],
    ];
    for (const [over, history, pattern] of cases) assert.match(reason(resumePlan(failedRun(line, lineEdges, history, over))), pattern, String(pattern));
    const handled = failedRun(line, [...lineEdges, edge('c', 'a', { kind: 'error' })], base);
    assert.match(reason(resumePlan(handled)), /"C" has an error edge/);
    const rescued = failedRun([...line, step('rescue')], [...lineEdges, edge('a', 'rescue', { kind: 'error' })],
      [failed(0, 'a'), rec(1, 'rescue', { from: 0 }), failed(2, 'c', { from: 1 })]);
    assert.ok(resumePlan(rescued).ok);
    const unanswered = failedRun(line, lineEdges, [rec(0, 'a'), failed(1, 'b', { from: 0, continues: { request: 'gone', resumed: false } })]);
    assert.match(reason(resumePlan(unanswered)), /continues a question that is not answered/);
  });
});
