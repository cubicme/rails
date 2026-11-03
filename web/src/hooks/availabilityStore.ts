// The web's one copy of what is left on each account. Contract of round 8 (PLAN.md, "Round 8: the
// usage sidebar"). The sidebar on every page reads this store; the store asks the broker, never a
// page. Pure: the clock and the timers are injected so the business tests run without waiting.
//
// Rules
//   - One store per broker port (see `availabilityStore`), so every component shares one answer.
//   - The first subscriber starts the reads; the store reads again `intervalMs` after each answer
//     while someone is subscribed, and stops when the last subscriber leaves: nothing reads when
//     nobody looks. `intervalMs` is 120 s and matches the broker's usageTtlMs: the providers are read
//     at most every 120 s while the app is open, and the broker never reads them on a schedule, only
//     when asked and stale.
//   - A subscriber that arrives while the last answer is younger than `intervalMs` gets that answer
//     and starts no read: moving between pages never asks the broker.
//   - `refresh()` asks the broker to read the providers again (`availability(true)`) and restarts the
//     interval. Reads never overlap: a refresh during a read waits for it and then reads fresh.
//   - A failed read keeps the last answer and records the error; the next good read clears it.
//   - `snapshot()` returns the same object until something changed (useSyncExternalStore needs that).

import type { AccountAvailability } from '../../../shared/broker';
import type { BrokerPort } from '../ports/broker';

export interface AvailabilitySnapshot {
  /** Undefined until the first read answers. A later failure keeps the last answer. */
  availability: AccountAvailability[] | undefined;
  /** Why the last read failed, when it did. */
  error: string | undefined;
  /** A read is in flight. */
  reading: boolean;
  /** When the last answer arrived (ms since epoch); undefined before the first. */
  answeredAt: number | undefined;
}

export interface AvailabilityStore {
  snapshot(): AvailabilitySnapshot;
  /** Starts the reads with the first listener and stops them after the last leaves. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Reads now, asking the broker to read the providers instead of its cache; the interval restarts after. */
  refresh(): void;
}

export interface StoreOptions {
  /** Time between the end of one read and the next, while someone listens. */
  intervalMs: number;
  /** Injected for tests; default Date.now and window timers. */
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** A store that reads `broker.availability`. Implemented in wave 8.1. */
export function createAvailabilityStore(_broker: BrokerPort, _options: StoreOptions): AvailabilityStore {
  throw new Error('not implemented: wave 8.1');
}

/** The store of a port: one per port, made on first use (main.tsx makes one port, tests make theirs). */
export function availabilityStore(_broker: BrokerPort): AvailabilityStore {
  throw new Error('not implemented: wave 8.1');
}
