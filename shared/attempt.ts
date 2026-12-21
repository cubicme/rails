// One attempt at a step: what Rails can learn about it (Observation), and what it keeps about it in the
// run (Attempt, with its rules in server/domain/attempt.ts). No policy and no clock here.

/**
 * The command's real ending. `stopped`: before that, Rails sent a signal to end it or other work of the
 * step, and the system accepted it. That is no proof of what ended it.
 */
export interface Ending { at: string; code: number; signal?: string; stopped: boolean }
/**
 * An ending seen while the attempt is not over. `stopped` is `unresolved` while a stop signal of Rails
 * may have been sent before the command ended: its outcome is not known, or both are recorded for the same moment.
 */
export type EndingSoFar = Omit<Ending, 'stopped'> & { stopped: boolean | 'unresolved' };

/**
 * One look at an attempt. `claimedAt` is when its supervisor won the right to run the work, just
 * before the work started. It comes with every fact about claimed work, so a completion seen first
 * still says when the work began.
 *
 * `completed`, `dead` and `never-started` are permanent: nothing of the attempt that Rails can see
 * still runs, and how it ended is settled. While something does, or that cannot be told, an ending that is already known comes as
 * `ended`, and the attempt is not over. `unknown` says nothing about the attempt: a check failed, or
 * its evidence is missing or contradictory. Its `claimedAt` is there when the claim itself could be read.
 * `reason` is for the owner: what is in the way, and what to do about it.
 */
export type Observation =
  /** Nothing has claimed it. A launch that was sent can still arrive. */
  | { kind: 'unclaimed' }
  /**
   * Something of the attempt is running. `orphaned`: its supervisor is gone, so no further result will be recorded.
   * `pane`: the terminal pane that its supervisor was started in, and the supervisor's PID.
   */
  | { kind: 'alive'; claimedAt: string; orphaned: boolean; pane?: { id: string; pid: number }; ended?: EndingSoFar; reason?: string }
  | ({ kind: 'completed'; claimedAt: string } & Ending)
  /**
   * The main command ended without a result. `released` does not prove that every process it started
   * ended: a detached one that hides its environment is invisible to Rails.
   */
  | { kind: 'dead'; claimedAt: string; evidence: 'reboot' | 'released' | 'no-process' }
  /** Its command did not run and never will. */
  | { kind: 'never-started'; why: string }
  /** noSurvivorsSeen: a complete check found no surviving work, but cannot prove the end. */
  | ({ kind: 'unknown'; reason: string } & ({ claimedAt: string; ended?: EndingSoFar; noSurvivorsSeen?: true } | { claimedAt?: undefined; ended?: undefined; noSurvivorsSeen?: never }));

/** What became of one try to have the attempt's supervisor started in a terminal. */
export type LaunchAnswer =
  | { kind: 'sent' }
  /** Certain: this try starts nothing, and another one would fail the same way. */
  | { kind: 'refused'; why: string }
  /** It may have arrived, or may still arrive. */
  | { kind: 'unknown'; why: string };

/**
 * How an attempt ended, for good. Only a command that ran and whose result was read has an exit code.
 * - `stopped: 'unresolved'` is possible only when the owner confirmed the end: what is never known is said, not guessed.
 * - `lost`: the main command ended without a result. `released` and `no-process` do not prove that
 *   everything it started ended. `operator`: the owner says so.
 */
export type End =
  | ({ kind: 'exited' } & Omit<Ending, 'at'>)
  | ({ kind: 'exited'; confirmedBy: 'operator' } & Omit<EndingSoFar, 'at'>)
  | { kind: 'lost'; evidence: 'reboot' | 'released' | 'no-process' | 'operator' }
  | { kind: 'never-started'; why: string };

export type StopReason = 'cancelled' | 'run-failed';

export type Lifecycle =
  /**
   * Nothing has claimed it as far as Rails knows. `sends`: the launches that were answered. `problem`: what
   * was wrong with the last one. `givenUp`: why no launch is sent any more. It ends once that is made sure.
   */
  | { kind: 'launching'; sends: number; nextSendAt: string; problem?: string; givenUp?: string }
  /**
   * Its supervisor won the claim. `orphaned`: the supervisor is gone. `ended`: the command's result, kept
   * from the first look that saw it, while the attempt is not over. `stopAskedAt`: when its supervisor was first asked to stop it.
   */
  | { kind: 'running'; claimedAt: string; orphaned: boolean; ended?: EndingSoFar; stopAskedAt?: string }
  /** `at`: when the command ended if that is known, else when Rails learned it. `claimedAt` is missing when nobody claimed it, or nobody can tell. */
  | { kind: 'ended'; at: string; claimedAt?: string; end: End };

/** Something is in the way. Rails looks again at `nextCheckAt`, later each time. `since`: the first of these looks. */
export interface Wait { reason: string; since: string; checks: number; nextCheckAt: string }

/**
 * `blocked`: Rails knows that the attempt goes on, and why it cannot end yet. `confirmable`: the last look found no surviving work of
 * claimed work, but cannot prove the end, so the owner may confirm it after checking (server/domain/attempt.ts attestEnded).
 */
export type Knowledge = { kind: 'known'; blocked?: Wait } | ({ kind: 'unknown'; confirmable?: true } & Wait);

/**
 * One attempt at a step. Intent is what Rails wants, the lifecycle what has happened, and knowledge how sure that
 * is. An attempt that cannot be observed keeps its lifecycle. Every change makes a new revision, so a
 * result names the state it was asked for.
 */
export interface Attempt {
  id: string;
  revision: number;
  /** `legacy`: started before attempts had a supervisor. */
  host: 'supervised' | 'legacy';
  intent: { kind: 'run' } | { kind: 'stop'; why: StopReason; at: string };
  lifecycle: Lifecycle;
  knowledge: Knowledge;
}

/** A decided end of a run whose attempts are still being stopped. The first decision stands. */
export interface RunEnding { kind: 'failure' | 'cancel'; reason?: string; at: string }
