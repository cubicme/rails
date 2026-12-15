// What Rails can learn about one attempt at a step. Facts only: no policy, no clock.

/** The command's real ending. `stopped`: a signal of a stop by Rails reached it or its children before it ended. */
export interface Ending { at: string; code: number; signal?: string; stopped: boolean }

/**
 * One look at an attempt. `claimedAt` is when its supervisor won the right to run the work, just
 * before the work started. It comes with every fact about claimed work, so a completion seen first
 * still says when the work began.
 *
 * `completed`, `dead` and `never-started` are permanent: nothing of the attempt that Rails can see
 * still runs. While something does, or that cannot be told, an ending that is already known comes as
 * `ended`, and the attempt is not over. `unknown` says nothing about the attempt: a check failed, or
 * its evidence is missing or contradictory. `reason` is for the owner: what is in the way, and what to
 * do about it.
 */
export type Observation =
  /** Nothing has claimed it. A launch that was sent can still arrive. */
  | { kind: 'unclaimed' }
  /** Something of the attempt is running. `orphaned`: its supervisor is gone, so no further result will be recorded. */
  | { kind: 'alive'; claimedAt: string; orphaned: boolean; pane?: string; ended?: Ending; reason?: string }
  | ({ kind: 'completed'; claimedAt: string } & Ending)
  /**
   * The main command ended without a result. `released` does not prove that every process it started
   * ended: a detached one that hides its environment is invisible to Rails.
   */
  | { kind: 'dead'; claimedAt: string; evidence: 'reboot' | 'released' }
  /** Its command did not run and never will. */
  | { kind: 'never-started'; why: string }
  | { kind: 'unknown'; reason: string; ended?: Ending };
