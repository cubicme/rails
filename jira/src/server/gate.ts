// The throttle gate. After a throttled answer from Jira, by either route (the twg child or the REST client),
// no new read is made until the delay has passed. One gate per reader, so both routes wait together.

import { Failure, type Operation } from '../domain';

const DEFAULT_THROTTLE_SECONDS = 30;
export const MAX_RETRY_AFTER_SECONDS = 3600;

export interface Gate {
  /** Throws `throttled` with the remaining seconds while a delay is running. */
  check(operation: Operation): void;
  /** Starts the delay when `err` is a throttled failure. Any other error is ignored. */
  note(err: unknown): void;
}

export function createGate(now: () => number): Gate {
  let blockedUntil = 0;
  return {
    check(operation) {
      const wait = blockedUntil - now();
      if (wait > 0) throw new Failure(operation, 'throttled', Math.ceil(wait / 1000));
    },
    note(err) {
      if (err instanceof Failure && err.code === 'throttled') {
        blockedUntil = Math.max(blockedUntil, now() + (err.retryAfterSeconds ?? DEFAULT_THROTTLE_SECONDS) * 1000);
      }
    },
  };
}
