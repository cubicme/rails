// Retry policy: what a failed attempt leads to, and what another attempt of it asks for. Pure functions
// over the run; the engine saves the result with the run and dispatches it on a later tick.
//
// Another attempt is one of three kinds (PendingStep.retry, StepRecord.retry in shared/types.ts):
//   capacity  no `kind`. The model was busy: up to three retries after 30, 60 and 120 seconds, pinned to
//             the failed attempt's runner (continuation.ts: pinStep, runnerRequest, commandForSession) so its
//             session can be resumed. Its `of` is the first attempt of its series.
//   fresh     a new session, never resumed. After a usage limit it asks for the model and effort its chain
//             started with (originOf) and blocks the logins that ran out (blocksFor); the broker then picks
//             another login, or the model's fallback.
//   wait      the same login, model and effort once the login has room again, resuming the session when it can.
// A fresh or wait attempt names its immediate source in `of`. A step the broker could not serve (`none`)
// has no provider failure and is never retried here. A usage limit of a session that worked quotaAskAfterMs
// or longer (sessionWorkMs) queues nothing: the engine asks the owner, whose Wait or Switch now queues it.

import type { RunnerRequest } from '../shared/broker';
import type { PendingRestart, PendingRetry, PendingStep, RetryLink, Run, Step, StepRecord } from '../shared/types';

export const CAPACITY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const;
/** [Guess] A usage limit that names no reset time is checked again this long after the failure. */
export const USAGE_RECHECK_MS = 300_000;

export function capacityLink(link: RetryLink | undefined): Exclude<RetryLink, { kind: string }> | undefined {
  return link !== undefined && !('kind' in link) ? link : undefined;
}

export function isCapacityRetry(retry: PendingStep['retry']): retry is PendingRetry {
  return retry !== undefined && !('kind' in retry);
}

export function nextCapacityRetry(record: StepRecord, now: number): PendingRetry | undefined {
  if (record.failure?.kind !== 'capacity') return undefined;
  const attempt = (capacityLink(record.retry)?.attempt ?? 0) + 1;
  const delay = CAPACITY_RETRY_DELAYS_MS[attempt - 1];
  if (delay === undefined) return undefined;
  return {
    stepIndex: record.index,
    attempt,
    maxAttempts: CAPACITY_RETRY_DELAYS_MS.length,
    notBefore: new Date(now + delay).toISOString(),
  };
}

export type RetryPlan =
  | { kind: 'queue'; entry: PendingStep }
  | { kind: 'ask'; workedMs: number | undefined }
  | { kind: 'follow'; note?: string };

export function sessionWorkMs(run: Run, rec: StepRecord): number | undefined {
  const session = rec.session || undefined;
  if (session === undefined && (rec.retry?.resumed || rec.continues?.resumed)) return undefined;
  const records = session === undefined ? [rec] : run.history.filter((r) => r.index <= rec.index && r.session === session);
  let total = 0;
  for (const r of records) {
    const ms = Date.parse(r.finishedAt ?? '') - Date.parse(r.startedAt);
    if (!Number.isFinite(ms) || ms < 0) return undefined;
    total += ms;
  }
  return total;
}

export function planRetry(run: Run, rec: StepRecord, policy: { maxStepsPerRun: number; quotaAskAfterMs: number }, now: number): RetryPlan {
  const room = run.history.length < policy.maxStepsPerRun;
  const stopped = ' Retry stopped: step limit reached.';
  switch (rec.failure?.kind) {
    case 'capacity': {
      const retry = nextCapacityRetry(rec, now);
      if (retry && room) return { kind: 'queue', entry: { ...againOf(rec), retry } };
      return { kind: 'follow', note: retry ? stopped : ` Retry limit reached (${capacityLink(rec.retry)?.attempt ?? 0} retries).` };
    }
    case 'usage_limit': {
      if (!room) return { kind: 'follow', note: stopped };
      const workedMs = sessionWorkMs(run, rec);
      if (workedMs !== undefined && workedMs < policy.quotaAskAfterMs) return { kind: 'queue', entry: restartEntry(rec, 'fresh') };
      return { kind: 'ask', workedMs };
    }
    default:
      return { kind: 'follow' };
  }
}

/** The step, previous record and workflow answer another attempt of `rec` keeps. */
function againOf(rec: StepRecord): PendingStep {
  return {
    stepId: rec.stepId,
    ...(rec.from !== undefined ? { from: rec.from } : {}),
    ...(rec.continues ? { answer: rec.continues.request } : {}),
  };
}

export function restartEntry(source: StepRecord, kind: PendingRestart['kind']): PendingStep {
  const entry: PendingStep = { ...againOf(source), retry: { kind, stepIndex: source.index } };
  if (kind === 'wait') {
    const notBefore = resetOf(source);
    const login = source.runner?.account ?? 'the login';
    const known = source.failure?.kind === 'usage_limit' && source.failure.resetAt !== undefined;
    const reason = known ? `wait for ${login} to reset at ${notBefore}` : `wait for ${login}: no reset time is known, so check again at ${notBefore}`;
    entry.selection = { kind: 'waiting', notBefore, reason };
  }
  return entry;
}

/** When the login a usage limit stopped has room again: the provider's reset time, else a check USAGE_RECHECK_MS after the failure. */
export function resetOf(rec: StepRecord): string {
  if (rec.failure?.kind === 'usage_limit' && rec.failure.resetAt !== undefined) return rec.failure.resetAt;
  return new Date(Date.parse(rec.finishedAt ?? rec.startedAt) + USAGE_RECHECK_MS).toISOString();
}

export function notBeforeOf(entry: PendingStep): number | undefined {
  if (isCapacityRetry(entry.retry)) return Date.parse(entry.retry.notBefore);
  if (entry.selection?.kind === 'waiting') return Date.parse(entry.selection.notBefore);
  return undefined;
}

function linked(run: Run, rec: StepRecord, index: number): StepRecord {
  const found: StepRecord | undefined = index < rec.index ? run.history[index] : undefined;
  if (!found) throw new Error(`step ${rec.index} links to step ${index}, which is not an earlier record of the run`);
  return found;
}

export function chainOf(run: Run, source: StepRecord): StepRecord[] {
  const chain = [source];
  for (let rec = source; ; ) {
    const continued = rec.continues && run.requests.find((r) => r.id === rec.continues!.request);
    const index = rec.retry ? rec.retry.of : rec.continues ? (continued ? continued.stepIndex : -1) : undefined;
    if (index === undefined) return chain;
    rec = linked(run, rec, index);
    chain.push(rec);
  }
}

export function firstAttemptOf(run: Run, rec: StepRecord): StepRecord {
  let first = rec;
  while (first.retry) first = linked(run, first, first.retry.of);
  return first;
}

function isUsageLimit(rec: StepRecord): boolean {
  return rec.failure?.kind === 'usage_limit';
}

export function originOf(chain: StepRecord[]): StepRecord | undefined {
  return chain.some(isUsageLimit) ? chain.at(-1) : undefined;
}

export function blocksFor(chain: StepRecord[], now: number, deferred: boolean): RunnerRequest['blocked'] {
  const until = new Map<string, number>();
  for (const rec of chain) {
    const login = isUsageLimit(rec) ? rec.runner?.account : undefined;
    if (login !== undefined) until.set(login, Math.max(until.get(login) ?? -Infinity, Date.parse(resetOf(rec))));
  }
  const source = isUsageLimit(chain[0]) ? chain[0].runner?.account : undefined;
  if (!deferred && source !== undefined && until.get(source)! <= now) until.set(source, now + USAGE_RECHECK_MS);
  const blocked = [...until].filter(([, end]) => end > now).map(([account, end]) => ({ account, until: new Date(end).toISOString() }));
  return blocked.length > 0 ? blocked : undefined;
}

function stopReason(failed: StepRecord): string {
  switch (failed.failure?.kind) {
    case 'capacity':
      return 'stopped because the model was at capacity';
    case 'usage_limit':
      return 'stopped because its login ran out of usage';
    default:
      return 'did not finish';
  }
}

export function stepForRetry(step: Step, failed: StepRecord): Step {
  return {
    ...step,
    dispatch: `${step.dispatch}\n\n` +
      `The previous attempt (step ${failed.index}) ${stopReason(failed)}.\n` +
      'Continue the unfinished work. First inspect the existing files, commits, artifacts and external state.\n' +
      'Do not repeat completed actions such as creating a PR or posting a comment.\n' +
      'Finish with the reporting lines required below.',
  };
}
