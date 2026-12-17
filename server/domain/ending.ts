// How a run ends before its steps are done: a failure, or a cancel of the owner, a caller or a quota Stop. There is one way for
// all of them. The end is decided and saved first, and with it that every attempt must stop. Only then is anything stopped.
// The run stays as it is, with `ending`, until each attempt is over by a fact (domain/attempt.ts). So a run never says that it
// has ended while a step of it may still work. Pure: the caller saves the run.

import type { RunEnding } from '../../shared/attempt';
import { activeCaller, openCalls } from '../../shared/calls';
import { endingOf } from '../../shared/recovery';
import type { ResumePoint, Run, StepRecord } from '../../shared/types';
import { releaseCalls } from '../calls';
import { cancelOpenRequests } from '../requests';
import { requestStop } from './attempt';

export { endingOf };

export const TERMINAL: ReadonlySet<Run['status']> = new Set(['done', 'failed', 'cancelled']);

/** Nothing new may start, be asked or be answered in this run. */
export const isOver = (run: Run): boolean => TERMINAL.has(run.status) || endingOf(run) !== undefined;

/** Whether the engine still takes the run further: its steps are looked at, and their ends can be confirmed. */
export function goesOn(run: Run): boolean {
  if (endingOf(run)) return true;
  if (run.status === 'running' || run.status === 'paused') return true;
  return run.status === 'waiting' && (activeCaller(run) !== undefined || openCalls(run).length > 0);
}

/** The records still running, in history order. */
export const running = (run: Run): StepRecord[] => run.history.filter((rec) => rec.status === 'running');

/** `point`: what Resume may restore, if that is safe. `failedStep`: the record whose end failed the run. */
export type EndingDecision = { kind: 'failure'; reason: string; point?: ResumePoint; failedStep?: number } | { kind: 'cancel'; reason?: string };

/** The first decision stands: false when this one came too late. */
export function decideEnding(run: Run, decision: EndingDecision, now: number): boolean {
  if (isOver(run)) return false;
  const at = new Date(now).toISOString();
  if (decision.kind === 'failure') {
    run.ending = { kind: 'failure', reason: decision.reason, at };
    run.resumePoint = decision.point ?? null;
    run.error = decision.reason;
    run.failedStep = decision.failedStep ?? null;
  } else run.ending = { kind: 'cancel', ...(decision.reason === undefined ? {} : { reason: decision.reason }), at };
  stopEverything(run, run.ending, now);
  return true;
}

/** Brings an end that was decided before runs had `ending` to the same state as one decided now. */
export function adoptEnding(run: Run, now: number): boolean {
  const ending = endingOf(run);
  if (!ending || run.ending) return false;
  run.ending = ending;
  stopEverything(run, ending, now);
  return true;
}

function stopEverything(run: Run, { kind }: RunEnding, now: number): void {
  for (const rec of running(run)) if (rec.attempt) rec.attempt = requestStop(rec.attempt, kind === 'cancel' ? 'cancelled' : 'run-failed', now).attempt;
  letGo(run, now);
}

/** What others wait for from this run: they learn at once that it does not come. */
function letGo(run: Run, now: number): void {
  cancelOpenRequests(run);
  releaseCalls(run, new Date(now).toISOString());
}

/**
 * Closes what the steps that finished late asked or called, in the decision that took them in, so that no save shows or announces
 * it while the run ends. Only they can have opened a question: the decision of the end closed every other. A failure that may be
 * resumed asks each of them again then, and once: the questions of an earlier late result are closed already and on the point.
 */
export function closeLate(run: Run, now: number): void {
  const asked = run.requests.filter((request) => request.status === 'open').map((request) => request.id);
  letGo(run, now);
  const point = run.resumePoint;
  if (point) point.reopen.push(...asked.filter((id) => !point.reopen.includes(id)));
}

/** What finished late could not be taken into the run, so its recovery point does not say any more what is left to do. */
export function spoilResume(run: Run, why: string): void {
  const ending = run.ending!;
  run.resumePoint = null;
  run.ending = { ...ending, reason: `${ending.reason} (${why})` };
}

/** What the record of a stopped step says. */
export const stoppedText = ({ kind, reason }: RunEnding): string => (kind === 'failure' ? `run failed: ${reason}` : 'cancelled');

/** Ends the run as it was decided. False while a record still runs. */
export function completeEnding(run: Run, now: number): boolean {
  const ending = endingOf(run);
  if (!ending || running(run).length > 0) return false;
  letGo(run, now);
  run.status = ending.kind === 'failure' ? 'failed' : 'cancelled';
  if (ending.reason !== undefined) run.error = ending.reason;
  run.pending = [];
  run.joins = {};
  run.pauseRequested = false;
  delete run.ending;
  return true;
}
