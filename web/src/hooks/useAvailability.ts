import { useCallback, useRef } from 'react';
import type { AccountAvailability } from '../../../shared/broker';
import { useBroker } from '../BrokerContext';
import { usePoll } from './usePoll';

const EVERY_MINUTE = 60_000;

export interface AvailabilityState {
  /** Undefined until the first read answers. A later failure keeps the last answer. */
  availability: AccountAvailability[] | undefined;
  error?: string;
  /** Reads again now, asking the broker to read the providers instead of its cache. */
  refresh(): void;
}

/** What is left on each account, read every minute. */
export function useAvailability(): AvailabilityState {
  const broker = useBroker();
  const fresh = useRef(false);
  const poll = usePoll(
    () => {
      const refresh = fresh.current;
      fresh.current = false;
      return broker.availability(refresh);
    },
    EVERY_MINUTE,
    [broker],
  );
  const again = poll.refresh;
  const refresh = useCallback(() => {
    fresh.current = true;
    again();
  }, [again]);
  return { availability: poll.data, error: poll.error, refresh };
}
