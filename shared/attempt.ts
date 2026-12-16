// What Rails can learn about one attempt at a step. Facts only: no policy, no clock.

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
 * its evidence is missing or contradictory. `reason` is for the owner: what is in the way, and what to
 * do about it.
 */
export type Observation =
  /** Nothing has claimed it. A launch that was sent can still arrive. */
  | { kind: 'unclaimed' }
  /** Something of the attempt is running. `orphaned`: its supervisor is gone, so no further result will be recorded. */
  | { kind: 'alive'; claimedAt: string; orphaned: boolean; pane?: string; ended?: EndingSoFar; reason?: string }
  | ({ kind: 'completed'; claimedAt: string } & Ending)
  /**
   * The main command ended without a result. `released` does not prove that every process it started
   * ended: a detached one that hides its environment is invisible to Rails.
   */
  | { kind: 'dead'; claimedAt: string; evidence: 'reboot' | 'released' }
  /** Its command did not run and never will. */
  | { kind: 'never-started'; why: string }
  | { kind: 'unknown'; reason: string; ended?: EndingSoFar };
