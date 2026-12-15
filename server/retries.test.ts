import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RunnerRecord, StepRecord } from '../shared/types';
import { USAGE_RECHECK_MS } from '../shared/recovery';
import { blocksFor, planRetry, restartEntry, sessionWorkMs } from './retries';

const NOW = Date.parse('2026-12-14T17:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function runner(account: string): RunnerRecord {
  return { assignmentId: `asg-${account}`, harness: 'claude', kind: 'claude', account, model: 'opus', harnessModel: 'claude-opus-5-5', driver: 'batch', reason: 'test' };
}

function failed(index: number, account: string, extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index,
    stepId: 'review',
    stepName: 'Review',
    kind: 'agent',
    runner: runner(account),
    failure: { kind: 'usage_limit', message: 'limit' },
    from: 0,
    context: { vars: { cwd: '/p' }, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: iso(NOW - 60_000),
    finishedAt: iso(NOW - 1_000),
    status: 'failed',
    artifactsOut: [],
    ...extra,
  };
}

describe('blocksFor', () => {
  test('each login a usage limit stopped, until its latest reset, while that is ahead; other failures block nothing', () => {
    const chain = [
      failed(3, 'claude-work', { failure: { kind: 'usage_limit', message: 'limit', resetAt: iso(NOW + 600_000) } }),
      failed(2, 'claude-personal', { failure: { kind: 'capacity', message: 'busy' } }),
      failed(1, 'claude-work', { failure: { kind: 'usage_limit', message: 'limit', resetAt: iso(NOW + 3_600_000) } }),
    ];
    assert.deepEqual(blocksFor(chain, NOW, false), [{ account: 'claude-work', until: iso(NOW + 3_600_000) }]);
    assert.equal(blocksFor([failed(1, 'claude-work', { failure: undefined })], NOW, false), undefined, 'no quota history, no blocks');
  });

  test('a limit without a reset time blocks its login until a check five minutes after the failure', () => {
    const rec = failed(1, 'chatgpt');
    assert.deepEqual(blocksFor([rec], NOW, false), [{ account: 'chatgpt', until: iso(NOW - 1_000 + USAGE_RECHECK_MS) }]);
  });

  test("a first lookup blocks the source's login although its reset passed, for five minutes from now; a recheck drops it", () => {
    const late = failed(4, 'claude-work', { failure: { kind: 'usage_limit', message: 'limit', resetAt: iso(NOW - 60_000) } });
    const earlier = failed(2, 'claude-personal', { failure: { kind: 'usage_limit', message: 'limit', resetAt: iso(NOW - 1) } });
    assert.deepEqual(blocksFor([late, earlier], NOW, false), [{ account: 'claude-work', until: iso(NOW + USAGE_RECHECK_MS) }], 'only the source gets the grace');
    assert.equal(blocksFor([late, earlier], NOW, true), undefined, 'a recheck never extends it');
  });
});

describe('restartEntry', () => {
  test('a fresh or wait attempt keeps the step, its from and the workflow answer, and names its source', () => {
    const rec = failed(5, 'claude-work', { continues: { request: 'q1', resumed: true } });
    assert.deepEqual(restartEntry(rec, 'fresh'), { stepId: 'review', from: 0, answer: 'q1', retry: { kind: 'fresh', stepIndex: 5 } });
  });

  test('a wait waits for the reset the provider named, or for a check five minutes after the failure', () => {
    const known = failed(5, 'claude-work', { failure: { kind: 'usage_limit', message: 'limit', resetAt: '2026-12-14T20:30:00.000Z' } });
    assert.deepEqual(restartEntry(known, 'wait').selection, {
      kind: 'waiting', notBefore: '2026-12-14T20:30:00.000Z', reason: 'wait for claude-work to reset at 2026-12-14T20:30:00.000Z',
    });
    const check = iso(NOW - 1_000 + USAGE_RECHECK_MS);
    assert.deepEqual(restartEntry(failed(5, 'claude-work'), 'wait').selection, {
      kind: 'waiting', notBefore: check, reason: `wait for claude-work: no reset time is known, so check again at ${check}`,
    });
  });
});

describe('planRetry', () => {
  const run = (length: number) => ({ history: Array.from({ length }) }) as never;

  test('a usage limit queues a fresh attempt while the run has steps left, then follows with a note', () => {
    const rec = failed(1, 'claude-work');
    assert.deepEqual(planRetry(run(2), rec, { maxStepsPerRun: 3, quotaAskAfterMs: 600_000 }, NOW), { kind: 'queue', entry: restartEntry(rec, 'fresh') });
    assert.deepEqual(planRetry(run(3), rec, { maxStepsPerRun: 3, quotaAskAfterMs: 600_000 }, NOW), { kind: 'follow', note: ' Retry stopped: step limit reached.' });
  });

  test("a capacity failure right after a fresh attempt starts its own series at the first delay", () => {
    const rec = failed(2, 'chatgpt', { failure: { kind: 'capacity', message: 'busy' }, retry: { kind: 'fresh', of: 1, resumed: false } });
    assert.deepEqual(planRetry(run(3), rec, { maxStepsPerRun: 30, quotaAskAfterMs: 600_000 }, NOW), {
      kind: 'queue',
      entry: { stepId: 'review', from: 0, retry: { stepIndex: 2, attempt: 1, maxAttempts: 3, notBefore: iso(NOW + 30_000) } },
    });
  });
});

describe('sessionWorkMs and the quota question (unit 3)', () => {
  const policy = { maxStepsPerRun: 30, quotaAskAfterMs: 600_000 };
  const minutes = (from: number, to: number) => ({ startedAt: iso(NOW + from * 60_000), finishedAt: iso(NOW + to * 60_000) });
  const runOf = (...history: StepRecord[]) => ({ history }) as never;

  test('Q3.S, Q3.P, Q3.T, Q3.D: the records of one session add up, gaps and other sessions do not; a reread gives the same answer', () => {
    const first = failed(0, 'claude-work', { session: 's', failure: undefined, status: 'succeeded', ...minutes(0, 8) });
    const other = failed(1, 'claude-work', { session: 'other', ...minutes(0, 30) });
    const resumed = failed(2, 'claude-work', { session: 's', continues: { request: 'q', resumed: true }, ...minutes(180, 183) });
    const run = runOf(first, other, resumed);
    assert.equal(sessionWorkMs(run, resumed), 11 * 60_000);
    assert.equal(sessionWorkMs(run, other), 30 * 60_000);
    assert.deepEqual(planRetry(run, resumed, policy, NOW), { kind: 'ask', workedMs: 11 * 60_000 });
    assert.deepEqual(planRetry(run, resumed, policy, NOW), planRetry(structuredClone(run), resumed, policy, NOW));
  });

  test('U3.2: an attempt without a token counts alone; an invalid time or a resumed attempt without a token is unknown and asks', () => {
    const lone = failed(1, 'claude-work', minutes(0, 6));
    assert.equal(sessionWorkMs(runOf(failed(0, 'claude-work', minutes(0, 6)), lone), lone), 6 * 60_000);
    assert.deepEqual(planRetry(runOf(lone), lone, policy, NOW), { kind: 'queue', entry: restartEntry(lone, 'fresh') });
    for (const rec of [
      failed(0, 'claude-work', { finishedAt: undefined }),
      failed(0, 'claude-work', { startedAt: 'not a time' }),
      failed(0, 'claude-work', minutes(5, 4)),
      failed(0, 'claude-work', { retry: { kind: 'wait', of: 0, resumed: true }, ...minutes(0, 1) }),
      failed(0, 'claude-work', { continues: { request: 'q', resumed: true }, ...minutes(0, 1) }),
    ]) {
      assert.equal(sessionWorkMs(runOf(rec), rec), undefined);
      assert.deepEqual(planRetry(runOf(rec), rec, policy, NOW), { kind: 'ask', workedMs: undefined });
    }
  });

  test('Q1.T, Q1.D: at the threshold it asks, one millisecond under it queues; zero always asks; at the step limit it follows', () => {
    const at = failed(0, 'claude-work', { startedAt: iso(NOW), finishedAt: iso(NOW + 600_000) });
    const under = failed(0, 'claude-work', { startedAt: iso(NOW), finishedAt: iso(NOW + 599_999) });
    assert.equal(planRetry(runOf(at), at, policy, NOW).kind, 'ask');
    assert.equal(planRetry(runOf(under), under, policy, NOW).kind, 'queue');
    const instant = failed(0, 'claude-work', { startedAt: iso(NOW), finishedAt: iso(NOW) });
    assert.equal(planRetry(runOf(instant), instant, { ...policy, quotaAskAfterMs: 0 }, NOW).kind, 'ask');
    assert.deepEqual(planRetry(runOf(at), at, { ...policy, maxStepsPerRun: 1 }, NOW), { kind: 'follow', note: ' Retry stopped: step limit reached.' });
  });
});
