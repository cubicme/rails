import { useSyncExternalStore } from 'react';
import type { AccountAvailability } from '../../../shared/broker';
import { useBroker } from '../BrokerContext';
import { availabilityStore } from './availabilityStore';

export interface AvailabilityState {
  /** Undefined until the first read answers. A later failure keeps the last answer. */
  availability: AccountAvailability[] | undefined;
  error?: string;
  /** A read is in flight. */
  reading: boolean;
  /** Reads again now, asking the broker to read the providers instead of its cache. */
  refresh(): void;
}

/**
 * What is left on each account. Every component shares the one store of the broker port, which
 * reads every USAGE_INTERVAL_MS (120 s) while someone looks and not at all when nobody does. So
 * mounting this hook again, when moving between pages, does not ask the broker.
 */
export function useAvailability(): AvailabilityState {
  const store = availabilityStore(useBroker());
  // The store's methods never change, so React subscribes once per mount.
  const { availability, error, reading } = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { availability, error, reading, refresh: store.refresh };
}
