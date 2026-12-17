import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { act } from 'react';
import type { RequestSummary } from '../../shared/api';
import type { Edge, PendingStep, Request, Run, RunnerRecord, Step, StepRecord, Workflow } from '../../shared/types';
import { button, click, mountApp, type, waitFor, type MountedApp } from './testing/app';
import { failure, held, serveFakeApi, type Handler } from './testing/fakeApi';

const at = '2026-12-14T16:00:00.000Z';
const v2 = '2026-12-14T16:00:00.001Z';
const v3 = '2026-12-14T16:10:00.000Z';
const reset = '2026-12-14T20:30:00.000Z';
const check = '2026-12-14T16:15:00.000Z';
const QUOTA = ['Wait', 'Switch now', 'Stop'];

function step(id: string, name: string, kind: Step['kind'] = 'agent'): Step {
  return { id, name, kind, model: kind === 'agent' ? 'fable' : '', dispatch: '', script: kind === 'script' ? 'npm run lint' : '', position: { x: 0, y: 0 } };
}

function edge(from: string, to: string): Edge {
  return { id: `${from}-${to}`, from, to, rule: { kind: 'always' } };
}

const ship: Workflow = {
  id: 'w1',
  name: 'ship',
  version: 3,
  initialStepId: 'plan',
  variables: [],
  steps: [
    step('plan', 'Plan'), step('fan', 'Fan out', 'split'), step('a', 'Test A'), step('b', 'Lint', 'script'),
    step('c', 'Docs'), step('d', 'Tone'), step('merge', 'Merge', 'join'), step('notify', 'Notify'),
  ],
  edges: [
    edge('plan', 'fan'), edge('plan', 'notify'), edge('fan', 'a'), edge('fan', 'b'), edge('fan', 'c'), edge('fan', 'd'),
    edge('a', 'merge'), edge('b', 'merge'), edge('c', 'merge'), edge('d', 'merge'),
  ],
  createdAt: at,
  updatedAt: at,
};

function runner(account: string, model = 'fable', reason = 'preferred harness'): RunnerRecord {
  return { assignmentId: `as-${account}`, harness: 'claude', kind: 'claude', account, model, harnessModel: model, driver: 'batch', reason };
}

function rec(index: number, stepId: string, over: Partial<StepRecord> = {}): StepRecord {
  const { name, kind } = ship.steps.find((s) => s.id === stepId)!;
  return {
    index, stepId, stepName: name, kind,
    ...(kind === 'agent' ? { runner: runner('claude-work') } : {}),
    context: { vars: {}, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: at, finishedAt: at, exitCode: kind === 'split' || kind === 'join' ? undefined : 0,
    status: 'succeeded', report: { vars: {} }, artifactsOut: [], ...over,
  };
}

function question(id: string, stepIndex: number, status: Request['status'], over: Partial<Request> = {}): Request {
  return { id, runId: 'r1', stepIndex, stepName: 'Tone', to: 'user', title: 'Which tone?', options: [], status, createdAt: at, ...over };
}

function runOf(over: Partial<Run>): Run {
  return {
    id: 'r1', workflowId: 'w1', workflow: ship, contextId: 'c1',
    context: { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at },
    request: 'Ship it', variables: {}, current: { vars: {}, artifacts: [] }, status: 'running', pending: [], joins: {},
    pauseRequested: false, history: [], requests: [], createdAt: at, updatedAt: at, ...over,
  };
}

const fanned = [
  rec(0, 'plan'),
  rec(1, 'fan', { from: 0 }),
  rec(2, 'c', { from: 1 }),
  rec(3, 'd', { from: 1, asked: 'q3' }),
  rec(4, 'a', { from: 1, status: 'failed', exitCode: 1 }),
  rec(5, 'b', { from: 1, status: 'failed', exitCode: 143, error: 'run failed: step exited 1' }),
];
const withPoint = runOf({
  status: 'failed',
  error: 'step exited 1',
  history: fanned,
  requests: [question('q3', 3, 'cancelled')],
  resumePoint: {
    pending: [
      { stepId: 'a', from: 1, retry: { kind: 'fresh', stepIndex: 4 } },
      { stepId: 'b', from: 1, retry: { kind: 'fresh', stepIndex: 5 } },
      { stepId: 'notify', from: 0 },
    ],
    joins: { merge: { 'c-merge': 2 } },
    reopen: ['q3'],
  },
});
const resumed = runOf({
  history: fanned,
  pending: withPoint.resumePoint!.pending,
  joins: withPoint.resumePoint!.joins,
  requests: [question('q3', 3, 'cancelled'), question('q6', 3, 'open')],
  updatedAt: v2,
});
const refailed = runOf({
  status: 'failed',
  error: 'step exited 1',
  history: [...fanned, rec(6, 'a', { from: 1, status: 'failed', exitCode: 1, retry: { kind: 'fresh', of: 4, resumed: false } })],
  resumePoint: { pending: [{ stepId: 'a', from: 1, retry: { kind: 'fresh', stepIndex: 6 } }], joins: {}, reopen: [] },
  updatedAt: v3,
});
const legacy = runOf({
  id: 'r2',
  workflow: { ...ship, name: 'deploy' },
  status: 'failed',
  error: 'step exited 1',
  history: [rec(0, 'plan'), rec(1, 'notify', { from: 0, status: 'failed', exitCode: 1 })],
});
const unsafe = runOf({
  status: 'failed',
  error: "could not kill the run's session: tmux: no server",
  history: [rec(0, 'plan'), rec(1, 'notify', { from: 0, status: 'failed', exitCode: 1 })],
  resumePoint: null,
});
const pausedAt = '2026-12-14T16:02:00.000Z';
const paused = runOf({ status: 'paused', history: [rec(0, 'plan')], pending: [{ stepId: 'notify', from: 0 }], updatedAt: pausedAt });

const limited = rec(1, 'notify', {
  from: 0, status: 'failed', exitCode: 1, asked: 'q1', session: 's-1',
  failure: { kind: 'usage_limit', message: "You've hit your limit", resetAt: reset },
});
const quotaTitle = 'Notify used 33 minutes on fable with claude-work. Wait until 20:30 UTC on 14 Dec to try this session again, switch now to a fresh session with the files, or stop the whole run?';
function quota(id: string, status: Request['status'], over: Partial<Request> = {}): Request {
  return question(id, 1, status, { stepName: 'Notify', title: quotaTitle, options: [...QUOTA], purpose: 'quota', ...over });
}
const asking = runOf({ status: 'waiting', history: [rec(0, 'plan'), limited], requests: [quota('q1', 'open')] });
const waitEntry: PendingStep = {
  stepId: 'notify', from: 0, retry: { kind: 'wait', stepIndex: 1 },
  selection: { kind: 'waiting', notBefore: reset, reason: `wait for claude-work to reset at ${reset}` },
};
function answered(run: Run, option: string): Run {
  const requests = run.requests.map((r) => (r.id === 'q1' ? { ...r, status: 'answered' as const, answer: { option, text: '', by: 'user', at: v2 } } : r));
  return { ...run, requests, status: run.status === 'paused' ? 'paused' : 'running', pending: [waitEntry], updatedAt: v2 };
}

function summary(request: Request, runStatus: Run['status'] = 'waiting'): RequestSummary {
  return { request, workflowName: 'ship', contextName: 'rails', runStatus };
}

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

function serve(runs: Record<string, () => unknown>, more: Record<string, Handler> = {}) {
  return serveFakeApi({
    ...Object.fromEntries(Object.entries(runs).map(([id, get]) => [`GET /api/runs/${id}`, get])),
    'GET /api/requests': () => [],
    ...more,
  });
}

const header = () => document.querySelector('.run-header')!;
const title = () => document.querySelector('.run-title')?.textContent ?? '';
const panel = () => document.querySelector<HTMLElement>('.resume-confirm');
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? '');
const banners = () => [...document.querySelectorAll('.waiting-banner[role="status"]')].map((b) => b.textContent ?? '');
const writes = (api: { sent: { route: string; body: unknown }[] }) => api.sent.filter((r) => !r.route.startsWith('GET '));
const local = (iso: string) => new Date(iso).toLocaleString();

function items(scope: ParentNode, heading: string): string[] {
  const h = [...scope.querySelectorAll('h3')].find((e) => e.textContent === heading);
  return [...(h?.nextElementSibling?.querySelectorAll('li') ?? [])].map((li) => li.textContent ?? '');
}

async function settle(ms = 30): Promise<void> {
  await act(() => new Promise((resolve) => setTimeout(resolve, ms)));
}

async function openResume(): Promise<HTMLElement> {
  await click(await waitFor(() => button('Resume', header()), 'Resume'));
  return waitFor(panel, 'the Resume confirmation');
}

test('Resume distinguishes a successful step with no matching edge from a failed step', async () => {
  const run = structuredClone(withPoint);
  Object.assign(run.history[4], { status: 'succeeded', exitCode: 0, report: { vars: {}, outcome: 'MAYBE' } });
  run.error = 'no edge for outcome MAYBE';
  serve({ r1: () => run });
  app = await mountApp('/runs/r1');
  const [first] = items(await openResume(), 'Runs again');
  assert.match(first, /succeeded but no edge matched its outcome/);
});

test('U5.1, V1.C: Resume on a failed run lists what runs again, what waits, the join inputs and the questions; Not now and a reload send nothing', async () => {
  const api = serve({ r1: () => withPoint });
  app = await mountApp('/runs/r1');
  assert.equal((await waitFor(() => button('Resume', header()), 'Resume')).disabled, false);
  assert.equal(button('Re-run', header())?.disabled, false, 'Re-run stays');

  const shown = await openResume();
  assert.deepEqual(items(shown, 'Runs again'), [
    '#4 Test A (failed): a fresh session',
    '#5 Lint (stopped when the run failed): the script runs again',
  ]);
  assert.deepEqual(items(shown, 'Not started yet'), ['Notify, after #0 Plan']);
  assert.deepEqual(items(shown, 'Join inputs kept'), ['Merge: #2 Docs']);
  assert.deepEqual(items(shown, 'Asked again'), ['Which tone? (asked by #3 Tone)']);
  assert.match(shown.textContent ?? '', /A script runs again, and an agent may repeat outside effects/);
  assert.doesNotMatch(shown.textContent ?? '', /may ask/, 'a saved point needs no log');

  await click(button('Not now', shown)!);
  assert.ok(!panel());
  await openResume();
  app.unmount();
  app = await mountApp('/runs/r1');
  await waitFor(() => button('Resume', header()), 'the run after a reload');
  assert.ok(!panel(), 'a reload opens no confirmation');
  assert.deepEqual(writes(api), [], 'nothing is sent before Resume run');
});

test('Resume explains the result for the caller and any tools the run released', async () => {
  serve({ r1: () => ({
    ...withPoint,
    parent: { runId: 'parent', callId: 'r1', tool: 'ship', chain: ['top'] },
    calls: [{ id: 'tool', tool: 'check', stepIndex: 2, stepName: 'Docs', input: {}, status: 'released', answers: [], createdAt: at }],
  }) });
  app = await mountApp('/runs/r1');
  const shown = await openResume();
  assert.match(shown.textContent ?? '', /Its caller keeps the original failure/);
  assert.match(shown.textContent ?? '', /Steps waiting for them receive a failed result/);
  assert.equal(button('Resume run', shown)?.disabled, false);
});

test('U5.1, V1.C: when Resume gets no answer, the page reads the run again and shows what the server saved', async () => {
  let current = withPoint;
  const api = serve({ r1: () => current }, {
    'POST /api/runs/r1/resume': () => {
      current = resumed;
      return Promise.reject(new TypeError('Failed to fetch'));
    },
  });
  app = await mountApp('/runs/r1');
  await click(button('Resume run', await openResume())!);
  await waitFor(() => alerts().some((a) => a.includes('Failed to fetch')), 'the error');
  await waitFor(() => title().includes('running'), 'the run as saved', 1000);
  assert.ok(!panel());
  assert.equal(button('Resume', header())?.disabled, true, 'a running run offers no Resume');

  app.unmount();
  app = await mountApp('/runs/r1');
  await waitFor(() => title().includes('running'), 'the reloaded run');
  assert.equal(writes(api).length, 1);
});

test('U5.1, V1.W: Resume run sends the version shown, once however often it is pressed, and shows the resumed run', async () => {
  const answer = held<Run>();
  let current = withPoint;
  const api = serve({ r1: () => current }, { 'POST /api/runs/r1/resume': async () => (current = await answer.promise) });
  app = await mountApp('/runs/r1');
  const confirm = button('Resume run', await openResume())!;
  await click(confirm);
  await click(confirm);
  assert.equal(confirm.disabled, true, 'busy');
  assert.equal(button('Resume', header())?.disabled, true);
  answer.resolve(resumed);
  await waitFor(() => title().includes('running'), 'the resumed run');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/resume'), [{ expectedUpdatedAt: at }]);
  assert.ok(!panel());
  assert.ok(document.querySelector('.waiting-banner form'), 'the question asked again can be answered');
});

test('U5.1, V1.D: a stale Resume shows the reason and the run as it is now', async () => {
  let current = withPoint;
  const reason = `run r1 changed since the version you saw (${at}, now ${v2}): look at it again`;
  serve({ r1: () => current }, {
    'POST /api/runs/r1/resume': () => {
      current = resumed;
      return failure(409, reason);
    },
  });
  app = await mountApp('/runs/r1');
  await click(button('Resume run', await openResume())!);
  await waitFor(() => alerts().includes(`${reason}dismiss`), 'the reason');
  await waitFor(() => title().includes('running'), 'the current run', 1000);
  assert.ok(!panel());
});

test('U5.1, V1.S: a poll in flight when Resume answered cannot put the failed run back', async () => {
  const late = held<Run>();
  let gets = 0;
  let current = withPoint;
  serve({ r1: () => (++gets === 2 ? late.promise : current) }, { 'POST /api/runs/r1/resume': () => (current = resumed) });
  app = await mountApp('/runs/r1');
  await waitFor(() => title().includes('failed'), 'the failed run');
  await waitFor(() => gets === 2, 'the next poll', 3000);
  await click(button('Resume run', await openResume())!);
  await waitFor(() => title().includes('running'), 'the resumed run');
  late.resolve(withPoint);
  await settle();
  assert.match(title(), /running/, 'the late read is dropped');
  assert.equal(button('Resume', header())?.disabled, true);
});

test('U5.1, V1.S: the answer to Resume on a run you left changes nothing on the run you opened next', async () => {
  const answer = held<unknown>();
  serve({ r1: () => withPoint, r2: () => legacy }, { 'POST /api/runs/r1/resume': () => answer.promise });
  app = await mountApp('/runs/r1');
  await click(button('Resume run', await openResume())!);
  await app.navigate('/runs/r2');
  await waitFor(() => title().includes('deploy'), 'run r2');
  assert.equal(button('Resume', header())?.disabled, false, 'r2 is not busy with the Resume of r1');
  answer.resolve(failure(409, 'cannot resume r1'));
  await settle();
  assert.match(title(), /deploy/);
  assert.deepEqual(alerts().filter((a) => a.includes('r1')), []);
  assert.ok(!panel());
});

test('U5.1, V1.P: Resume on a paused run sends the version shown at once and asks nothing', async () => {
  let current = paused;
  const api = serve({ r1: () => current }, {
    'POST /api/runs/r1/resume': () => (current = { ...paused, status: 'running', updatedAt: v2 }),
  });
  app = await mountApp('/runs/r1');
  await click(await waitFor(() => button('Resume', header()), 'Resume'));
  await waitFor(() => title().includes('running'), 'the running run', 1000);
  assert.ok(!panel());
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/resume'), [{ expectedUpdatedAt: pausedAt }]);
});

test('U5.1, V1.T: a run that fails again while Resume is open needs a new confirmation, which sends the new version', async () => {
  let current = withPoint;
  const api = serve({ r1: () => current }, { 'POST /api/runs/r1/resume': () => (current = { ...refailed, status: 'running', updatedAt: '2026-12-14T16:11:00.000Z' }) });
  app = await mountApp('/runs/r1');
  await openResume();
  current = refailed;
  await waitFor(() => panel() === null, 'the confirmation to close', 3000);
  assert.ok(document.querySelector('.resume-changed'), 'it says the run changed');
  assert.deepEqual(writes(api), []);

  const shown = await openResume();
  assert.deepEqual(items(shown, 'Runs again'), ['#6 Test A (failed): a fresh session']);
  await click(button('Resume run', shown)!);
  await waitFor(() => title().includes('running'), 'the resumed run');
  assert.deepEqual(api.bodiesSentTo('POST /api/runs/r1/resume'), [{ expectedUpdatedAt: v3 }]);
});

test('U5.1: a failure that is not safe to resume keeps Resume disabled and says why; Re-run still starts over', async () => {
  const api = serve({ r1: () => unsafe });
  app = await mountApp('/runs/r1');
  const resume = await waitFor(() => button('Resume', header()), 'Resume');
  assert.equal(resume.disabled, true);
  const why = document.querySelector('.resume-refused')?.textContent ?? '';
  assert.match(why, /Resume is not possible: its failure is not safe to resume: could not kill the run's session/);
  assert.match(why, /Re-run starts the workflow again/);
  assert.equal(button('Re-run', header())?.disabled, false);
  assert.deepEqual(writes(api), []);
});

test('I7-7, R25-F9: the confirmation says a step tries to resume its session only with a saved token and the directory it ran in, since the server decides the rest', async () => {
  const limit = { kind: 'usage_limit' as const, message: "You've hit your limit", resetAt: reset };
  const cwd = (dir: string) => ({ vars: { cwd: dir }, artifacts: [] });
  const sessions = runOf({
    status: 'failed',
    error: 'step exited 1',
    current: cwd('/work/rails'),
    history: [
      rec(0, 'plan', { context: cwd('/work/rails') }),
      rec(1, 'fan', { from: 0, context: cwd('/work/rails') }),
      rec(2, 'a', { from: 1, status: 'failed', exitCode: 1, failure: limit, context: cwd('/work/rails') }),
      rec(3, 'c', { from: 1, status: 'failed', exitCode: 1, failure: limit, session: 's-c', context: cwd('/work/old') }),
      rec(4, 'd', { from: 1, status: 'failed', exitCode: 1, failure: limit, session: 's-d', context: cwd('/work/rails') }),
      rec(5, 'notify', { from: 0, status: 'failed', exitCode: 1, failure: limit, session: 's-n', context: cwd('/work/rails') }),
    ],
    resumePoint: {
      pending: [
        { stepId: 'a', from: 1, retry: { kind: 'wait', stepIndex: 2 } },
        { stepId: 'c', from: 1, retry: { kind: 'wait', stepIndex: 3 } },
        { stepId: 'd', from: 1, retry: { kind: 'wait', stepIndex: 4 } },
        { stepId: 'notify', from: 0, retry: { kind: 'fresh', stepIndex: 5 } },
      ],
      joins: {},
      reopen: [],
    },
  });
  serve({ r1: () => sessions });
  app = await mountApp('/runs/r1');
  const shown = await openResume();
  assert.deepEqual(items(shown, 'Runs again'), [
    '#2 Test A (failed): waits for claude-work, then starts a fresh session there',
    '#3 Docs (failed): waits for claude-work, then starts a fresh session there',
    '#4 Tone (failed): waits for claude-work, then tries to resume its session',
    '#5 Notify (failed): a fresh session, or its own session again if its login is the first with room',
  ]);
  assert.match(shown.textContent ?? '', /has no answer to a quota question\. If its session worked long, Rails asks you how to go on/);
});

test('R25-F9 I1-3: for a retry whose lookup was sent, the confirmation judges its session by the directory saved with the lookup, where it runs, not the directory the run moved to', async () => {
  const limit = { kind: 'usage_limit' as const, message: "You've hit your limit", resetAt: reset };
  const cwd = (dir: string) => ({ vars: { cwd: dir }, artifacts: [] });
  const sent = (retry: NonNullable<PendingStep['retry']>) => runOf({
    status: 'failed',
    error: 'connection reset',
    current: cwd('/work/next'),
    history: [
      rec(0, 'plan', { context: cwd('/work/rails') }),
      rec(1, 'fan', { from: 0, context: cwd('/work/rails') }),
      rec(2, 'd', { from: 1, status: 'failed', exitCode: 1, failure: limit, session: 's-d', context: cwd('/work/rails') }),
    ],
    resumePoint: {
      pending: [{ stepId: 'd', from: 1, retry, selection: { kind: 'asking', request: { key: 'r1/3', model: 'fable' }, context: cwd('/work/rails') } }],
      joins: {},
      reopen: [],
    },
  });
  const cases = [
    [{ kind: 'wait', stepIndex: 2 }, '#2 Tone (failed): waits for claude-work, then tries to resume its session'],
    [{ kind: 'fresh', stepIndex: 2 }, '#2 Tone (failed): a fresh session, or its own session again if its login is the first with room'],
  ] as const;
  for (const [retry, line] of cases) {
    serve({ r1: () => sent(retry) });
    app = await mountApp('/runs/r1');
    assert.deepEqual(items(await openResume(), 'Runs again'), [line], `a ${retry.kind} attempt`);
    app.unmount();
    app = undefined;
  }
});

test('R25-F1: a usage-limit retry whose lookup was sent or refused for now keeps its place, so the confirmation promises no quota question', async () => {
  const limit = { kind: 'usage_limit' as const, message: "You've hit your limit", resetAt: reset };
  const begun = runOf({
    status: 'failed',
    error: 'step exited 1',
    history: [
      rec(0, 'plan'),
      rec(1, 'fan', { from: 0 }),
      rec(2, 'a', { from: 1, status: 'failed', exitCode: 1, failure: limit }),
      rec(3, 'c', { from: 1, status: 'failed', exitCode: 1, failure: limit }),
    ],
    resumePoint: {
      pending: [
        { stepId: 'a', from: 1, retry: { kind: 'fresh', stepIndex: 2 }, selection: { kind: 'asking', request: { key: 'r1/4', model: 'fable' } } },
        { stepId: 'c', from: 1, retry: { kind: 'fresh', stepIndex: 3 }, selection: { kind: 'waiting', notBefore: reset, reason: 'every login for fable is out' } },
      ],
      joins: {},
      reopen: [],
    },
  });
  serve({ r1: () => begun });
  app = await mountApp('/runs/r1');
  const shown = await openResume();
  assert.deepEqual(items(shown, 'Runs again'), ['#2 Test A (failed): a fresh session', '#3 Docs (failed): a fresh session']);
  assert.doesNotMatch(shown.textContent ?? '', /has no answer to a quota question/);
});

test('U5.1: a run that failed before points were saved resumes its last step, and says that Resume may ask instead', async () => {
  serve({ r2: () => legacy });
  app = await mountApp('/runs/r2');
  const shown = await openResume();
  assert.deepEqual(items(shown, 'Runs again'), ['#1 Notify (failed): a fresh session']);
  assert.match(shown.textContent ?? '', /failed before Rails saved recovery points/);
  assert.match(shown.textContent ?? '', /stopped on a usage limit, Rails may ask you how to go on instead/);
});

const form = () => document.querySelector<HTMLFormElement>('.answer-form');
const options = (scope: ParentNode) => [...scope.querySelectorAll('[aria-label="Options"] button')].map((b) => b.textContent);
const pressed = (scope: ParentNode) => [...scope.querySelectorAll('[aria-pressed="true"]')].map((b) => b.textContent);

test('U5.2, V3.D, V3.W: a quota question on the run page needs one choice, has no Decline, keeps a note and sends once', async () => {
  const answer = held<Run>();
  let current = asking;
  const api = serve({ r1: () => current }, { 'POST /api/requests/q1/answer': async () => (current = await answer.promise) });
  app = await mountApp('/runs/r1');
  const shown = await waitFor(form, 'the quota form');
  assert.deepEqual(options(shown), QUOTA);
  assert.ok(!button('Decline', shown));
  const submit = button('Answer', shown)!;
  assert.equal(submit.disabled, true, 'no default choice');
  await type(shown.querySelector('textarea')!, 'Stop');
  assert.equal(submit.disabled, true, 'text is no choice');
  assert.match(shown.textContent ?? '', /Choose one of: Wait, Switch now, Stop\./);

  await type(shown.querySelector('textarea')!, 'back at nine');
  await click(button('Wait', shown)!);
  assert.equal(submit.disabled, false);
  await click(submit);
  await click(submit);
  answer.resolve(answered(asking, 'Wait'));
  await waitFor(() => form() === null, 'the form to close');
  assert.deepEqual(api.bodiesSentTo('POST /api/requests/q1/answer'), [{ option: 'Wait', text: 'back at nine' }]);
});

test('U5.2, V3.W: on the Inbox a quota question takes one choice, and an answer given elsewhere first reloads the Inbox', async () => {
  let open = true;
  const api = serveFakeApi({
    'GET /api/requests': () => [summary(open ? quota('q1', 'open') : quota('q1', 'answered', { answer: { option: 'Wait', text: '', by: 'inbox', at: v2 } }))],
    'POST /api/requests/q1/answer': () => {
      open = false;
      return failure(409, 'request "Notify used…" is not open');
    },
  });
  app = await mountApp('/inbox');
  const shown = await waitFor(form, 'the quota form');
  assert.deepEqual(options(shown), QUOTA);
  assert.ok(!button('Decline', shown));
  assert.ok(document.querySelector('.request-title a[href="/runs/r1"], .facts a[href="/runs/r1"]'), 'the run is linked');
  await click(button('Switch now', shown)!);
  await click(button('Answer', shown)!);
  await waitFor(() => form() === null, 'the Inbox to reload', 1000);
  assert.match(document.querySelector('.closed-requests')?.textContent ?? '', /Wait/);
  assert.deepEqual(api.bodiesSentTo('POST /api/requests/q1/answer'), [{ option: 'Switch now', text: '' }]);
});

test('U5.2, V3.T: sibling quota questions keep their own choices and send to their own IDs', async () => {
  const answeredIds = new Set<string>();
  const older = quota('qa', 'open', { createdAt: at });
  const newer = quota('qb', 'open', { createdAt: v2, runId: 'r2' });
  const api = serveFakeApi({
    'GET /api/requests': () => [older, newer].map((q) => summary(answeredIds.has(q.id) ? { ...q, status: 'answered' } : q)),
    'POST /api/requests/qa/answer': () => (answeredIds.add('qa'), asking),
    'POST /api/requests/qb/answer': () => (answeredIds.add('qb'), asking),
  });
  app = await mountApp('/inbox');
  await waitFor(() => document.querySelectorAll('.answer-form').length === 2, 'both forms');
  const [first, second] = document.querySelectorAll<HTMLElement>('.requests > li');
  await click(button('Switch now', first)!);
  await click(button('Wait', second)!);
  assert.deepEqual([pressed(first), pressed(second)], [['Switch now'], ['Wait']]);

  await click(button('Answer', first)!);
  await waitFor(() => document.querySelectorAll('.answer-form').length === 1, 'the newer one to close');
  const left = document.querySelector<HTMLElement>('.requests > li')!;
  assert.deepEqual(pressed(left), ['Wait'], 'the older keeps its own choice');
  await click(button('Answer', left)!);
  await waitFor(() => form() === null, 'both answered');
  assert.deepEqual(
    writes(api).map((w) => [w.route, w.body]),
    [['POST /api/requests/qb/answer', { option: 'Switch now', text: '' }], ['POST /api/requests/qa/answer', { option: 'Wait', text: '' }]],
  );
});

test('U5.2, V3.S: a question asked again under a new ID starts with no choice', async () => {
  let reissued = false;
  serveFakeApi({
    'GET /api/requests': () => (reissued
      ? [summary(quota('q9', 'open', { createdAt: v2 })), summary(quota('q8', 'cancelled'))]
      : [summary(quota('q8', 'open'))]),
    'POST /api/requests/q8/answer': () => {
      reissued = true;
      return failure(409, 'request "Notify used…" is not open');
    },
  });
  app = await mountApp('/inbox');
  await click(button('Stop', await waitFor(form, 'the form'))!);
  await click(button('Answer', form()!)!);
  await waitFor(() => document.querySelector('.closed-requests'), 'the old question closed', 1000);
  const fresh = form()!;
  assert.deepEqual(pressed(fresh), []);
  assert.equal(button('Answer', fresh)?.disabled, true);
});

test('U5.2, V3.C: a reload never sends a draft choice or note', async () => {
  const api = serveFakeApi({ 'GET /api/requests': () => [summary(quota('q1', 'open'))] });
  app = await mountApp('/inbox');
  const shown = await waitFor(form, 'the form');
  await click(button('Wait', shown)!);
  await type(shown.querySelector('textarea')!, 'draft');
  app.unmount();
  app = await mountApp('/inbox');
  const again = await waitFor(form, 'the form after a reload');
  assert.deepEqual(pressed(again), []);
  assert.equal(again.querySelector('textarea')?.value, '');
  assert.deepEqual(writes(api), []);
});

test('U5.2, V3.P, V2.P: an answer on a paused run keeps it paused and its wait says so; Cancel closes the form and clears the waits', async () => {
  const before = { ...asking, status: 'paused' as const };
  let current: Run = before;
  serve({ r1: () => current }, {
    'POST /api/requests/q1/answer': () => (current = answered(before, 'Wait')),
    'POST /api/runs/r1/cancel': () => (current = {
      ...current, status: 'cancelled', pending: [],
      requests: current.requests.map((r) => (r.status === 'open' ? { ...r, status: 'cancelled' as const } : r)),
    }),
  });
  window.confirm = () => true;
  app = await mountApp('/runs/r1');
  await click(button('Wait', await waitFor(form, 'the form'))!);
  await click(button('Answer', form()!)!);
  await waitFor(() => form() === null, 'the answer');
  assert.match(title(), /paused/);
  assert.equal(banners().length, 1);
  assert.match(banners()[0], /Paused: nothing starts until you resume the run\./);

  current = { ...current, status: 'waiting', pending: [], requests: [...current.requests, quota('q2', 'open')] };
  await waitFor(form, 'a second question', 3000);
  await click(button('Stop', form()!)!);
  await click(button('Cancel', header())!);
  await waitFor(() => title().includes('cancelled'), 'the cancelled run');
  assert.ok(!form());
  assert.deepEqual(banners(), []);
});

test('U5.2, V3.D: a quota reply the Inbox could not read leaves the Rails form open with the reason', async () => {
  const error = 'Choose exactly one of: Wait, Switch now, Stop';
  serve({ r1: () => ({ ...asking, requests: [quota('q1', 'open', { review: { threadId: 't1', error } })] }) });
  app = await mountApp('/runs/r1');
  const shown = await waitFor(form, 'the form');
  assert.ok(!shown.closest('[hidden]'));
  assert.match(document.querySelector('.waiting-banner')?.textContent ?? '', new RegExp(`Plannotator: ${error}`));
});

const waits = runOf({
  history: [
    rec(0, 'a', { status: 'failed', exitCode: 1, failure: { kind: 'capacity', message: 'overloaded' } }),
    rec(1, 'c', { status: 'failed', exitCode: 1, failure: { kind: 'usage_limit', message: 'limit', resetAt: reset } }),
    rec(2, 'd', { status: 'failed', exitCode: 1, finishedAt: '2026-12-14T16:10:00.000Z', failure: { kind: 'usage_limit', message: 'limit' } }),
    rec(3, 'notify', { status: 'running', finishedAt: undefined, exitCode: undefined, runner: runner('chatgpt', 'gpt-6-astra', 'fallback to gpt-6-astra: preferred harness; claude-work: Week (Fable) exhausted') }),
  ],
  pending: [
    { stepId: 'a', retry: { stepIndex: 0, attempt: 1, maxAttempts: 3, notBefore: check } },
    { stepId: 'c', retry: { kind: 'wait', stepIndex: 1 }, selection: { kind: 'waiting', notBefore: reset, reason: `wait for claude-work to reset at ${reset}` } },
    { stepId: 'd', retry: { kind: 'fresh', stepIndex: 2 }, selection: { kind: 'waiting', notBefore: check, reason: `no account can run fable now (claude-work: refused an earlier attempt, blocked until ${check})` } },
  ],
});

test('U5.3, V2.C, V2.W, V2.T: each saved wait shows its step, reason, local time and whether that time is an estimate, also after a reload', async () => {
  serve({ r1: () => waits });
  for (const _ of ['first', 'reload']) {
    app?.unmount();
    app = await mountApp('/runs/r1');
    await waitFor(() => banners().length === 3, 'three waits');
    const [capacity, known, estimate] = banners();
    assert.equal(capacity, `Model at capacity. Test A: retry 1 of 3 is scheduled. Earliest start: ${local(check)}.`);
    assert.equal(known, `Waiting for a runner. Docs (another attempt of #1): wait for claude-work to reset at ${reset}. Tries again at ${local(reset)}, when the login resets.`);
    assert.equal(estimate, `Waiting for a runner. Tone (another attempt of #2): no account can run fable now (claude-work: refused an earlier attempt, blocked until ${check}). Checks again at about ${local(check)}: no reset time is known.`);
  }
  const notify = [...document.querySelectorAll('.history-item')][3];
  assert.match(notify.textContent ?? '', /gpt-6-astra/);
  assert.match(notify.textContent ?? '', /fallback to gpt-6-astra: preferred harness/);
});

test('I7-6: a wait for a time the broker named, which no source explains, claims no reset', async () => {
  const reason = 'every login for fable is out: claude-work until 20:30';
  serve({ r1: () => runOf({ history: [rec(0, 'plan')], pending: [{ stepId: 'notify', from: 0, selection: { kind: 'waiting', notBefore: reset, reason } }] }) });
  app = await mountApp('/runs/r1');
  await waitFor(() => banners().length === 1, 'the wait');
  assert.equal(banners()[0], `Waiting for a runner. Notify: ${reason}. Tries again at ${local(reset)}.`);
});

test('U5.3, V2.P: a paused run says each wait is paused; a cancelled run shows none', async () => {
  let current: Run = { ...waits, status: 'paused' };
  serve({ r1: () => current });
  app = await mountApp('/runs/r1');
  await waitFor(() => banners().length === 3, 'three waits');
  assert.match(banners()[0], /is paused\./);
  assert.ok(banners().slice(1).every((b) => b.endsWith('Paused: nothing starts until you resume the run.')), banners().join('\n'));
  current = { ...waits, status: 'cancelled' };
  app.unmount();
  app = await mountApp('/runs/r1');
  await waitFor(() => title().includes('cancelled'), 'the cancelled run');
  assert.deepEqual(banners(), []);
});

test('U5.3, V2.S, V2.D: repeated polls never duplicate waits, history or questions, and a fresh one replaces the wait it ended', async () => {
  const before = { ...answered(asking, 'Wait'), requests: [...answered(asking, 'Wait').requests, question('q4', 0, 'open', { stepName: 'Plan' })] };
  const after: Run = {
    ...before,
    pending: [],
    history: [...before.history, rec(2, 'notify', { from: 0, status: 'running', finishedAt: undefined, exitCode: undefined, retry: { kind: 'wait', of: 1, resumed: true } })],
  };
  let gets = 0;
  serve({ r1: () => (++gets >= 3 ? after : before) });
  app = await mountApp('/runs/r1');
  await waitFor(() => banners().length === 2, 'the wait and the question');
  const counts = () => [banners().length, document.querySelectorAll('.history-item').length, document.querySelectorAll('.answer-form').length];
  assert.deepEqual(counts(), [2, 2, 1]);
  await waitFor(() => gets === 2, 'a second poll', 3000);
  await settle();
  assert.deepEqual(counts(), [2, 2, 1], 'the same run polled again');
  await waitFor(() => document.querySelectorAll('.history-item').length === 3, 'the attempt that ended the wait', 3000);
  assert.deepEqual(counts(), [1, 3, 1]);
  assert.doesNotMatch(banners().join('\n'), /Waiting for a runner/);
});

test('failed legacy confirmation warns about detached work and sends only the displayed identity and version', async () => {
  const failed = structuredClone(withPoint);
  failed.history[4].exitCode = 137;
  const route = 'POST /api/runs/r1/steps/4/confirm-ended';
  const api = serve({ r1: () => ({ ...failed, confirmations: [{ index: 4, attemptId: 'shown-id' }] }) }, {
    [route]: () => ({ ...failed, updatedAt: v2 }),
  });
  app = await mountApp('/runs/r1');
  const confirm = await waitFor(() => button('Confirm step #4 ended'), 'legacy confirmation');
  assert.match(document.body.textContent ?? '', /detached work/);
  const original = window.confirm;
  try {
    window.confirm = () => false;
    await click(confirm);
    assert.deepEqual(writes(api), []);
    window.confirm = () => true;
    await click(confirm);
    await waitFor(() => !button('Confirm step #4 ended'), 'confirmation saved');
    assert.deepEqual(writes(api), [{ route, body: { attemptId: 'shown-id', expectedUpdatedAt: at } }]);
    assert.match((await openResume()).textContent ?? '', /detached work/);
  } finally { window.confirm = original; }
});
