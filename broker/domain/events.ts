// What selection decides for one request. Plain data: the application service turns a runner
// decision into a Runner with env and command templates, which the domain never sees.

import type { Account, Driver, Effort, Harness, Model } from '../../shared/broker';

/** A harness and an account can run the request now. */
export interface RunnerDecided {
  kind: 'runner';
  harness: Harness;
  account: Account;
  model: Model;
  driver: Driver;
  effort?: Effort;
  /** Which rule picked it: preferred, a fallback to a personal account, a pin, or a fallback model. */
  reason: string;
}

/** Nothing can run the request now. */
export interface NoRunnerAvailable {
  kind: 'none';
  /** Each harness or account that was skipped, and why. */
  reason: string;
  /** When to try again: the earliest known opening of an account that is out for now, or a check. */
  retryAt?: string;
}

export type RunnerDecision = RunnerDecided | NoRunnerAvailable;
