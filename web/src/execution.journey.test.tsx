// The run page as the owner sees steps that stop, cannot be told, are lost or wait to be closed, and the run's name. The page shows
// what the server reports (RunView.standing, TerminalView) and sends the owner's input with what it showed. It decides nothing about
// whether work runs.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/execution.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { RunView, StepStanding, TerminalView, WaitingClose } from '../../shared/api';
import type { Run, Step, StepRecord, Workflow } from '../../shared/types';
import { button, click, mountApp, type, waitFor, type MountedApp } from './testing/app';
import { failure, held, serveFakeApi, type Handler } from './testing/fakeApi';

const at = '2026-12-18T09:00:00.000Z';
const v2 = '2026-12-18T09:00:05.000Z';
const next = '2026-12-18T09:01:00.000Z';

const step = (id: string, name: string, kind: Step['kind'] = 'script'): Step => ({ id, name, kind, model: '', dispatch: '', script: 'make', position: { x: 0, y: 0 } });
const build: Workflow = {
  id: 'w1', name: 'build', version: 2, initialStepId: 'a', variables: [], edges: [], createdAt: at, updatedAt: at,
  steps: [step('a', 'Compile'), step('b', 'Test'), step('c', 'Lint')],
};

function rec(index: number, stepId: string, over: Partial<StepRecord> = {}): StepRecord {
  const { name, kind } = build.steps.find((s) => s.id === stepId)!;
  return {
    index, stepId, stepName: name, kind, context: { vars: {}, artifacts: [] }, protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: at, status: 'running', artifactsOut: [], ...over,
  };
}

function runOf(over: Partial<RunView>): RunView {
  return {
    execution: 'supervised', id: 'r1', workflowId: 'w1', workflow: build, contextId: 'c1',
    context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
    request: 'Build it', variables: {}, current: { vars: {}, artifacts: [] }, status: 'running', pending: [], joins: {},
    pauseRequested: false, history: [], requests: [], createdAt: at, updatedAt: at, ...over,
  };
}

const none: TerminalView = { runId: 'r1', revision: 1, state: 'connected', actions: ['attach'], attachCommand: 'tmux -S /s attach', closes: [] };

let app: MountedApp | undefined;
let asked: string[] = [];
let answer = true;
beforeEach(() => {
  asked = [];
  answer = true;
  window.confirm = (text?: string) => {
    asked.push(String(text));
    return answer;
  };
});
afterEach(() => {
  app?.unmount();
  app = undefined;
});

function serve(run: () => Run | Response, routes: Record<string, Handler> = {}) {
  return serveFakeApi({
    'GET /api/runs/r1': () => run(),
    'GET /api/requests': () => [],
    'GET /api/runs/r1/terminal': () => none,
    'GET /api/runs/r1/steps/0/log': () => ({ runId: 'r1', index: 0, log: '' }),
    'GET /api/workflows': () => [build],
    'GET /api/contexts': () => [runOf({}).context],
    ...routes,
  });
}

const header = () => document.querySelector('.run-header')!;
const standings = () => [...document.querySelectorAll('.step-standing')].map((n) => n.textContent ?? '');
const historyItem = (index: number) => document.querySelectorAll('.history-item')[index]!;
const writes = (api: ReturnType<typeof serve>) => api.sent.filter((r) => !r.route.startsWith('GET '));

test('1: Cancel with a stop pending shows the run as stopping, then cancelled after a poll; Pause and Resume are off, Cancel stays', async () => {
  const stopping: StepStanding = { index: 0, attemptId: 'a0', phase: 'stopping', actions: [] };
  let run: RunView = runOf({ history: [rec(0, 'a', { attempt: undefined })] });
  const api = serve(() => run, {
    'POST /api/runs/r1/cancel': () => (run = runOf({ ending: { kind: 'cancel', at: v2 }, updatedAt: v2, history: [rec(0, 'a')], standing: [stopping] })),
  });
  app = await mountApp('/runs/r1');
  await click(await waitFor(() => button('Cancel', header()), 'Cancel'));
  assert.match(asked[0], /running steps are stopped/);
  await waitFor(() => header().querySelector('.run-stopping'), 'the stopping badge');
  assert.match(header().textContent!, /running\s*stopping/);
  assert.match(document.querySelector('.run-ending')!.textContent!, /Cancelling: Rails stops #0 Compile, and the run has ended once it has\./);
  assert.match(document.querySelector('.current-steps')!.textContent!, /Compile \(stopping\)/);
  assert.match(historyItem(0).querySelector('.history-head')!.textContent!, /running\s*stopping/);
  assert.deepEqual([button('Pause', header())!.disabled, button('Resume', header())!.disabled, button('Cancel', header())!.disabled], [true, true, false]);
  run = runOf({ status: 'cancelled', error: undefined, updatedAt: next, history: [rec(0, 'a', { status: 'failed', error: 'cancelled', finishedAt: next })] });
  await waitFor(() => !header().querySelector('.run-stopping') && header().textContent!.includes('cancelled'), 'the cancelled run', 4000);
  assert.equal(document.querySelector('.run-ending'), null);
  assert.deepEqual(writes(api).map((r) => r.route), ['POST /api/runs/r1/cancel']);
});

test('1: a failing run says why while its steps stop, and offers no Cancel, which could not change it', async () => {
  serve(() => runOf({ ending: { kind: 'failure', reason: 'step exited 3', at }, error: 'step exited 3', history: [rec(0, 'a', { status: 'failed', exitCode: 3 }), rec(1, 'b')], standing: [{ index: 1, attemptId: 'b1', phase: 'stopping', actions: [] }] }));
  app = await mountApp('/runs/r1');
  const ending = await waitFor(() => document.querySelector('.run-ending'), 'the ending');
  assert.match(ending.textContent!, /Failing: step exited 3\. Rails stops #1 Test/);
  assert.deepEqual([button('Pause', header())!.disabled, button('Resume', header())!.disabled, button('Cancel', header())!.disabled], [true, true, true]);
});

const unknown = (actions: StepStanding['actions']): StepStanding => ({
  index: 0, attemptId: 'a0', phase: 'running', actions,
  wait: { kind: 'unknown', reason: 'the lock file of this step was removed, so its end cannot be proven', since: at, nextCheckAt: next },
});

test('2: an attempt Rails cannot tell about shows the reason, since when and the next check; confirm only when offered, sent with the attempt and the version shown', async () => {
  let run = runOf({ history: [rec(0, 'a')], standing: [unknown([])] });
  const api = serve(() => run, {
    'POST /api/runs/r1/steps/0/confirm-ended': () => (run = runOf({ status: 'failed', updatedAt: next, error: 'lost: confirmed', history: [rec(0, 'a', { status: 'failed' })], standing: [{ index: 0, attemptId: 'a0', phase: 'lost', evidence: 'operator', actions: [] }] })),
  });
  app = await mountApp('/runs/r1');
  const [shown] = await waitFor(() => (standings().length ? standings() : undefined), 'the notice');
  assert.match(shown, /#0 Compile \(running\): Rails cannot tell whether it still runs\./);
  assert.match(shown, /the lock file of this step was removed/);
  assert.match(shown, /Rails looks again by itself at/);
  assert.match(shown, /Cancel stops it\./);
  assert.equal(button('Confirm it ended'), undefined, 'not offered by the server');

  run = runOf({ history: [rec(0, 'a')], standing: [unknown(['confirm-ended'])], updatedAt: v2 });
  const confirm = await waitFor(() => button('Confirm it ended'), 'the offer', 4000);
  assert.match(standings()[0], /found nothing of it running/);
  answer = false;
  await click(confirm);
  assert.match(asked.at(-1)!, /Confirm that step #0 Compile has ended\?/);
  assert.match(asked.at(-1)!, /second process that does the same work/);
  assert.deepEqual(writes(api), [], 'nothing is sent when the owner declines');
  answer = true;
  await click(button('Confirm it ended')!);
  await waitFor(() => header().textContent!.includes('failed'), 'the confirmed end');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/steps/0/confirm-ended'), [{ attemptId: 'a0', expectedUpdatedAt: v2 }]);
  assert.match(standings()[0], /You confirmed that it ended\./);
});

test('2: a refused confirmation is shown, and the page goes on with the run as it is now', async () => {
  serve(() => runOf({ history: [rec(0, 'a')], standing: [unknown(['confirm-ended'])] }), {
    'POST /api/runs/r1/steps/0/confirm-ended': () => failure(409, 'process 4242 of this step still runs'),
  });
  app = await mountApp('/runs/r1');
  await click(await waitFor(() => button('Confirm it ended'), 'the offer'));
  await waitFor(() => document.body.textContent?.includes('process 4242 of this step still runs'), 'the refusal');
});

test('3: a lost step and a real exit 137 read differently, and a loss warns before Resume and before Re-run', async () => {
  const lost: StepStanding = { index: 1, attemptId: 'b1', phase: 'lost', evidence: 'released', actions: [] };
  const run = runOf({
    status: 'failed', error: 'lost: this step ended without a result', updatedAt: v2,
    history: [
      rec(0, 'a', { status: 'failed', exitCode: 137, finishedAt: at }),
      rec(1, 'b', { status: 'failed', error: 'lost: this step ended without a result', finishedAt: at }),
    ],
    standing: [lost],
    resumePoint: { pending: [{ stepId: 'b', retry: { kind: 'fresh', stepIndex: 1 } }], joins: {}, reopen: [] },
  });
  const api = serve(() => run, { 'GET /api/runs/r1/steps/1/log': () => ({ runId: 'r1', index: 1, log: '' }) });
  app = await mountApp('/runs/r1');
  await waitFor(() => document.querySelectorAll('.history-item').length === 2, 'the history');
  const exit = (i: number) => [...historyItem(i).querySelectorAll('dt')].find((d) => d.textContent === 'Exit code')!.nextElementSibling!.textContent;
  assert.deepEqual([exit(0), exit(1)], ['137', 'none: lost (released)']);
  assert.equal(historyItem(0).querySelector('.phase-lost'), null);
  assert.ok(historyItem(1).querySelector('.badge.phase-lost'));
  const [notice] = standings();
  assert.match(notice, /#1 Test \(lost\): Lost: it ended without a result\./);
  assert.match(notice, /Rails cannot see such a tool/);
  assert.match(notice, /make sure that nothing it started still runs, and that repeating its work is safe/);

  await click(button('Resume', header())!);
  const confirm = await waitFor(() => document.querySelector('.resume-confirm'), 'the Resume confirmation');
  assert.match(confirm.querySelector('.resume-lost')!.textContent!, /#1 Test was lost\. Before you resume or re-run, make sure that nothing it started still runs/);
  answer = false;
  await click(button('Re-run', header())!);
  assert.match(asked.at(-1)!, /Re-run starts a separate run that does all of its work again\.\n\n#1 Test was lost\./);
  assert.equal(app.location(), '/runs/r1', 'declined: nothing is filled');
  answer = true;
  await click(button('Re-run', header())!);
  assert.match(app.location(), /^\/runs\?rerun=r1/);
  assert.deepEqual(writes(api), []);
  app.unmount();
  app = undefined;
});

test('6: an old failed run stays readable, says why it cannot resume even with a saved point, offers no confirmation, and calls Re-run separate work', async () => {
  const api = serve(() => runOf({
    execution: undefined, status: 'failed', error: 'step exited 137',
    history: [rec(0, 'a', { status: 'failed', exitCode: 137, finishedAt: at })],
    resumePoint: { pending: [{ stepId: 'a', retry: { kind: 'fresh', stepIndex: 0 } }], joins: {}, reopen: [] },
  }));
  app = await mountApp('/runs/r1');
  const why = await waitFor(() => document.querySelector('.resume-refused'), 'the refusal');
  assert.match(why.textContent!, /predates supervised execution\. Check for unfinished work before starting a new run/);
  assert.match(why.textContent!, /as a separate run: it\s+repeats all the work, and its outside effects, from the start/);
  assert.equal(button('Resume', header())!.disabled, true);
  assert.equal(button('Confirm it ended'), undefined);
  assert.equal(button('Re-run', header())!.disabled, false);
  assert.match(historyItem(0).textContent!, /Exit code137/);
  assert.deepEqual(writes(api), []);
});

test('7: a launch with a problem says why and what is safe, and offers no confirmation', async () => {
  serve(() => runOf({
    history: [rec(0, 'a'), rec(1, 'b')],
    standing: [
      { index: 0, attemptId: 'a0', phase: 'launching', unclaimed: true, actions: [], wait: { kind: 'launch', reason: 'the original terminal is unreachable, and Rails does not bring it back for this run: another server listens on its socket', nextCheckAt: next } },
      { index: 1, attemptId: 'b1', phase: 'stopping', unclaimed: true, actions: [], wait: { kind: 'unknown', reason: 'the launch could not be withdrawn: EACCES. Rails tries again by itself', since: at, nextCheckAt: next } },
    ],
  }));
  app = await mountApp('/runs/r1');
  const [launch, withdrawal] = await waitFor(() => (standings().length === 2 ? standings() : undefined), 'both notices');
  assert.match(launch, /#0 Compile \(launching\): No terminal has started it yet\./);
  assert.match(launch, /does not bring it back for this run/);
  assert.match(launch, /A launch may still arrive.*cannot be confirmed by hand.*Cancel withdraws it\./);
  assert.match(withdrawal, /#1 Test \(stopping\): Rails cannot tell whether it still runs\./);
  assert.match(withdrawal, /Rails withdraws it by itself\./);
  assert.equal(button('Confirm it ended'), undefined);
  assert.match(document.querySelector('.current-steps')!.textContent!, /Compile \(launching\)Test \(stopping\)/);
});

// review-30-limit (recovery-guidance). The page says what the domain counts: more launches, the last one, and after the withdrawal
// that only Resume starts the step again. The reason is shown as it is and not read.
test('9: a waiting launch says how many more Rails sends; the last says it withdraws it then, and a failed run that never started it offers Resume', async () => {
  const reason = "another terminal server listens at /s, and Rails does not use it: process 9, which was made at /s-elsewhere. It is not Rails' server, so leave it alone. Rails opens nothing there, and can use this path again once whoever runs that server takes it away from it";
  const launching = (sendsLeft: number): StepStanding => ({ index: 0, attemptId: 'a0', phase: 'launching', unclaimed: true, actions: [], wait: { kind: 'launch', reason, nextCheckAt: next, sendsLeft } });
  let run = runOf({ history: [rec(0, 'a')], standing: [launching(2)] });
  serve(() => run);
  app = await mountApp('/runs/r1');
  let [shown] = await waitFor(() => (standings().length ? standings() : undefined), 'the notice');
  assert.ok(shown.includes(reason), 'the reason as it is');
  assert.match(shown, /Rails sends it again at .*, up to 2 more times\./);
  assert.match(shown, /Rails tries again by itself\./);
  assert.match(shown, /Cancel withdraws it\./);

  run = runOf({ history: [rec(0, 'a')], standing: [launching(1)], updatedAt: v2 });
  [shown] = await waitFor(() => (standings()[0]?.includes('one more time') ? standings() : undefined), 'one more', 4000);
  assert.match(shown, /Rails sends it again at .*, one more time\./);

  run = runOf({ history: [rec(0, 'a')], standing: [launching(0)], updatedAt: next });
  [shown] = await waitFor(() => (standings()[0]?.includes('last launch') ? standings() : undefined), 'the last one', 4000);
  assert.match(shown, /This was the last launch that Rails sends\. Rails withdraws it at .*, unless it starts before\./);
  assert.match(shown, /Rails sends it no more\. Unless a launch already sent starts it, Rails withdraws it, the step never starts and the run fails\./);
  assert.match(shown, /Resume the failed run, if it offers that, to launch it again\./);
  assert.match(shown, /Cancel withdraws it now\./);
  assert.doesNotMatch(shown, /tries again|looks again/, 'no retry promised after the last');
  assert.equal(button('Cancel', header())!.disabled, false);

  const error = `could not start step: no terminal started it after 5 tries. The last one: ${reason}`;
  run = runOf({
    status: 'failed', error, updatedAt: '2026-12-18T09:02:00.000Z',
    history: [rec(0, 'a', { status: 'failed', error, finishedAt: next })],
    standing: [{ index: 0, attemptId: 'a0', phase: 'never-started', actions: [] }],
    resumePoint: { pending: [{ stepId: 'a', retry: { kind: 'fresh', stepIndex: 0 } }], joins: {}, reopen: [] },
  });
  const hint = await waitFor(() => document.querySelector('.resume-hint'), 'the Resume hint', 4000);
  assert.match(hint.textContent!, /#0 Compile never started: nothing of it ran, and Rails does not try again by itself\. Put right what the error names, then Resume starts it again in this run\./);
  assert.doesNotMatch(document.querySelector('.run-error')!.textContent!, /tries again|Cancel/);
  assert.deepEqual([button('Resume', header())!.disabled, button('Cancel', header())!.disabled], [false, true]);

  // A step that never started earlier, and that this Resume does not start again (it was started again already), is not promised.
  run = {
    ...run, updatedAt: '2026-12-18T09:02:30.000Z', error: 'step exited 3',
    history: [rec(0, 'a', { status: 'failed', error, finishedAt: next }), rec(1, 'a', { status: 'failed', exitCode: 3, finishedAt: next })],
    resumePoint: { pending: [{ stepId: 'a', retry: { kind: 'fresh', stepIndex: 1 } }], joins: {}, reopen: [] },
  };
  await waitFor(() => (document.querySelector('.resume-hint') ? undefined : true), 'no hint for the earlier step', 4000);
  assert.equal(button('Resume', header())!.disabled, false, 'control: Resume is offered');

  // Without a recovery point that starts it again, nothing promises Resume.
  run = { ...run, resumePoint: null, updatedAt: '2026-12-18T09:03:00.000Z' };
  await waitFor(() => (document.querySelector('.resume-refused') ? true : undefined), 'Resume refused', 4000);
  assert.equal(document.querySelector('.resume-hint'), null);
});

// review-31 (recovery-guidance). After Cancel of a launch that waits, the server shows the reason without a send count or send time: Rails
// sends no more and withdraws it now. The page says that, and that a launch sent before may still start it first, and not that Rails
// sends it again or tries again. A withdrawal that failed (test 7) still has its own time to look again.
test('9: a waiting launch that the run stops says that Rails withdraws it, and promises no further launch', async () => {
  const reason = "another terminal server listens at /s, and Rails does not use it: process 9, which was made at /s-elsewhere. It is not Rails' server, so leave it alone. Rails opens nothing there, and can use this path again once whoever runs that server takes it away from it";
  serve(() => runOf({
    ending: { kind: 'cancel', at: v2 }, updatedAt: v2, history: [rec(0, 'a')],
    standing: [{ index: 0, attemptId: 'a0', phase: 'stopping', unclaimed: true, actions: [], wait: { kind: 'launch', reason } }],
  }));
  app = await mountApp('/runs/r1');
  const [shown] = await waitFor(() => (standings().length ? standings() : undefined), 'the notice');
  assert.match(shown, /#0 Compile \(stopping\): No terminal has started it yet\./);
  assert.ok(shown.includes(reason), 'the reason as it is');
  assert.match(shown, /A launch may still arrive, so nothing else starts in its place and its end cannot be confirmed by hand\./);
  assert.match(shown, /Rails sends it no more and withdraws it by itself\. If a launch that was sent before starts it first, Rails stops it\./);
  assert.doesNotMatch(shown, /sends it again|more times?|one more|tries again|looks again|last launch|Cancel withdraws/, 'no launch, count, time or retry after the stop');
});

// Ordinary polls keep dropping a load that was on its way when an action's reply was shown: without a way to order them, the reply wins.
test('9: a run poll that was on its way when Cancel answered does not take the cancel back', { timeout: 20_000 }, async () => {
  let poll: ReturnType<typeof held<unknown>> | undefined;
  const running = runOf({ history: [rec(0, 'a')] });
  const api = serve(() => (poll?.promise as unknown as Run) ?? running, {
    'POST /api/runs/r1/cancel': () => runOf({ ending: { kind: 'cancel', at: v2 }, updatedAt: v2, history: [rec(0, 'a')], standing: [{ index: 0, attemptId: 'a0', phase: 'stopping', actions: [] }] }),
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => button('Cancel', header()), 'Cancel');
  poll = held<unknown>();
  const polls = () => api.sent.filter((r) => r.route === 'GET /api/runs/r1').length;
  const seen = polls();
  await waitFor(() => polls() > seen, 'a run poll on its way', 4000);
  await click(button('Cancel', header())!);
  await waitFor(() => header().querySelector('.run-stopping'), 'the stopping badge');
  const answer = poll;
  poll = undefined;
  answer.resolve(running);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(header().querySelector('.run-stopping'), 'the older poll is dropped');
});

const close = (over: Partial<WaitingClose>): WaitingClose => ({
  index: 0, stepName: 'Compile', attemptId: 'a0', state: 'waiting', since: at, nextTryAt: next, actions: ['repair', 'cancel'],
  reason: 'The agent finished its turn and waits to be closed, but its terminal cannot be reached: the socket is gone', ...over,
});

test('7: an interactive agent that waits to be closed shows why and what helps, and the notice goes once it really exits', async () => {
  let view: TerminalView = { runId: 'r1', revision: 1, state: 'disconnected', actions: ['reconnect'], reason: 'The terminal cannot be reached', closes: [close({})] };
  let run = runOf({ history: [rec(0, 'a', { kind: 'agent' })] });
  serve(() => run, { 'GET /api/runs/r1/terminal': () => view });
  app = await mountApp('/runs/r1');
  const notice = await waitFor(() => document.querySelector('.waiting-close'), 'the close notice');
  assert.match(notice.textContent!, /Step #0 Compile finished its turn and still runs\./);
  assert.match(notice.textContent!, /cannot be reached: the socket is gone/);
  assert.match(notice.textContent!, /Reconnect the terminal; Rails then closes the agent by itself\./);
  assert.match(notice.textContent!, /only when the agent really exits/);
  assert.ok(button('Reconnect'));
  view = { ...none, revision: 2, closes: [] };
  run = runOf({ status: 'done', history: [rec(0, 'a', { kind: 'agent', status: 'succeeded', exitCode: 0, finishedAt: next })] });
  await waitFor(() => !document.querySelector('.waiting-close') && header().textContent!.includes('done'), 'the real exit', 5000);
});

test('7, R7: a replaced terminal offers no Reconnect, explains the original attachment, and leaves Cancel', async () => {
  serve(() => runOf({ history: [rec(0, 'a', { kind: 'agent' })] }), {
    'GET /api/runs/r1/terminal': () => ({
      runId: 'r1', revision: 1, state: 'replaced', actions: [], reason: 'another server listens on its socket',
      closes: [close({ state: 'refused', nextTryAt: undefined, actions: ['cancel'], replaced: true, messageSaved: true, reason: 'The agent finished its turn and still runs, but Rails cannot close it: another server' })],
    }),
  });
  app = await mountApp('/runs/r1');
  const notice = await waitFor(() => document.querySelector('.waiting-close'), 'the close notice');
  assert.match(notice.textContent!, /still attached to this agent since before its server was replaced, type \/exit there/);
  assert.match(notice.textContent!, /Do not attach again/);
  assert.match(notice.textContent!, /Cancel the run\. What the agent did in this turn may be lost\./);
  assert.equal(button('Reconnect'), undefined);
  assert.equal(button('Cancel', header())!.disabled, false);
});

test('5: a terminal that cannot be read leaves the rest of the page working', async () => {
  let run = runOf({ history: [rec(0, 'a')] });
  const api = serve(() => run, {
    'GET /api/runs/r1/terminal': () => failure(500, 'terminal.json: EACCES'),
    'POST /api/runs/r1/cancel': () => (run = runOf({ status: 'cancelled', history: [rec(0, 'a', { status: 'failed', error: 'cancelled' })] })),
  });
  app = await mountApp('/runs/r1');
  await waitFor(() => document.querySelector('.terminal-panel')?.textContent?.includes('Rails cannot show the terminal now: terminal.json: EACCES'), 'the terminal problem');
  assert.ok(document.querySelector('.history-item'));
  assert.equal(header().querySelector('h1')!.textContent, 'build');
  await click(button('Cancel', header())!);
  await waitFor(() => header().textContent!.includes('cancelled'), 'the cancel');
  assert.deepEqual(writes(api).map((r) => r.route), ['POST /api/runs/r1/cancel']);
});

test('4: rename in place: saved while disconnected says so; a poll and an error keep what is typed; a pending save keeps it too', async () => {
  let view: TerminalView = { runId: 'r1', revision: 1, state: 'disconnected', actions: ['reconnect'], closes: [] };
  const pending = held<unknown>();
  let mode: 'ok' | 'error' | 'hold' = 'error';
  const api = serve(() => runOf({ history: [rec(0, 'a')] }), {
    'GET /api/runs/r1/terminal': () => view,
    'POST /api/runs/r1/rename': (body) => {
      const { name } = body as { name: string };
      if (mode === 'error') return failure(400, 'name has a control character');
      if (mode === 'hold') return pending.promise;
      return (view = { ...view, revision: view.revision + 1, name: { text: name.trim(), revision: 3, applied: false, problem: 'the terminal cannot be reached' } });
    },
  });
  app = await mountApp('/runs/r1');
  await click(await waitFor(() => button('Rename', header()), 'Rename'));
  const input = header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!;
  await type(input, 'Fix login');
  // A poll of the terminal comes and goes: what is typed stays.
  view = { ...view, revision: 2, name: { text: 'Older name', revision: 2, applied: true } };
  await new Promise((r) => setTimeout(r, 3300));
  await waitFor(() => header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')?.value === 'Fix login', 'the draft after a poll');
  await click(button('Save', header())!);
  await waitFor(() => header().querySelector('[role="alert"]'), 'the refusal');
  assert.match(header().textContent!, /Not renamed: name has a control character/);
  assert.equal(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!.value, 'Fix login', 'kept after an error');

  mode = 'hold';
  await click(button('Save', header())!);
  assert.equal(button('Saving...', header())!.disabled, true);
  assert.equal(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!.value, 'Fix login', 'kept while it is sent');
  view = { ...view, revision: 3, name: { text: 'Fix login', revision: 3, applied: false, problem: 'the terminal cannot be reached' } };
  pending.resolve(view);
  await waitFor(() => header().querySelector('h1')?.textContent === 'Fix login', 'the new name');
  assert.match(header().querySelector('.run-name-pending')!.textContent!, /saved; not in the terminal yet: the terminal cannot be reached/);
  assert.match(header().textContent!, /Fix login\s*build/);

  mode = 'ok';
  await click(button('Rename', header())!);
  await type(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!, ' Ship #2 ');
  await click(button('Save', header())!);
  await waitFor(() => header().querySelector('h1')?.textContent === 'Ship #2', 'the newest name');
  view = { ...view, revision: view.revision + 1, state: 'connected', name: { text: 'Ship #2', revision: 4, applied: true } };
  await waitFor(() => !header().querySelector('.run-name-pending'), 'the name applied', 4000);
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/rename'), [{ name: 'Fix login' }, { name: 'Fix login' }, { name: ' Ship #2 ' }]);
  assert.deepEqual(writes(api).map((r) => r.route), ['POST /api/runs/r1/rename', 'POST /api/runs/r1/rename', 'POST /api/runs/r1/rename'], 'a rename changes nothing else');
});

for (const order of ['before', 'after'] as const) {
  test(`4: a Reconnect reply that arrives ${order} a later Rename reply keeps the newer name, and its newer connection, also in the next edit and after a poll`, async () => {
    const t1 = '2026-12-18T09:00:10.000Z';
    const t2 = '2026-12-18T09:00:20.000Z';
    const disconnected: TerminalView = { runId: 'r1', revision: 1, state: 'disconnected', checkedAt: t1, actions: ['reconnect'], closes: [], name: { text: 'First', revision: 1, applied: true } };
    // What Reconnect found: the terminal is back. It read the record before the rename was saved, so it still has the first name.
    const reconnected: TerminalView = { runId: 'r1', revision: 2, state: 'connected', checkedAt: t2, actions: ['attach'], attachCommand: 'tmux -S /s attach -t $0', closes: [], name: { text: 'First', revision: 1, applied: true } };
    const reply = held<unknown>();
    let stored = disconnected;
    const api = serve(() => runOf({ history: [rec(0, 'a')] }), {
      'GET /api/runs/r1/terminal': () => stored,
      'POST /api/runs/r1/terminal/reconnect': () => reply.promise,
      // Saved after the check of Reconnect, in the same record: the connection that it found is in the view of the rename too.
      'POST /api/runs/r1/rename': (body) => (stored = { ...reconnected, revision: 3, name: { text: (body as { name: string }).name, revision: 2, applied: false } }),
    });
    app = await mountApp('/runs/r1');
    const title = () => header().querySelector('h1')?.textContent;
    const draft = () => header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')?.value;
    await waitFor(() => title() === 'First', 'the first name');
    await click(await waitFor(() => button('Reconnect'), 'Reconnect'));
    const delivered = async () => {
      reply.resolve(reconnected);
      await waitFor(() => document.querySelector('.terminal-state')?.textContent?.startsWith('Connected'), 'the Reconnect reply');
    };
    if (order === 'before') await delivered();

    await click(button('Rename', header())!);
    await type(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!, 'Latest');
    await click(button('Save', header())!);
    await waitFor(() => title() === 'Latest', 'the new name');
    if (order === 'after') await delivered();

    assert.equal(title(), 'Latest', 'the late reply does not take the name back');
    assert.match(header().querySelector('.run-name-pending')?.textContent ?? '', /saved; not in the terminal yet/);
    assert.match(document.querySelector('.terminal-state')!.textContent!, /^Connected/, 'the newer connection stays');
    assert.ok(document.querySelector('.terminal-panel')!.textContent!.includes('tmux -S /s attach -t $0'));
    // The next edit starts at once from the name now shown, and a poll does not change what is typed.
    await click(button('Rename', header())!);
    assert.equal(draft(), 'Latest');
    await type(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!, 'Latest 2');
    await new Promise((r) => setTimeout(r, 3300));
    assert.equal(draft(), 'Latest 2', 'what is typed stays after a poll');
    await click(button('Not now', header())!);
    assert.equal(title(), 'Latest');
    assert.deepEqual(writes(api).map((r) => r.route), ['POST /api/runs/r1/terminal/reconnect', 'POST /api/runs/r1/rename']);
  });
}

test('4: an older or unnamed terminal view that arrives late takes back neither the name nor a newer check', async () => {
  const t1 = '2026-12-18T09:00:10.000Z';
  const t2 = '2026-12-18T09:00:20.000Z';
  const named: TerminalView = { runId: 'r1', revision: 3, state: 'connected', checkedAt: t2, actions: ['attach'], attachCommand: 'tmux -S /s attach -t $0', closes: [], name: { text: 'Latest', revision: 2, applied: true } };
  // Checked before the view above, without a name: what a Reconnect started first might answer last.
  const stale: TerminalView = { runId: 'r1', revision: 1, state: 'disconnected', checkedAt: t1, reason: 'the socket is gone', actions: ['reconnect'], closes: [] };
  const reply = held<unknown>();
  let stored: TerminalView = { ...stale, state: 'disconnected' };
  serve(() => runOf({ history: [rec(0, 'a')] }), {
    'GET /api/runs/r1/terminal': () => stored,
    'POST /api/runs/r1/terminal/reconnect': () => reply.promise,
  });
  app = await mountApp('/runs/r1');
  await click(await waitFor(() => button('Reconnect'), 'Reconnect'));
  stored = named;
  await waitFor(() => header().querySelector('h1')?.textContent === 'Latest', 'a poll shows the newer view', 5000);
  assert.equal(button('Reconnect'), undefined, 'the newer view offers no Reconnect');
  reply.resolve(stale);
  // The reply is taken once its request settles; give it the moment it needs.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(header().querySelector('h1')?.textContent, 'Latest');
  assert.match(document.querySelector('.terminal-state')!.textContent!, /^Connected/);
  assert.equal(document.querySelector('.terminal-reason'), null, 'no reason of the older check');
});

// The views below are as the server makes them (web/src/terminalView.test.ts makes them with the real service): each saved change of the
// run's terminal record has a higher `revision`. A name can be shown without a new check, and a new session has no check yet.
const latest = (applied: boolean, problem?: string) => ({ text: 'Latest', revision: 1, applied, ...(problem ? { problem } : {}) });
const attach = 'tmux -S /s attach -t $1';
const cases = {
  'pending, then shown without a check': {
    before: { runId: 'r1', revision: 1, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [] },
    late: { runId: 'r1', revision: 2, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: latest(false) },
    newer: { runId: 'r1', revision: 3, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: latest(true) },
    action: 'rename', badge: undefined, connected: true,
  },
  'pending, then refused at the same check time': {
    before: { runId: 'r1', revision: 1, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [] },
    late: { runId: 'r1', revision: 2, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: latest(false) },
    newer: { runId: 'r1', revision: 3, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: latest(false, 'not shown yet: fixture refusal. Rails tries again') },
    action: 'rename', badge: 'saved; not in the terminal yet: not shown yet: fixture refusal. Rails tries again', connected: true,
  },
  'applied by Reconnect, then a new session before its first check': {
    before: { runId: 'r1', revision: 1, state: 'disconnected', checkedAt: at, actions: ['reconnect'], reason: 'the socket is gone', closes: [], name: latest(false) },
    late: { runId: 'r1', revision: 2, state: 'connected', checkedAt: v2, actions: ['attach'], attachCommand: attach, closes: [], name: latest(true) },
    newer: { runId: 'r1', revision: 3, state: 'disconnected', actions: ['reconnect'], reason: 'Rails has not looked at this terminal yet', closes: [], name: latest(false) },
    action: 'reconnect', badge: 'saved; not in the terminal yet', connected: false,
  },
  'pending, then renamed again': {
    before: { runId: 'r1', revision: 1, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [] },
    late: { runId: 'r1', revision: 2, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: latest(false) },
    newer: { runId: 'r1', revision: 3, state: 'connected', checkedAt: at, actions: ['attach'], attachCommand: attach, closes: [], name: { text: 'Second', revision: 2, applied: true } },
    action: 'rename', badge: undefined, connected: true, title: 'Second',
  },
  'connected by Reconnect, then replaced': {
    before: { runId: 'r1', revision: 1, state: 'disconnected', checkedAt: at, actions: ['reconnect'], reason: 'the socket is gone', closes: [], name: latest(true) },
    late: { runId: 'r1', revision: 2, state: 'connected', checkedAt: v2, actions: ['attach'], attachCommand: attach, closes: [], name: latest(true) },
    newer: { runId: 'r1', revision: 3, state: 'replaced', checkedAt: v2, actions: [], reason: 'another server listens at /s', closes: [], name: latest(true) },
    action: 'reconnect', badge: undefined, connected: false, state: /^Replaced/,
  },
} satisfies Record<string, { before: TerminalView; late: TerminalView; newer: TerminalView; action: 'rename' | 'reconnect'; badge: string | undefined; connected: boolean; title?: string; state?: RegExp }>;

for (const [what, c] of Object.entries(cases)) {
  for (const order of ['in order', 'the reply last'] as const) {
    test(`10: ${what}, ${order}: the page shows the newer saved facts before another poll`, { timeout: 20_000 }, async () => {
      const reply = held<unknown>();
      let stored: TerminalView = c.before;
      const api = serve(() => runOf({ history: [rec(0, 'a')] }), {
        'GET /api/runs/r1/terminal': () => stored,
        // The reply is made from `late`; the next change is saved before it arrives.
        'POST /api/runs/r1/rename': () => { stored = c.newer; return reply.promise; },
        'POST /api/runs/r1/terminal/reconnect': () => { stored = c.newer; return reply.promise; },
      });
      app = await mountApp('/runs/r1');
      const badge = () => header().querySelector('.run-name-pending')?.textContent ?? undefined;
      const attachShown = () => document.querySelector('.terminal-panel')!.textContent!.includes(attach);
      await act(c);
      if (order === 'in order') {
        reply.resolve(c.late);
        await new Promise((r) => setTimeout(r, 150));
        await waitFor(() => badge() === c.badge && attachShown() === c.connected, 'the newer view, from the next poll', 6000);
      } else {
        const seen = api.sent.filter((r) => r.route === 'GET /api/runs/r1/terminal').length;
        await waitFor(() => api.sent.filter((r) => r.route === 'GET /api/runs/r1/terminal').length > seen, 'a poll while the reply is on its way', 6000);
        // While a rename is sent, its form hides the name; the terminal panel shows that poll.
        if (c.action === 'rename') await new Promise((r) => setTimeout(r, 150));
        else await waitFor(() => badge() === c.badge && attachShown() === c.connected, 'the page to show that poll', 4000);
        reply.resolve(c.late);
        // The reply is taken once its request settles; give it the moment it needs, well before the next poll.
        await new Promise((r) => setTimeout(r, 150));
      }
      await assertNewer(c);
    });
  }

  // The poll was sent before the action's reply was taken, and answers after it, with the newer record.
  test(`10: ${what}, the reply first and then a poll that was on its way: the page shows the newer saved facts before another poll`, { timeout: 20_000 }, async () => {
    const reply = held<unknown>();
    let poll: ReturnType<typeof held<unknown>> | undefined;
    let stored: TerminalView = c.before;
    const api = serve(() => runOf({ history: [rec(0, 'a')] }), {
      'GET /api/runs/r1/terminal': () => poll?.promise ?? stored,
      'POST /api/runs/r1/rename': () => { stored = c.newer; return reply.promise; },
      'POST /api/runs/r1/terminal/reconnect': () => { stored = c.newer; return reply.promise; },
    });
    app = await mountApp('/runs/r1');
    await act(c);
    poll = held<unknown>();
    const polls = () => api.sent.filter((r) => r.route === 'GET /api/runs/r1/terminal').length;
    const seen = polls();
    await waitFor(() => polls() > seen, 'a poll while the reply is on its way', 6000);
    reply.resolve(c.late);
    await new Promise((r) => setTimeout(r, 150));
    const answer = poll;
    poll = undefined;
    answer.resolve(c.newer);
    // Taken once its request settles; well before the next poll, which comes 3 s after this one.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(polls(), seen + 1, 'no other poll came in between');
    await assertNewer(c);
  });
}

test('10: a poll that was on its way with an older record arrives after the reply: the page keeps the reply', { timeout: 20_000 }, async () => {
  const c = cases['pending, then shown without a check'];
  const reply = held<unknown>();
  let poll: ReturnType<typeof held<unknown>> | undefined;
  const api = serve(() => runOf({ history: [rec(0, 'a')] }), {
    'GET /api/runs/r1/terminal': () => poll?.promise ?? c.before,
    'POST /api/runs/r1/rename': () => reply.promise,
  });
  app = await mountApp('/runs/r1');
  await act(c);
  poll = held<unknown>();
  const polls = () => api.sent.filter((r) => r.route === 'GET /api/runs/r1/terminal').length;
  const seen = polls();
  await waitFor(() => polls() > seen, 'a poll while the reply is on its way', 6000);
  reply.resolve(c.late);
  await new Promise((r) => setTimeout(r, 150));
  const answer = poll;
  poll = undefined;
  answer.resolve(c.before);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(polls(), seen + 1, 'no other poll came in between');
  assert.equal(header().querySelector('h1')?.textContent, 'Latest', 'the older poll does not take the name back');
  assert.equal(header().querySelector('.run-name-pending')?.textContent, 'saved; not in the terminal yet');
});

async function act(c: (typeof cases)[keyof typeof cases]) {
  if (c.action === 'rename') {
    await click(await waitFor(() => button('Rename', header()), 'Rename'));
    await type(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!, 'Latest');
    await click(button('Save', header())!);
  } else {
    await waitFor(() => header().querySelector('h1')?.textContent === 'Latest', 'the name');
    await click(await waitFor(() => button('Reconnect'), 'Reconnect'));
  }
}

async function assertNewer(c: (typeof cases)[keyof typeof cases]) {
  const name = 'title' in c ? c.title : 'Latest';
  assert.equal(header().querySelector('h1')?.textContent, name);
  assert.equal(header().querySelector('.run-name-pending')?.textContent ?? undefined, c.badge, 'the badge and problem of the newer record');
  assert.equal(document.querySelector('.terminal-panel')!.textContent!.includes(attach), c.connected, 'the access of the newer record');
  assert.match(document.querySelector('.terminal-state')!.textContent!, 'state' in c ? c.state : c.connected ? /^Connected/ : /^Disconnected/);
  // The next edit starts from what is shown.
  await click(button('Rename', header())!);
  assert.equal(header().querySelector<HTMLInputElement>('input[aria-label="Run name"]')!.value, name);
}

test('7: a close notice says the message is saved only when the server says so, and R7 whenever the step\'s binding was replaced, also while its request cannot be read', async () => {
  let closes: WaitingClose[] = [close({ messageSaved: true })];
  serve(() => runOf({ history: [rec(0, 'a', { kind: 'agent' })] }), {
    'GET /api/runs/r1/terminal': () => ({ runId: 'r1', revision: 1, state: 'disconnected', actions: ['reconnect'], closes }),
  });
  app = await mountApp('/runs/r1');
  let notice = await waitFor(() => document.querySelector('.waiting-close'), 'the close notice');
  assert.match(notice.textContent!, /The agent's message of this turn is saved\./);
  assert.doesNotMatch(notice.textContent!, /attached to this agent since before/, 'not replaced: no R7');

  closes = [close({ state: 'unreadable', replaced: true, actions: ['cancel'], reason: "The agent's Stop hook asked to close it, but Rails cannot read that request" })];
  notice = await waitFor(() => (document.querySelector('.waiting-close')?.textContent?.includes('cannot read that request') ? document.querySelector('.waiting-close') : undefined), 'the unreadable request', 5000);
  assert.match(notice.textContent!, /still attached to this agent since before its server was replaced, type \/exit there/);
  assert.match(notice.textContent!, /Do not attach again/);
  assert.doesNotMatch(notice.textContent!, /Type \/exit in the step's terminal\.|Reconnect the terminal/, 'no unqualified input and no repair');
  assert.doesNotMatch(notice.textContent!, /message of this turn is saved/, 'nothing is known of the message');
});

test('12: a close whose step binding is not known, in a run with a replaced terminal: Cancel only, the advice is conditional, and no replacement is claimed', async () => {
  let closes: WaitingClose[] = [close({ state: 'sent', actions: ['cancel'], mayBeReplaced: true, messageSaved: true, reason: "Rails typed /exit in this step's terminal, but its agent still runs" })];
  serve(() => runOf({ history: [rec(0, 'a', { kind: 'agent' })] }), {
    // The run's current terminal is a later session that Reconnect could repair: that is no reason to repair for this step.
    'GET /api/runs/r1/terminal': () => ({ runId: 'r1', revision: 1, state: 'disconnected', actions: ['reconnect'], reason: 'the socket is gone', closes }),
  });
  app = await mountApp('/runs/r1');
  let notice = await waitFor(() => document.querySelector('.waiting-close'), 'the close notice');
  assert.match(notice.textContent!, /Rails typed \/exit in this step's terminal, but its agent still runs/, 'the reason');
  assert.match(notice.textContent!, /cannot tell which terminal this agent was started in/);
  assert.match(notice.textContent!, /If a terminal of yours is still attached to this agent since before that, type \/exit there/);
  assert.match(notice.textContent!, /Do not attach again or reconnect to type it/);
  assert.match(notice.textContent!, /Cancel the run\. What the agent did in this turn may be lost\./);
  assert.match(notice.textContent!, /The agent's message of this turn is saved\./);
  assert.doesNotMatch(notice.textContent!, /since before its server was replaced/, 'no proven replacement is claimed');
  assert.doesNotMatch(notice.textContent!, /Type \/exit in the step's terminal\.|Reconnect the terminal; Rails then closes/, 'no unqualified input and no repair');
  assert.equal(button('Cancel', header())!.disabled, false);

  // Without the flag (no replacement in the run) the close keeps its own advice.
  closes = [close({ state: 'sent', actions: ['exit-by-hand', 'cancel'], reason: 'typed, still runs' })];
  notice = await waitFor(() => (document.querySelector('.waiting-close')?.textContent?.includes('typed, still runs') ? document.querySelector('.waiting-close') : undefined), 'the control', 5000);
  assert.match(notice.textContent!, /Type \/exit in the step's terminal\./);
  assert.doesNotMatch(notice.textContent!, /cannot tell which terminal/);
});
