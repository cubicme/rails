// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/HistoryItem.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { ModelPrice } from '../../../shared/broker';
import type { Call, StepRecord } from '../../../shared/types';
import { CATALOG } from '../testing/fakeBroker';
import { HistoryItem } from './HistoryItem';

const at = '2026-11-02T00:00:00.000Z';
const attempt: StepRecord = {
  index: 0,
  stepId: 's1',
  stepName: 'Implement',
  kind: 'agent',
  context: { vars: {}, artifacts: [] },
  protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
  startedAt: at,
  finishedAt: at,
  exitCode: 0,
  status: 'succeeded',
  artifactsOut: [],
};

function render(record: StepRecord, price?: ModelPrice): string {
  return renderToStaticMarkup(<HistoryItem runId="r1" record={record} requests={[]} calls={[]} price={price} onViewArtifact={() => {}} />);
}

/** The facts of the attempt, as [term, text] pairs. */
function facts(html: string): [string, string][] {
  return [...html.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, '')]);
}

test('an attempt shows which harness, account and model ran it, the reason, and its token counts when present', () => {
  const reason = 'work accounts exhausted; using personal account claude-personal';
  const html = render({
    ...attempt,
    tokens: { input: 12_345, output: 1_234, cached: 9_000 },
    runner: {
      assignmentId: 'as1',
      harness: 'claude',
      kind: 'claude',
      account: 'claude-personal',
      model: 'fable',
      harnessModel: 'fable',
      effort: 'max',
      driver: 'interactive',
      reason,
    },
  });
  const shown = facts(html);
  for (const fact of [
    ['Harness', 'claude'],
    ['Account', 'claude-personal'],
    ['Model', 'fable'],
    ['Effort', 'max'],
    ['Driver', 'interactive'],
    ['Why', reason],
    ['Tokens', '12.3k in / 1.2k out'],
  ]) {
    assert.ok(shown.some(([term, text]) => term === fact[0] && text === fact[1]), `${fact.join(': ')} in ${JSON.stringify(shown)}`);
  }
  assert.match(html, /<span class="badge harness" title="work accounts exhausted[^"]*">claude<\/span>/);
  assert.match(html, /<dd title="12,345 in \/ 1,234 out; 9,000 of the input read from cache">/, 'the exact counts on hover');

  // An attempt whose log gave no counts names none.
  const untold = render({ ...attempt, runner: { assignmentId: 'as1', harness: 'claude', kind: 'claude', account: 'claude-work', model: 'opus', harnessModel: 'opus', driver: 'batch', reason } });
  assert.equal(new Map(facts(untold)).get('Harness'), 'claude');
  assert.equal(new Map(facts(untold)).has('Tokens'), false);
});

test('a model the harness names otherwise shows both names; no effort is the default', () => {
  const html = render({
    ...attempt,
    runner: {
      assignmentId: 'as2',
      harness: 'pi',
      kind: 'pi',
      account: 'chatgpt',
      model: 'gpt-6-astra',
      harnessModel: 'openai/gpt-6-astra',
      driver: 'batch',
      reason: 'preferred harness',
    },
  });
  const shown = new Map(facts(html));
  assert.equal(shown.get('Model'), 'gpt-6-astra as openai/gpt-6-astra');
  assert.equal(shown.get('Effort'), 'default');
});

test('an attempt the broker could not serve shows its error', () => {
  const error = 'no account can run fable now: claude-work: Week (Fable) exhausted';
  const html = render({ ...attempt, status: 'failed', exitCode: undefined, error });
  assert.ok(html.includes(`<div class="error-banner">${error}</div>`), html);
  assert.equal(new Map(facts(html)).get('Runner'), 'none');
  assert.doesNotMatch(html, /badge harness|<dt>Harness<\/dt>/);
  // Nothing ran, so there is no prompt and no log to open.
  assert.doesNotMatch(html, />\s*Prompt\s*</);
  assert.doesNotMatch(html, />\s*(Log|Hide log)\s*</);
});

test("an attempt shows where it ran: its step's own directory when it had one, else the run's cwd", () => {
  const inRun = { ...attempt, context: { vars: { cwd: '/work/app' }, artifacts: [] } };
  assert.equal(new Map(facts(render(inRun))).get('Ran in'), '/work/app');
  assert.equal(new Map(facts(render({ ...inRun, cwd: '/work/wt-1' }))).get('Ran in'), '/work/wt-1');
});

test('a script step names no runner', () => {
  const html = render({ ...attempt, kind: 'script' });
  assert.doesNotMatch(html, /<dt>(Runner|Harness)<\/dt>/);
});

const FABLE = CATALOG.models.find((m) => m.id === 'fable')!.price!;
const onFable: StepRecord = {
  ...attempt,
  runner: { assignmentId: 'as3', harness: 'claude', kind: 'claude', account: 'claude-work', model: 'fable', harnessModel: 'fable', driver: 'batch', reason: '' },
  // 1M in: 600k read from cache, 100k written to it, 300k fresh.
  tokens: { input: 1_000_000, output: 10_000, cached: 600_000, cacheWrite: 100_000 },
};

/** The Tokens fact of the attempt, priced at `price`. */
const tokensFact = (record: StepRecord, price?: ModelPrice) => new Map(facts(render(record, price))).get('Tokens');

test('an attempt on a priced model shows its tokens and their list price; an unpriced model shows the tokens alone', () => {
  // 300k fresh at 10, 600k cache reads at 0.25, 100k cache writes at 20, 10k out at 50, per million.
  assert.equal(tokensFact(onFable, FABLE), '1M in / 10k out · ≈ $5.65');
  assert.equal(tokensFact(onFable), '1M in / 10k out', 'no price, no money');
});

test('the hover text of the tokens has the exact counts with the cache writes', () => {
  assert.match(
    render(onFable, FABLE),
    /<dd title="1,000,000 in \/ 10,000 out; 600,000 of the input read from cache; 100,000 written to cache">/,
  );
});

test('a failed attempt shows what it spent and says it is not counted', () => {
  const failed = { ...onFable, status: 'failed' as const, exitCode: 1 };
  assert.equal(tokensFact(failed, FABLE), '1M in / 10k out · ≈ $5.65 · not counted');
  assert.equal(tokensFact(failed), '1M in / 10k out · not counted');
});

test('a split record has no Prompt and no Log button; a join record has a Message button', () => {
  const gateway = { ...attempt, startedAt: at, finishedAt: at, report: { vars: {} } };
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons(render({ ...gateway, kind: 'split' })), []);
  assert.deepEqual(buttons(render({ ...gateway, kind: 'join', joined: [1, 2], messageArtifact: '3-join.md' })), ['Message']);
  assert.deepEqual(buttons(render({ ...gateway, kind: 'script' })), ['Log'], 'a script record keeps its log');
});

const onWork = { assignmentId: 'as4', harness: 'claude', kind: 'claude' as const, account: 'claude-work', model: 'fable', harnessModel: 'fable', driver: 'batch' as const, reason: '' };

test('another attempt names its source step and whether its agent session was resumed; scripts and refusals claim no session', () => {
  const again = (over: Partial<StepRecord>) => new Map(facts(render({ ...attempt, ...over })));
  assert.equal(again({ runner: onWork, retry: { kind: 'fresh', of: 3, resumed: false } }).get('Retry of'), 'step #3 (fresh session)');
  assert.equal(again({ runner: onWork, retry: { kind: 'wait', of: 3, resumed: true } }).get('Retry of'), 'step #3 after waiting for its login (resumed session)');
  assert.equal(again({ runner: onWork, retry: { kind: 'wait', of: 3, resumed: false } }).get('Retry of'), 'step #3 after waiting for its login (fresh session)');
  assert.equal(again({ kind: 'script', retry: { kind: 'fresh', of: 4, resumed: false } }).get('Retry of'), 'step #4');
  assert.equal(again({ status: 'failed', error: 'no runner: none', retry: { kind: 'fresh', of: 3, resumed: false } }).get('Retry of'), 'step #3');
  assert.equal(again({ runner: onWork, retry: { of: 0, attempt: 2, resumed: true } }).get('Capacity retry'), '2 of step #0 (resumed session)');
  assert.equal(again({ status: 'failed', error: 'no runner: none', retry: { of: 0, attempt: 2, resumed: false } }).get('Capacity retry'), '2 of step #0');
});

test('an attempt stopped by a limit says which, and when its login resets or that no reset time is known', () => {
  const limit = (failure: StepRecord['failure']) => new Map(facts(render({ ...attempt, runner: onWork, status: 'failed', exitCode: 1, failure }))).get('Limit');
  const resetAt = '2026-12-14T20:30:00.000Z';
  assert.equal(limit({ kind: 'usage_limit', message: 'limit', resetAt }), `usage limit, resets ${new Date(resetAt).toLocaleString()}`);
  assert.equal(limit({ kind: 'usage_limit', message: 'limit' }), 'usage limit, no reset time is known');
  assert.equal(limit({ kind: 'capacity', message: 'overloaded' }), 'model at capacity');
  assert.equal(limit(undefined), undefined);
});

const echoCall: Call = {
  id: 'call-1',
  tool: 'echo',
  workflowId: 'w-echo',
  input: { word: 'hi' },
  stepIndex: 0,
  stepName: 'Implement',
  childRunId: 'child-1',
  status: 'done',
  result: { state: 'done', outputs: { reply: 'hi back' }, at },
  answers: [],
  createdAt: at,
};

function renderWithCalls(record: StepRecord, calls: Call[]): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <HistoryItem runId="r1" record={record} requests={[]} calls={calls} onViewArtifact={() => {}} />
    </MemoryRouter>,
  );
}

test("a record that called shows the tool, the call's status, a link to the tool's run and the inputs", () => {
  const html = renderWithCalls({ ...attempt, called: 'call-1' }, [echoCall]);
  const shown = new Map(facts(html));
  assert.equal(shown.get('Called'), "echo done Open the tool&#x27;s run");
  assert.match(html, /<a href="\/runs\/child-1">Open the tool&#x27;s run<\/a>/);
  assert.equal(shown.get('Inputs'), 'wordhi');
  assert.equal(shown.has('Outcome'), false, 'a call ignores the outcome');
});

test('a refused call shows why, and links to no run', () => {
  const refused: Call = {
    ...echoCall,
    tool: 'nope',
    workflowId: undefined,
    input: {},
    childRunId: undefined,
    status: 'failed',
    result: { state: 'failed', error: 'no tool is called nope', outputs: {}, at },
  };
  const html = renderWithCalls({ ...attempt, called: 'call-1' }, [refused]);
  const shown = new Map(facts(html));
  assert.equal(shown.get('Called'), 'nope failed Refused: no tool is called nope');
  assert.equal(shown.get('Inputs'), 'None.');
  assert.doesNotMatch(html, /<a /);
});

const holdCall: Call = {
  ...echoCall,
  tool: 'hold',
  status: 'working',
  waiter: 1,
  answers: [{ stepIndex: 1, requestId: 'q-child', option: 'stop', text: 'we are done', at }],
};

test('a record that answered shows the call and its answer; a refused answer shows why', () => {
  const answering: StepRecord = { ...attempt, index: 1, answered: { call: 'call-1' } };
  const html = renderWithCalls(answering, [holdCall]);
  assert.equal(new Map(facts(html)).get('Answered'), 'call hold Open the tool&#x27;s runstopwe are done');
  assert.match(html, /<a href="\/runs\/child-1">/);
  assert.equal(new Map(facts(html)).has('Outcome'), false, 'an answer ignores the outcome');

  const refused = renderWithCalls({ ...answering, answered: { call: 'call-1', error: 'call call-1 is not waiting for an answer' } }, [holdCall]);
  assert.equal(
    new Map(facts(refused)).get('Answered'),
    'call hold Open the tool&#x27;s runRefused: call call-1 is not waiting for an answer',
  );
});

test("a continuation after a call names the call's tool and the result's state", () => {
  const ready = { state: 'ready' as const, requestId: 'q-child', question: { title: 'Stop?', options: ['stop'] }, outputs: {}, at };
  const html = renderWithCalls({ ...attempt, index: 2, continues: { call: 'call-1', result: ready, resumed: true } }, [echoCall]);
  assert.equal(new Map(facts(html)).get('Continues'), 'call echo, ready (resumed)');
});
