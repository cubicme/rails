// Capacity retry policy. The engine persists this schedule and dispatches it on a later tick.
// A retry is pinned to the failed attempt's runner like a continuation (continuation.ts: pinStep,
// runnerRequest, commandForSession): the same harness and account, model and effort, so the failed
// session can be resumed. A step the broker could not serve (`none`) has no provider failure and is
// never retried here.
import type { PendingRetry, Step, StepRecord } from '../shared/types';

export const CAPACITY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const;

export function nextCapacityRetry(record: StepRecord, now: number): PendingRetry | undefined {
  if (record.failure?.kind !== 'capacity') return undefined;
  const attempt = (record.retry?.attempt ?? 0) + 1;
  const delay = CAPACITY_RETRY_DELAYS_MS[attempt - 1];
  if (delay === undefined) return undefined;
  return {
    stepIndex: record.index,
    attempt,
    maxAttempts: CAPACITY_RETRY_DELAYS_MS.length,
    notBefore: new Date(now + delay).toISOString(),
  };
}

export function stepForRetry(step: Step, failed: StepRecord): Step {
  return {
    ...step,
    dispatch: `${step.dispatch}\n\n` +
      `The previous attempt (step ${failed.index}) stopped because the model was at capacity.\n` +
      'Continue the unfinished work. First inspect the existing files, commits, artifacts and external state.\n' +
      'Do not repeat completed actions such as creating a PR or posting a comment.\n' +
      'Finish with the reporting lines required below.',
  };
}
