import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Ask, Call, CallResult, PendingStep, Request, Run, StepRecord } from '../shared/types';
import { EngineError } from './errors';
import { isQuotaStop } from '../shared/recovery';
import { continuationOf } from './continuation';
import { answerInputFor, answerRequest, cancelOpenRequests, declineRequest, openRequestOf, QUOTA_OPTIONS, quotaAsk, raiseRequest } from './requests';

const AT = '2026-10-21T10:00:00.000Z';

function record(index: number, extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index,
    stepId: `s${index}`,
    stepName: `Step ${index}`,
    kind: 'agent',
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
    pending: [],
    joins: {},
    pauseRequested: false,
    history: [record(0)],
    requests: [],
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

/** A run whose step 0 asked `ask` and now waits (the engine settles the status). */
function waiting(ask: Ask = choice): { r: Run; req: Request } {
  const r = run();
  const req = raiseRequest(r, r.history[0], ask, { id: 'q1', at: AT });
  r.status = 'waiting';
  return { r, req };
}

describe('raiseRequest', () => {
  test('opens a request on the run and marks the asking record; the status is left to the engine', () => {
    const r = run({ pauseRequested: true });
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
    assert.equal(r.status, 'running');
    assert.deepEqual(r.pending, []);
    assert.equal(r.pauseRequested, true, 'a requested pause survives the request');
    assert.equal(openRequestOf(r), req);
  });

  test('a second step may ask while the first request is open: both stay open, the oldest first', () => {
    const r = run({ history: [record(0), record(1)] });
    const first = raiseRequest(r, r.history[0], choice, { id: 'q1', at: AT });
    const second = raiseRequest(r, r.history[1], freeText, { id: 'q2', at: AT });
    assert.deepEqual(r.requests.map((q) => [q.id, q.status]), [['q1', 'open'], ['q2', 'open']]);
    assert.equal(openRequestOf(r), first);
    assert.equal(r.history[1].asked, second.id);
  });
});

describe('answerRequest', () => {
  test('stores the canonical option, makes the run continue the asking step', () => {
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: '  beta ', text: 'looks fine' }, AT);

    assert.equal(req.status, 'answered');
    assert.deepEqual(req.answer, { option: 'Beta', text: 'looks fine', by: 'user', at: AT });
    assert.equal(r.status, 'running');
    assert.deepEqual(r.pending, [{ stepId: 's0', from: 0, answer: 'q1' }]);
    assert.equal(openRequestOf(r), undefined);
  });

  test('with options, a given option must be one of them and the text may be empty', () => {
    failsWith(() => answerRequest(waiting().r, 'q1', { option: 'gamma', text: 'x' }, AT), 400, /one of: alpha, Beta/);
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: 'ALPHA', text: '' }, AT);
    assert.deepEqual(req.answer, { option: 'alpha', text: '', by: 'user', at: AT });
  });

  test('with options, no option makes the text the answer; it must not be blank', () => {
    failsWith(() => answerRequest(waiting().r, 'q1', { text: '  \n' }, AT), 400, /one of: alpha, Beta, or give its own text/);
    const { r, req } = waiting();
    answerRequest(r, 'q1', { text: 'Neither: ask Apple per UDID.' }, AT);
    assert.deepEqual(req.answer, { text: 'Neither: ask Apple per UDID.', by: 'user', at: AT });
    assert.equal(r.status, 'running');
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
    const ended = waiting().r;
    ended.status = 'failed';
    failsWith(() => answerRequest(ended, 'q1', { option: 'alpha', text: '' }, AT), 409, /run run1 is failed/);
  });

  test('answering while a sibling runs queues the continuation and keeps the run running; a paused run stays paused', () => {
    for (const status of ['running', 'paused'] as const) {
      const r = run({ history: [record(0), record(1, { status: 'running' })] });
      raiseRequest(r, r.history[0], freeText, { id: 'q1', at: AT });
      r.status = status;
      answerRequest(r, 'q1', { text: 'go on' }, AT);
      assert.equal(r.status, status);
      assert.deepEqual(r.pending, [{ stepId: 's0', from: 0, answer: 'q1' }]);
    }
  });
});

describe('answerInputFor', () => {
  test('returns the normalized input only: the canonical option, the text as given, no author and no time', () => {
    const question = { title: 'Stop the app?', options: ['stop', 'Keep'] };
    assert.deepEqual(answerInputFor(question, { option: ' STOP ', text: '' }), { option: 'stop', text: '' });
    assert.deepEqual(answerInputFor(question, { option: 'keep', text: ' why ' }), { option: 'Keep', text: ' why ' });
    assert.deepEqual(answerInputFor(question, { text: 'later' }), { text: 'later' });
    assert.deepEqual(answerInputFor({ title: 'Port?', options: [] }, { text: '8080' }), { text: '8080' });
    for (const input of [{ option: 'restart', text: '' }, { text: ' ' }]) {
      assert.throws(() => answerInputFor(question, input), (err: unknown) => err instanceof EngineError && err.status === 400);
    }
    assert.throws(() => answerInputFor({ title: 'Port?', options: [] }, { option: 'x', text: '1' }), (err: unknown) => err instanceof EngineError && err.status === 400);
  });
});

describe('declineRequest and cancelOpenRequests', () => {
  test('decline cancels the open request and returns it; the same 404/409 rules apply', () => {
    const { r, req } = waiting();
    assert.equal(declineRequest(r, 'q1'), req);
    assert.equal(req.status, 'cancelled');
    assert.deepEqual(r.pending, []);
    failsWith(() => declineRequest(r, 'q1'), 409, /is cancelled/);
    failsWith(() => declineRequest(r, 'nope'), 404, /not found/);
  });

  test('cancelOpenRequests closes every open request, leaves answered ones, and is a no-op without any', () => {
    const r = run({ history: [record(0), record(1), record(2)] });
    const done = raiseRequest(r, r.history[0], freeText, { id: 'q0', at: AT });
    answerRequest(r, 'q0', { text: 'yes' }, AT);
    const a = raiseRequest(r, r.history[1], freeText, { id: 'q1', at: AT });
    const b = raiseRequest(r, r.history[2], choice, { id: 'q2', at: AT });
    cancelOpenRequests(r);
    assert.deepEqual([done.status, a.status, b.status], ['answered', 'cancelled', 'cancelled']);
    cancelOpenRequests(r);
    cancelOpenRequests(run());
  });
});

describe('continuationOf', () => {
  test('undefined for an entry without an answer; else the answered request and the asking record', () => {
    assert.equal(continuationOf(run(), { stepId: 's0' }), undefined);
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: 'alpha', text: '' }, AT);
    const c = continuationOf(r, r.pending[0]);
    assert.ok(c && c.kind === 'answer');
    assert.equal(c.request, req);
    assert.equal(c.answer, req.answer);
    assert.equal(c.asking, r.history[0]);
  });

  test('a pending answer that names no answered request is an error', () => {
    const { r } = waiting();
    assert.throws(() => continuationOf(r, { stepId: 's0', answer: 'q1' }), /pending answer q1 is not an answered request/);
    assert.throws(() => continuationOf(r, { stepId: 's0', answer: 'gone' }), /pending answer gone is not an answered request/);
  });

  test("a workflow answer must be an ordinary request of the entry's own step: never another step's, never a quota question", () => {
    const { r, req } = waiting();
    answerRequest(r, 'q1', { option: 'alpha', text: '' }, AT);
    assert.throws(() => continuationOf(r, { stepId: 's1', answer: 'q1' }), /pending answer q1 is not an answered request/);
    req.purpose = 'quota';
    assert.throws(() => continuationOf(r, r.pending[0]), /pending answer q1 is not an answered request/);
  });
});

describe('quota questions (unit 3)', () => {
  const runner = { assignmentId: 'asg', harness: 'claude', kind: 'claude', account: 'claude-work', model: 'fable', harnessModel: 'fable', driver: 'batch', reason: 'test' } as const;
  function quota(extra: Partial<StepRecord> = {}): { r: Run; req: Request } {
    const r = run({ history: [record(0, {
      stepName: 'Settle design', status: 'failed', runner, session: 's', from: 3, finishedAt: AT,
      failure: { kind: 'usage_limit', message: 'limit', resetAt: '2026-12-14T20:30:00.000Z' }, ...extra,
    })] });
    const req = raiseRequest(r, r.history[0], quotaAsk(r.history[0], 33 * 60_000), { id: 'q1', at: AT, purpose: 'quota' });
    r.status = 'waiting';
    return { r, req };
  }

  test('U3.4: the question offers Wait, Switch now and Stop in that order and only the engine gives it its purpose', () => {
    const { req } = quota();
    assert.deepEqual([req.purpose, req.options, req.to], ['quota', ['Wait', 'Switch now', 'Stop'], 'user']);
    assert.deepEqual([...QUOTA_OPTIONS], ['Wait', 'Switch now', 'Stop']);
    assert.equal(req.title, 'Settle design used 33 minutes on fable with claude-work. Wait until 20:30 UTC on 14 Dec to try this session again, switch now to a fresh session with the files, or stop the whole run?');
    const { r } = waiting({ title: 'Wait, switch now or stop?', options: [...QUOTA_OPTIONS], to: 'user' });
    assert.equal(r.requests[0].purpose, undefined, 'the same words from a step are an ordinary question');
  });

  test('U3.4: Wait and Switch now queue another attempt of the source with its workflow answer; Stop queues nothing', () => {
    for (const [option, kind] of [['Wait', 'wait'], [' switch now ', 'fresh']] as const) {
      const { r } = quota({ continues: { request: 'workflow-q', resumed: true } });
      answerRequest(r, 'q1', { option, text: 'a note' }, AT);
      assert.deepEqual(r.pending.map(({ selection: _s, ...e }) => e), [{ stepId: 's0', from: 3, answer: 'workflow-q', retry: { kind, stepIndex: 0 } }]);
      assert.equal(r.requests[0].answer?.text, 'a note');
      assert.equal(r.status, 'running');
    }
    const { r } = quota();
    const req = answerRequest(r, 'q1', { option: 'STOP', text: '' }, AT);
    assert.deepEqual([req.answer?.option, r.pending, isQuotaStop(req)], ['Stop', [], true]);
  });

  test('U3.4: text alone, another option, Decline and a forged quota question are refused', () => {
    failsWith(() => answerRequest(quota().r, 'q1', { text: 'please wait' }, AT), 400, /must choose one of: Wait, Switch now, Stop/);
    failsWith(() => answerRequest(quota().r, 'q1', { option: 'Later', text: '' }, AT), 400, /must choose one of/);
    failsWith(() => declineRequest(quota().r, 'q1'), 409, /cannot be declined: choose Wait, Switch now, Stop/);
    const notLimit = quota({ failure: { kind: 'capacity', message: 'busy' } }).r;
    assert.throws(() => answerRequest(notLimit, 'q1', { option: 'Wait', text: '' }, AT), /does not name the usage limit that raised it/);
    const forged = quota().r;
    forged.history[0].asked = 'another';
    assert.throws(() => answerRequest(forged, 'q1', { option: 'Stop', text: '' }, AT), /does not name the usage limit/);
    assert.deepEqual([forged.requests[0].status, forged.pending], ['open', []]);
  });
});

describe('continuationOf a queued call result', () => {
  const asked: CallResult = { state: 'ready', requestId: 'r1', question: { title: 'Stop the app?', options: ['stop'] }, outputs: {}, messageArtifact: '0-hold.result.md', at: AT };
  const askedAgain: CallResult = { state: 'ready', requestId: 'r2', question: { title: 'Stop it now?', options: ['stop'] }, outputs: {}, at: AT };
  const cancelled: CallResult = { state: 'failed', error: "the tool's run was cancelled", outputs: {}, at: AT };
  const ended: CallResult = { state: 'done', outputs: { url: 'gone' }, messageArtifact: '1-hold.result.md', at: AT };
  const answeredByStep1 = [{ stepIndex: 1, requestId: 'r1', option: 'stop', text: '', at: AT }];
  const retry = { stepIndex: 2, attempt: 1, maxAttempts: 3, notBefore: AT };

  function queued(call: Pick<Call, 'status' | 'result' | 'answers'>, extra: Partial<PendingStep> = {}): CallResult {
    const c: Call = { id: 'c1', tool: 'hold', input: {}, stepIndex: 0, stepName: 'Step 0', createdAt: AT, ...call };
    const r = run({ history: [record(0, { called: 'c1' }), record(1)], calls: [c] });
    const continuation = continuationOf(r, { stepId: 's0', from: 0, call: { id: 'c1', result: asked }, ...extra });
    assert.ok(continuation?.kind === 'result');
    assert.deepEqual([continuation.call, continuation.how, continuation.asking], [{ id: 'c1', tool: 'hold' }, 'called', r.history[0]]);
    return continuation.result;
  }

  test('a question nobody answered whose call has ended continues with the end', () => {
    assert.deepEqual(queued({ status: 'failed', result: cancelled, answers: [] }), cancelled);
  });

  test('a capacity retry of a question nobody answered whose call has ended continues with the end', () => {
    assert.deepEqual(queued({ status: 'failed', result: cancelled, answers: [] }, { retry }), cancelled);
  });

  test('a question whose call still holds it continues with the question', () => {
    assert.deepEqual(queued({ status: 'ready', result: asked, answers: [] }), asked);
  });

  test('a question another step answered continues with the question while the tool works on the answer', () => {
    assert.deepEqual(queued({ status: 'working', result: asked, answers: answeredByStep1 }), asked);
  });

  test('a question another step answered continues with the question after the call ends, with and without a retry: the end is that step\'s', () => {
    assert.deepEqual(queued({ status: 'done', result: ended, answers: answeredByStep1 }), asked);
    assert.deepEqual(queued({ status: 'done', result: ended, answers: answeredByStep1 }, { retry }), asked);
  });

  test('a question another step answered continues with that question when the call now holds a later one', () => {
    assert.deepEqual(queued({ status: 'ready', result: askedAgain, answers: answeredByStep1 }), asked);
  });
});
