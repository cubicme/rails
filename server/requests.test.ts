import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Ask, Request, Run, StepRecord } from '../shared/types';
import { EngineError } from './errors';
import { answerRequest, cancelOpenRequest, continuationOf, declineRequest, openRequestOf, raiseRequest } from './requests';

const AT = '2026-10-21T10:00:00.000Z';

function record(index: number, extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index,
    stepId: `s${index}`,
    stepName: `Step ${index}`,
    kind: 'agent',
    preferredAgent: 'claude',
    agent: 'claude',
    allocationReason: 'preferred',
    context: { vars: { cwd: '/p' }, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: AT,
    status: 'succeeded',
    artifactsOut: [],
    ...extra,
  };
}

function run(extra: Partial<Run> = {}): Run {
  return {
    id: 'run1',
    workflowId: 'wf',
    workflow: { id: 'wf', name: 'wf', version: 1, initialStepId: 's0', variables: [], steps: [], edges: [], createdAt: AT, updatedAt: AT },
    contextId: 'ctx',
    context: { id: 'ctx', name: 'proj', cwd: '/p', text: '', createdAt: AT, updatedAt: AT },
    request: '',
    variables: {},
    current: { vars: { cwd: '/p' }, artifacts: [] },
    status: 'running',
    pendingStepId: null,
    pauseRequested: false,
    history: [record(0)],
    requests: [],
    pendingAnswer: null,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

const freeText: Ask = { title: 'Does it work on the device?', options: [], to: 'user' };
const choice: Ask = { title: 'Which word?', options: ['alpha', 'Beta'], to: 'user' };

function failsWith(fn: () => unknown, status: number, message: RegExp) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof EngineError, `EngineError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.match(err.message, message);
    return true;
  });
}

/** A run whose step 0 asked `ask` and now waits. */
function waiting(ask: Ask = choice): { r: Run; req: Request } {
  const r = run();
  const req = raiseRequest(r, r.history[0], ask, { id: 'q1', at: AT });
  return { r, req };
}

describe('raiseRequest', () => {
  test('opens a request on the run, marks the asking record and makes the run wait', () => {
    const r = run({ pendingStepId: 'x', pauseRequested: true });
    const rec = r.history[0];
    const req = raiseRequest(r, rec, { ...choice, to: 'reviewer' }, { id: 'q1', at: AT });

    assert.deepEqual(req, {
      id: 'q1',
      runId: 'run1',
      stepIndex: 0,
      stepName: 'Step 0',
      to: 'reviewer',
      title: 'Which word?',
      options: ['alpha', 'Beta'],
      status: 'open',
      createdAt: AT,
    });
    assert.deepEqual(r.requests, [req]);
    assert.equal(rec.asked, 'q1');
    assert.equal(r.status, 'waiting');
    assert.equal(r.pendingStepId, null);
    assert.equal(r.pauseRequested, true, 'a requested pause survives the wait');
    assert.equal(openRequestOf(r), req);
  });

  test('refuses a second open request on the same run', () => {
    const { r } = waiting();
    failsWith(() => raiseRequest(r, r.history[0], freeText, { id: 'q2', at: AT }), 409, /asked while request "Which word\?" is still open/);
    assert.equal(r.requests.length, 1);
  });
});

describe('answerRequest', () => {
  test('stores the canonical option, makes the run continue the asking step', () => {
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: '  beta ', text: 'looks fine' }, AT);

    assert.equal(req.status, 'answered');
    assert.deepEqual(req.answer, { option: 'Beta', text: 'looks fine', by: 'user', at: AT });
    assert.equal(r.status, 'running');
    assert.equal(r.pendingStepId, 's0');
    assert.equal(r.pendingAnswer, 'q1');
    assert.equal(openRequestOf(r), undefined);
  });

  test('with options, the option is required and must be one of them; the text may be empty', () => {
    failsWith(() => answerRequest(waiting().r, 'q1', { text: 'x' }, AT), 400, /one of: alpha, Beta/);
    failsWith(() => answerRequest(waiting().r, 'q1', { option: 'gamma', text: 'x' }, AT), 400, /one of: alpha, Beta/);
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: 'ALPHA', text: '' }, AT);
    assert.deepEqual(req.answer, { option: 'alpha', text: '', by: 'user', at: AT });
  });

  test('without options, no option is accepted and the text must not be blank; it is stored as given', () => {
    failsWith(() => answerRequest(waiting(freeText).r, 'q1', { option: 'yes', text: 'x' }, AT), 400, /has no options/);
    failsWith(() => answerRequest(waiting(freeText).r, 'q1', { text: '  \n' }, AT), 400, /text is blank/);
    const { r, req } = waiting(freeText);
    answerRequest(r, 'q1', { text: ' It crashes on rotate.\n' }, AT);
    assert.deepEqual(req.answer, { text: ' It crashes on rotate.\n', by: 'user', at: AT });
  });

  test('404 for an unknown request; 409 when it is not open or the run does not wait', () => {
    failsWith(() => answerRequest(waiting().r, 'nope', { option: 'alpha', text: '' }, AT), 404, /request nope not found/);
    const { r } = waiting();
    answerRequest(r, 'q1', { option: 'alpha', text: '' }, AT);
    failsWith(() => answerRequest(r, 'q1', { option: 'alpha', text: '' }, AT), 409, /is answered/);
    const paused = waiting().r;
    paused.status = 'paused';
    failsWith(() => answerRequest(paused, 'q1', { option: 'alpha', text: '' }, AT), 409, /is paused, not waiting/);
  });
});

describe('declineRequest and cancelOpenRequest', () => {
  test('decline cancels the open request and returns it; the same 404/409 rules apply', () => {
    const { r, req } = waiting();
    assert.equal(declineRequest(r, 'q1'), req);
    assert.equal(req.status, 'cancelled');
    assert.equal(r.pendingAnswer, null);
    failsWith(() => declineRequest(r, 'q1'), 409, /is cancelled/);
    failsWith(() => declineRequest(r, 'nope'), 404, /not found/);
  });

  test('cancelOpenRequest closes the open request, and is a no-op without one', () => {
    const { r, req } = waiting();
    cancelOpenRequest(r);
    assert.equal(req.status, 'cancelled');
    assert.equal(req.answer, undefined);
    cancelOpenRequest(r);
    cancelOpenRequest(run());
  });
});

describe('continuationOf', () => {
  test('undefined without a pending answer; else the answered request and the asking record', () => {
    assert.equal(continuationOf(run()), undefined);
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: 'alpha', text: '' }, AT);
    const c = continuationOf(r);
    assert.ok(c);
    assert.equal(c.request, req);
    assert.equal(c.answer, req.answer);
    assert.equal(c.asking, r.history[0]);
  });

  test('a pending answer that names no answered request is an error', () => {
    const { r } = waiting();
    r.pendingAnswer = 'q1';
    assert.throws(() => continuationOf(r), /pending answer q1 is not an answered request/);
    r.pendingAnswer = 'gone';
    assert.throws(() => continuationOf(r), /pending answer gone is not an answered request/);
  });
});
