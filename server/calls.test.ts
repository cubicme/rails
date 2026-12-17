import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Call, CallResult, Context, Request, Run, ShownTool, StepRecord, Workflow } from '../shared/types';
import { callableTools } from '../shared/calls';
import { answerCall, callerAction, childOutcome, deliver, lastShownTool, makeCall, releaseCalls } from './calls';

const AT = '2026-12-07T10:00:00.000Z';

function workflow(id: string, extra: Partial<Workflow> = {}): Workflow {
  return { id, name: id, version: 1, initialStepId: 's', variables: [], steps: [], edges: [], createdAt: AT, updatedAt: AT, ...extra };
}

const context: Context = {
  id: 'ctx',
  name: 'ctx',
  cwd: '/tmp',
  text: '',
  tools: [
    { name: 'echo', workflowId: 'wf-echo', fixed: {} },
    { name: 'echo-fixed', workflowId: 'wf-echo', fixed: { word: 'x' } },
    { name: 'self', workflowId: 'wf-top', fixed: {} },
  ],
  createdAt: AT,
  updatedAt: AT,
};

function record(index: number, extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index,
    stepId: `s${index}`,
    stepName: `Step ${index}`,
    kind: 'script',
    context: { vars: {}, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: AT,
    status: 'succeeded',
    exitCode: 0,
    artifactsOut: [],
    ...extra,
  };
}

function run(extra: Partial<Run> = {}): Run {
  return {
    id: 'r1',
    workflowId: 'wf-top',
    workflow: workflow('wf-top'),
    contextId: 'ctx',
    context,
    request: '',
    variables: {},
    current: { vars: {}, artifacts: [] },
    status: 'running',
    pending: [],
    joins: {},
    pauseRequested: false,
    history: [record(0), record(1)],
    requests: [],
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

const ready: CallResult = { state: 'ready', requestId: 'q1', question: { title: 'Stop the app?', options: ['stop'] }, outputs: {}, at: AT };

function holdingCall(extra: Partial<Call> = {}): Call {
  return { id: 'c1', tool: 'hold', workflowId: 'wf-hold', input: {}, stepIndex: 0, stepName: 'Step 0', childRunId: 'child', status: 'ready', result: ready, answers: [], createdAt: AT, ...extra };
}

function request(extra: Partial<Request> = {}): Request {
  return { id: 'q1', runId: 'child', stepIndex: 0, stepName: 'Hold', title: 'Stop the app?', options: ['stop'], to: 'caller', status: 'open', createdAt: AT, ...extra };
}

describe('makeCall', () => {
  test('a call to a tool of the context is stored working and its record waits on it', () => {
    const r = run();
    const call = makeCall(r, r.history[0], { ok: true, tool: ' Echo ', input: { word: 'hi' } }, { id: 'c1', at: AT });
    assert.deepEqual(call, { id: 'c1', tool: ' Echo ', workflowId: 'wf-echo', input: { word: 'hi' }, stepIndex: 0, stepName: 'Step 0', status: 'working', waiter: 0, answers: [], createdAt: AT });
    assert.deepEqual(r.calls, [call]);
    assert.equal(r.history[0].called, 'c1');
    assert.deepEqual(r.pending, []);
  });

  test('each refusal stores the call failed and continues the step at once with the reason', () => {
    const cases: [string, Run, Parameters<typeof makeCall>[2], RegExp][] = [
      ['unread line', run(), { ok: false, tool: '', problem: 'the CALL line names no tool' }, /^the CALL line names no tool$/],
      ['unknown tool', run(), { ok: true, tool: 'nope', input: {} }, /^no tool is called "nope" in this run's context \(tools: "echo", "echo-fixed"\)$/],
      [
        'unknown tool at the deepest level',
        run({ workflowId: 'wf-3', parent: { runId: 'p', callId: 'k', tool: 't', chain: ['wf-1', 'wf-2'] } }),
        { ok: true, tool: 'nope', input: {} },
        /^no tool is called "nope" in this run's context \(tools: none\)$/,
      ],
      ['fixed input', run(), { ok: true, tool: 'echo-fixed', input: { word: 'y' } }, /^tool "echo-fixed" fixes "word"; a caller may not set it$/],
      [
        'fourth level',
        run({ workflowId: 'wf-3', parent: { runId: 'p', callId: 'k', tool: 't', chain: ['wf-1', 'wf-2'] } }),
        { ok: true, tool: 'echo', input: {} },
        /^calls nest at most 3 levels, and this run is level 3$/,
      ],
      ['cycle', run(), { ok: true, tool: 'self', input: {} }, /^tool "self" would call itself through the chain$/],
      [
        'cycle through a parent',
        run({ workflowId: 'wf-2', parent: { runId: 'p', callId: 'k', tool: 't', chain: ['wf-echo'] } }),
        { ok: true, tool: 'echo', input: {} },
        /^tool "echo" would call itself through the chain$/,
      ],
    ];
    for (const [label, r, line, reason] of cases) {
      const call = makeCall(r, r.history[1], line, { id: 'c1', at: AT });
      assert.equal(call.status, 'failed', label);
      assert.equal(call.waiter, undefined, label);
      assert.equal(call.childRunId, undefined, label);
      assert.equal(call.result?.state, 'failed', label);
      assert.match((call.result as { error: string }).error, reason, label);
      assert.deepEqual(r.pending, [{ stepId: 's1', from: 1, call: { id: 'c1', result: call.result } }], label);
    }
  });

  test('the refusal and the tool listing agree: a tool is refused for nesting exactly when it is not listed', () => {
    const levels = [run(), run({ workflowId: 'wf-2', parent: { runId: 'p', callId: 'k', tool: 't', chain: ['wf-echo'] } }), run({ workflowId: 'wf-3', parent: { runId: 'p', callId: 'k', tool: 't', chain: ['wf-1', 'wf-2'] } })];
    for (const r of levels) {
      const listed = callableTools(r).map((t) => t.name);
      for (const tool of r.context.tools!) {
        const copy = structuredClone(r);
        const call = makeCall(copy, copy.history[1], { ok: true, tool: tool.name, input: {} }, { id: 'c1', at: AT });
        assert.equal(call.status !== 'failed', listed.includes(tool.name), `${tool.name} at level ${r.workflowId}`);
      }
    }
  });
});

describe('answerCall', () => {
  test('an answer to a holding call is logged for the child, the call works again and the record waits', () => {
    const r = run({ calls: [holdingCall()] });
    answerCall(r, r.history[1], { ok: true, call: 'c1', request: 'q1', option: 'STOP', text: '' }, AT);
    const call = r.calls![0];
    assert.deepEqual(call.answers, [{ stepIndex: 1, requestId: 'q1', option: 'stop', text: '', at: AT }]);
    assert.equal(call.status, 'working');
    assert.equal(call.waiter, 1);
    assert.deepEqual(r.history[1].answered, { call: 'c1' });
    assert.deepEqual(r.pending, []);
  });

  test('each refusal leaves the call as it was and continues the step at once with the reason', () => {
    const cases: [string, Call[], Parameters<typeof answerCall>[2], RegExp][] = [
      ['unread line', [holdingCall()], { ok: false, call: '', problem: 'the ANSWER line names no call' }, /^the ANSWER line names no call$/],
      ['unknown call', [holdingCall()], { ok: true, call: 'c9', request: 'q1', text: 'go' }, /^this run has no call c9$/],
      ['not ready', [holdingCall({ status: 'working', waiter: 0 })], { ok: true, call: 'c1', request: 'q1', option: 'stop', text: '' }, /is working; only a call whose tool holds can be answered/],
      [
        'an earlier question',
        [holdingCall()],
        { ok: true, call: 'c1', request: 'q0', option: 'stop', text: '' },
        /^call c1 of tool "hold" now asks request q1 \("Stop the app\?"\); this answer names request q0, which it no longer asks$/,
      ],
      ['bad option', [holdingCall()], { ok: true, call: 'c1', request: 'q1', option: 'restart', text: '' }, /must choose one of: stop/],
      ['blank text', [holdingCall()], { ok: true, call: 'c1', request: 'q1', text: '  ' }, /must choose one of: stop, or give its own text/],
    ];
    for (const [label, calls, line, reason] of cases) {
      const r = run({ calls: structuredClone(calls) });
      answerCall(r, r.history[1], line, AT);
      assert.deepEqual(r.calls, calls, label);
      assert.match(r.history[1].answered?.error ?? '', reason, label);
      assert.equal(r.pending.length, 1, label);
      assert.equal(r.pending[0].from, 1, label);
      assert.equal(r.pending[0].call?.result.state, 'failed', label);
    }
  });
});

describe('deliver', () => {
  test('the call takes the state and the waiter continues with the result', () => {
    const r = run({ calls: [holdingCall({ status: 'working', waiter: 1, result: undefined })] });
    const done: CallResult = { state: 'done', outputs: { url: 'u' }, messageArtifact: '1-hold.result.md', at: AT };
    deliver(r, r.calls![0], done);
    assert.deepEqual([r.calls![0].status, r.calls![0].result, r.calls![0].waiter], ['done', done, undefined]);
    assert.deepEqual(r.pending, [{ stepId: 's1', from: 1, call: { id: 'c1', result: done } }]);
  });
});

describe('childOutcome', () => {
  const child = (extra: Partial<Run>) =>
    run({
      id: 'child',
      workflow: workflow('wf-hold', { outputs: [{ name: 'url' }, { name: 'pid' }] }),
      current: { vars: { url: 'http://x', other: '1' }, artifacts: [] },
      history: [record(0, { messageArtifact: '0-hold.md' }), record(1, { messageArtifact: '1-end.md' }), record(2)],
      ...extra,
    });
  const working = holdingCall({ status: 'working', waiter: 0, result: undefined });

  test('gone, done, failed and cancelled end the call; the outputs are the declared ones that are set', () => {
    assert.deepEqual(childOutcome(undefined, working, AT), { result: { state: 'failed', error: "the tool's run is gone", outputs: {}, at: AT } });
    assert.deepEqual(childOutcome(child({ status: 'done' }), working, AT), { result: { state: 'done', outputs: { url: 'http://x' }, at: AT }, childMessage: '1-end.md' });
    assert.deepEqual(childOutcome(child({ status: 'failed', error: 'step exited 1' }), working, AT)?.result, { state: 'failed', error: 'step exited 1', outputs: { url: 'http://x' }, at: AT });
    assert.deepEqual(childOutcome(child({ status: 'cancelled' }), working, AT)?.result, { state: 'failed', error: "the tool's run was cancelled", outputs: { url: 'http://x' }, at: AT });
  });

  test('a hold on a request to the caller that no step answered makes the call ready; otherwise nothing', () => {
    const holding = child({ status: 'waiting', requests: [request({ stepIndex: 0 })] });
    assert.deepEqual(childOutcome(holding, working, AT), {
      result: { state: 'ready', requestId: 'q1', question: { title: 'Stop the app?', options: ['stop'] }, outputs: { url: 'http://x' }, at: AT },
      childMessage: '0-hold.md',
    });
    const answered = { ...working, answers: [{ stepIndex: 1, requestId: 'q1', option: 'stop', text: '', at: AT }] };
    assert.equal(childOutcome(holding, answered, AT), undefined);
    assert.equal(childOutcome(child({ status: 'waiting', requests: [request({ to: 'user' })] }), working, AT), undefined);
    assert.equal(childOutcome(child({ status: 'running' }), working, AT), undefined);
    const questions = [{ title: 'Platform?', options: ['iOS', 'Android'] }];
    const grouped = child({ status: 'waiting', requests: [request({ title: 'Choose', options: [], questions })] });
    assert.deepEqual(childOutcome(grouped, working, AT)?.result, { state: 'ready', requestId: 'q1', question: { title: 'Choose', options: [], questions }, outputs: { url: 'http://x' }, at: AT });
  });

  test("the message is of the step that ended last; for a failed run, of the step whose end failed it, else none; for an older failed run, of its last failed step", () => {
    const later = '2026-12-07T10:00:05.000Z';
    const history = [record(0, { messageArtifact: '0-split.md' }), record(1, { messageArtifact: '1-deploy.md', status: 'failed', finishedAt: later }), record(2, { messageArtifact: '2-check.md', finishedAt: AT })];
    assert.equal(childOutcome(child({ status: 'done', history }), working, AT)?.childMessage, '1-deploy.md');
    const checkLast = history.map((r) => (r.index === 2 ? { ...r, finishedAt: '2026-12-07T10:00:09.000Z' } : r));
    assert.equal(childOutcome(child({ status: 'done', history: checkLast }), working, AT)?.childMessage, '2-check.md');
    assert.equal(childOutcome(child({ status: 'failed', failedStep: 1, history: checkLast }), working, AT)?.childMessage, '1-deploy.md');
    assert.equal(childOutcome(child({ status: 'failed', failedStep: null, history: checkLast }), working, AT)?.childMessage, undefined, 'no record ended the run: no message');
    assert.equal(childOutcome(child({ status: 'failed', history: checkLast }), working, AT)?.childMessage, '1-deploy.md', 'stored before failedStep');
    const noneFailed = checkLast.map((r) => ({ ...r, status: 'succeeded' as const }));
    assert.equal(childOutcome(child({ status: 'failed', history: noneFailed }), working, AT)?.childMessage, undefined, 'stored before failedStep, no failed step');
  });
});

describe('releaseCalls', () => {
  test('a holding call and a working one are released and wait no more; ended calls stay', () => {
    const r = run({
      calls: [
        holdingCall({ id: 'a' }),
        holdingCall({ id: 'b', status: 'working', waiter: 1 }),
        holdingCall({ id: 'c', status: 'done' }),
        holdingCall({ id: 'd', status: 'failed' }),
      ],
    });
    releaseCalls(r, AT);
    assert.deepEqual(r.calls!.map((c) => [c.id, c.status, c.waiter]), [
      ['a', 'released', undefined],
      ['b', 'released', undefined],
      ['c', 'done', undefined],
      ['d', 'failed', undefined],
    ]);
  });
});

describe('callerAction', () => {
  const parentRef = { runId: 'r1', callId: 'c1', tool: 'hold', chain: ['wf-top'] };
  const child = (extra: Partial<Run> = {}) =>
    run({ id: 'child', workflowId: 'wf-hold', workflow: workflow('wf-hold', { release: 'Stop' }), parent: parentRef, status: 'waiting', requests: [request()], ...extra });

  test('the caller or its call gone, or released before the child ever asked its caller: cancel', () => {
    assert.equal(callerAction(child(), undefined)?.kind, 'cancel');
    assert.equal(callerAction(child(), run({ calls: [] }))?.kind, 'cancel');
    const released = run({ status: 'cancelled', calls: [holdingCall({ status: 'released' })] });
    assert.deepEqual(callerAction(child({ requests: [] }), released), { kind: 'cancel', reason: 'released: the calling run is cancelled' });
    for (const [kind, end] of [['failure', 'failed'], ['cancel', 'cancelled']] as const) {
      const ending = { ...released, status: 'running' as const, ending: { kind, at: new Date(0).toISOString() } };
      assert.deepEqual(callerAction(child({ requests: [] }), ending), { kind: 'cancel', reason: `released: the calling run is ${end}` }, 'its steps are still being stopped');
    }
    assert.equal(callerAction(child({ requests: [request({ to: 'user' })] }), released)?.kind, 'cancel', "a person's request is no hold");
  });

  test('released: each open caller request gets the release answer, as an option when it names one, whatever the call last saw', () => {
    for (const saw of ['ready', 'working'] as const) {
      const released = run({ status: 'done', calls: [holdingCall({ status: 'released', ...(saw === 'working' ? { result: undefined } : {}) })] });
      assert.deepEqual(callerAction(child(), released), { kind: 'answer', answers: [{ requestId: 'q1', input: { option: 'stop', text: '' } }] }, saw);
    }
    const released = run({ status: 'done', calls: [holdingCall({ status: 'released' })] });
    const free = child({ requests: [request({ options: [] })] });
    assert.deepEqual(callerAction(free, released), { kind: 'answer', answers: [{ requestId: 'q1', input: { text: 'Stop' } }] });
    const answeredNotTaken = run({ status: 'cancelled', calls: [holdingCall({ status: 'released', answers: [{ stepIndex: 1, requestId: 'q1', text: 'restart', at: AT }] })] });
    assert.deepEqual(callerAction(child(), answeredNotTaken), { kind: 'answer', answers: [{ requestId: 'q1', input: { option: 'stop', text: '' } }] }, 'an answer the child has not taken yields to the release answer');
    assert.equal(callerAction(child({ requests: [request({ status: 'answered' })] }), released), undefined, 'a child that took an answer from its caller goes on');
    assert.match((callerAction(child({ workflow: workflow('wf-hold') }), released) as { reason: string }).reason, /has no release answer/);
  });

  test("otherwise each open caller request that a step answered gets that answer; a person's request is left alone", () => {
    const answered = run({ calls: [holdingCall({ status: 'working', waiter: 1, answers: [{ stepIndex: 1, requestId: 'q1', option: 'stop', text: 'done', at: AT }] })] });
    assert.deepEqual(callerAction(child(), answered), { kind: 'answer', answers: [{ requestId: 'q1', input: { option: 'stop', text: 'done' } }] });
    assert.equal(callerAction(child(), run({ calls: [holdingCall()] })), undefined);
    assert.equal(callerAction(child({ requests: [request({ to: 'user' })] }), answered), undefined);
    assert.equal(callerAction(run(), answered), undefined, 'a run without a caller has nothing to do');
  });
});

describe('lastShownTool', () => {
  const echo = context.tools![0];
  const shown = (version: number, name = 'echo'): ShownTool => ({ name, workflowId: 'wf-echo', version });
  const answered = (resumed: boolean): Partial<StepRecord> => ({ continues: { request: 'q1', resumed } });

  test("finds the tool in the record's own listing by workflow and by name, ignoring case and outer spaces", () => {
    const history = [record(0, { tools: [shown(5, 'echo-fixed'), shown(3, ' Echo ')] })];
    assert.deepEqual(lastShownTool(history, 0, echo), shown(3, ' Echo '));
  });

  test('finds the tool in the record whose session a continuation resumed', () => {
    const history = [record(0, { tools: [shown(1)] }), record(1, { tools: [], from: 0, ...answered(true) })];
    assert.deepEqual(lastShownTool(history, 1, echo), shown(1));
  });

  test('finds the tool in the original attempt of a first retry that resumed its session', () => {
    const history = [record(0, { tools: [shown(1)] }), record(1, { tools: [], retry: { of: 0, attempt: 1, resumed: true } })];
    assert.deepEqual(lastShownTool(history, 1, echo), shown(1));
  });

  test('finds the tool in the attempt before a later retry that resumed its session, not in the original attempt', () => {
    const history = [
      record(0, { tools: [shown(1)] }),
      record(1, { tools: [shown(2)], retry: { of: 0, attempt: 1, resumed: true } }),
      record(2, { tools: [], retry: { of: 0, attempt: 2, resumed: true } }),
    ];
    assert.deepEqual(lastShownTool(history, 2, echo), shown(2));
  });

  test('a quota retry uses the tool listing of its immediate source only when the session resumes', () => {
    for (const kind of ['fresh', 'wait'] as const) {
      for (const resumed of [true, false]) {
        const history = [record(0, { tools: [shown(3)] }), record(1, { tools: [], retry: { kind, of: 0, resumed } })];
        assert.deepEqual(lastShownTool(history, 1, echo), resumed ? shown(3) : undefined);
      }
    }
  });

  test('the newer listing of a session wins over an older one', () => {
    const history = [
      record(0, { tools: [shown(1)] }),
      record(1, { tools: [shown(2)], from: 0, ...answered(true) }),
      record(2, { tools: [], from: 1, ...answered(true) }),
    ];
    assert.deepEqual(lastShownTool(history, 2, echo), shown(2));
  });

  test('passes a resumed record that has no listing', () => {
    const history = [record(0, { tools: [shown(1)] }), record(1, { from: 0, ...answered(true) })];
    assert.deepEqual(lastShownTool(history, 1, echo), shown(1));
  });

  test('stops at a record that started a fresh session', () => {
    const continued = [record(0, { tools: [shown(1)] }), record(1, { tools: [], from: 0, ...answered(false) })];
    assert.equal(lastShownTool(continued, 1, echo), undefined);
    const retried = [record(0, { tools: [shown(1)] }), record(1, { tools: [], retry: { of: 0, attempt: 1, resumed: false } })];
    assert.equal(lastShownTool(retried, 1, echo), undefined);
  });

  test('stops at a resumed record with no link to an earlier record', () => {
    const noFrom = [record(0, { tools: [shown(1)] }), record(1, { tools: [], ...answered(true) })];
    assert.equal(lastShownTool(noFrom, 1, echo), undefined);
    const notEarlier = [record(0, { tools: [shown(1)] }), record(1, { tools: [], from: 1, ...answered(true) })];
    assert.equal(lastShownTool(notEarlier, 1, echo), undefined);
  });
});
