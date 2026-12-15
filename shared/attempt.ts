// What Rails can learn about one attempt at a step. Facts only: no policy, no clock.

/**
 * One look at an attempt. `claimedAt` is when its supervisor won the right to run the work, just
 * before the work started. It comes with every fact about claimed work, so a completion seen first
 * still says when the work began.
 *
 * `completed`, `dead` and `never-started` are permanent. `unknown` says nothing about the attempt:
 * a check failed, or its evidence is missing or contradictory.
 */
export type Observation =
  /** Nothing has claimed it. A launch that was sent can still arrive. */
  | { kind: 'unclaimed' }
  /** Something of the attempt is running. `orphaned`: its supervisor is gone, so no result will be recorded. */
  | { kind: 'alive'; claimedAt: string; orphaned: boolean; pane?: string }
  /** The command's real ending. `stopped`: it was signalled on Rails' request before it ended. */
  | { kind: 'completed'; claimedAt: string; at: string; code: number; signal?: string; stopped: boolean }
  /**
   * The main command ended without a result. `released` does not prove that every process it started
   * ended: a detached one that hides its environment is invisible to Rails.
   */
  | { kind: 'dead'; claimedAt: string; evidence: 'reboot' | 'released' }
  /** Its command did not run and never will. */
  | { kind: 'never-started'; why: string }
  | { kind: 'unknown'; reason: string };
