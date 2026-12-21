// What the owner sees of each attempt beyond its step's status: its phase, why it waits and what the owner may do about it. Pure, and
// read only from the attempt as the domain keeps it, so that the page shows the same decisions that the engine acts on.

import type { StepPhase, StepStanding, StepWait } from '../../shared/api';
import type { Attempt } from '../../shared/attempt';
import type { Run, StepRecord } from '../../shared/types';
import { mayAttest, sendsLeft, waitOf } from './attempt';

/** The phase of a step that runs. Stopping goes before launching. Undefined when it does not run. */
export function phaseOf(rec: StepRecord): Extract<StepPhase, 'launching' | 'running' | 'stopping'> | undefined {
  if (rec.status !== 'running') return undefined;
  const attempt = rec.attempt;
  if (!attempt || attempt.lifecycle.kind === 'ended') return 'running';
  if (attempt.intent.kind === 'stop') return 'stopping';
  return attempt.lifecycle.kind === 'launching' ? 'launching' : 'running';
}

function waitOfAttempt({ intent, lifecycle, knowledge }: Attempt): StepWait | undefined {
  const wait = waitOf(knowledge);
  if (wait) return { kind: knowledge.kind === 'unknown' ? 'unknown' : 'blocked', reason: wait.reason, since: wait.since, nextCheckAt: wait.nextCheckAt };
  if (lifecycle.kind !== 'launching') return undefined;
  // Once the run wants it to end, Rails sends no more and withdraws it at once (dueEffects): the send count and send time no longer apply.
  const schedule = intent.kind === 'stop' ? undefined : lifecycle;
  if (lifecycle.givenUp !== undefined) return { kind: 'launch', reason: `Rails sends it no more and withdraws it: ${lifecycle.givenUp}`, ...(schedule && { sendsLeft: 0 }) };
  if (lifecycle.problem !== undefined) return { kind: 'launch', reason: lifecycle.problem, ...(schedule && { nextCheckAt: schedule.nextSendAt, sendsLeft: sendsLeft(schedule) }) };
  return undefined;
}

export function standingOf(rec: StepRecord, runGoesOn: boolean): StepStanding | undefined {
  const { attempt } = rec;
  if (!attempt) return undefined;
  const base = { index: rec.index, attemptId: attempt.id, ...(attempt.host === 'legacy' ? { legacy: true as const } : {}) };
  const { lifecycle } = attempt;
  if (lifecycle.kind === 'ended') {
    const { end } = lifecycle;
    if (end.kind === 'lost') return { ...base, phase: 'lost', evidence: end.evidence, actions: [] };
    if (end.kind === 'never-started') return { ...base, phase: 'never-started', actions: [] };
    return undefined;
  }
  const phase = phaseOf(rec);
  if (!phase) return undefined;
  const wait = waitOfAttempt(attempt);
  return {
    ...base, phase, ...(lifecycle.kind === 'running' && lifecycle.orphaned ? { orphaned: true as const } : {}),
    ...(lifecycle.kind === 'launching' ? { unclaimed: true as const } : {}), ...(wait ? { wait } : {}),
    // The engine takes a confirmation only while the run still goes on (engine.ts confirmEnded).
    actions: runGoesOn && mayAttest(attempt) ? ['confirm-ended'] : [],
  };
}

/** Every step whose attempt the owner must know of, in history order. */
export function standingsOf(run: Run, runGoesOn: boolean): StepStanding[] {
  return run.history.flatMap((rec) => standingOf(rec, runGoesOn) ?? []);
}
