// The web's one copy of what is left on each account. Contract of round 8 (PLAN.md, "Round 8: the
// usage sidebar"). The sidebar on every page reads this store; the store asks the broker, never a
// page. Pure: the clock and the timers are injected so the business tests run without waiting.
//
// Rules
//   - One store per broker port (see `availabilityStore`), so every component shares one answer.
//   - The first subscriber starts the reads; the store reads again `intervalMs` after each answer
//     while someone is subscribed, and stops when the last subscriber leaves: nothing reads when
//     nobody looks. `intervalMs` is 120 s; the broker keeps its own 5 minute cache (usageTtlMs) and
//     never reads the providers on a schedule, only when asked and stale, so they are read at most
//     every 5 minutes while the app is open.
//   - A subscriber that arrives while the last answer is younger than `intervalMs` gets that answer
//     and starts no read: moving between pages never asks the broker.
//   - `refresh()` asks the broker to read the providers again (`availability(true)`) and restarts the
//     interval. Reads never overlap: a refresh during a read waits for it and then reads fresh.
//   - Nothing reads when nobody looks, and that wins over a refresh: `refresh()` with no listener
//     reads nothing, and a refresh waiting on a read is dropped when the last listener leaves. A read
//     already out still keeps its answer, but nothing more is read or planned after it.
//   - A failed read keeps the last answer and records the error; the next good read clears it.
//   - `snapshot()` returns the same object until something changed (useSyncExternalStore needs that).

import type { AccountAvailability } from '../../../shared/broker';
import { errorMessage } from '../api';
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
  /**
   * Reads now, asking the broker to read the providers instead of its cache; the interval restarts
   * after. Does nothing when nobody listens.
   */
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

/**
 * How often the web asks for the usage while someone looks. The user's rule: "at least 120 s
 * cache; nothing reads when nobody looks". The broker answers from its own 5 minute cache.
 */
export const USAGE_INTERVAL_MS = 120_000;

/** A store that reads `broker.availability`. */
export function createAvailabilityStore(broker: BrokerPort, options: StoreOptions): AvailabilityStore {
  const { intervalMs } = options;
  // The window timers are looked up when used, not here, so a store can be made where there is no window.
  const schedule = options.setTimeout ?? ((fn: () => void, ms: number) => window.setTimeout(fn, ms));
  const cancel = options.clearTimeout ?? ((handle: unknown) => window.clearTimeout(handle as number));
  const now = options.now ?? Date.now;

  // One entry per subscription, not per function: two components may hand in the same callback,
  // and each must leave on its own.
  const listeners = new Set<{ listener: () => void }>();
  let current: AvailabilitySnapshot = { availability: undefined, error: undefined, reading: false, answeredAt: undefined };
  let timer: unknown;
  /** When the last read ended, with an answer or a failure: the next one is due an interval later. */
  let endedAt = 0;
  /** refresh() was called during a read; it runs when that read ends. */
  let refreshWaits = false;

  function notify() {
    // A copy, so a listener that leaves while we call them does not upset the loop;
    // one that another listener removed on the way is not called.
    for (const entry of [...listeners]) if (listeners.has(entry)) entry.listener();
  }

  /** A new snapshot object for each change, then every listener hears of it. */
  function change(patch: Partial<AvailabilitySnapshot>) {
    current = { ...current, ...patch };
    notify();
  }

  function stopTimer() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }

  function startTimer(ms: number) {
    stopTimer();
    timer = schedule(() => {
      timer = undefined;
      read(false);
    }, ms);
  }

  /** Asks the broker; `refresh` makes it read the providers instead of its cache. */
  function read(refresh: boolean) {
    // The user's rule wins over a refresh someone asked for: nothing reads when nobody looks.
    if (listeners.size === 0) return;
    if (current.reading) {
      // Reads never overlap. A refresh must not get the answer of a read that began before it, so it waits.
      if (refresh) refreshWaits = true;
      return;
    }
    stopTimer();
    let asked: Promise<AccountAvailability[]>;
    try {
      asked = broker.availability(refresh);
    } catch (err) {
      asked = Promise.reject(err);
    }
    asked.then(
      (availability) => finish({ availability, error: undefined, answeredAt: now() }),
      (err: unknown) => finish({ error: errorMessage(err) }),
    );
    change({ reading: true });
  }

  /**
   * The end of a read. A failure keeps the last answer: `patch` then holds only the error. The answer
   * is kept even when everyone left during the read, but then nothing more is read or planned.
   */
  function finish(patch: Partial<AvailabilitySnapshot>) {
    endedAt = now();
    current = { ...current, ...patch, reading: false };
    if (refreshWaits && listeners.size > 0) {
      refreshWaits = false;
      // The waiting refresh starts now; its change tells the listeners about this answer as well.
      read(true);
      return;
    }
    // Plan the next read before telling the listeners: one of them may leave and must find the timer to stop.
    if (listeners.size > 0) startTimer(intervalMs);
    notify();
  }

  /** The last answer is younger than the interval, so a new listener can have it without a read. */
  function fresh(): boolean {
    return current.answeredAt !== undefined && now() - current.answeredAt < intervalMs;
  }

  return {
    snapshot: () => current,
    subscribe(listener) {
      const entry = { listener };
      listeners.add(entry);
      if (listeners.size === 1 && !current.reading) {
        // The first listener after a quiet time: keep the rhythm of one read an interval after the last.
        if (fresh()) startTimer(Math.max(0, endedAt + intervalMs - now()));
        else read(false);
      }
      return () => {
        // A second call finds the entry gone and changes nothing.
        if (!listeners.delete(entry)) return;
        if (listeners.size > 0) return;
        // The last listener left: stop the clock and forget a refresh that waits on a read.
        stopTimer();
        refreshWaits = false;
      };
    },
    // Reads only while someone listens (see `read`); with nobody listening it does nothing.
    refresh: () => read(true),
  };
}

/** One store per port. A WeakMap, so a test's port and its store go away together. */
const stores = new WeakMap<BrokerPort, AvailabilityStore>();

/** The store of a port: one per port, made on first use (main.tsx makes one port, tests make theirs). */
export function availabilityStore(broker: BrokerPort): AvailabilityStore {
  let store = stores.get(broker);
  if (!store) {
    store = createAvailabilityStore(broker, { intervalMs: USAGE_INTERVAL_MS });
    stores.set(broker, store);
  }
  return store;
}
