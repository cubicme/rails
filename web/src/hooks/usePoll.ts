import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { errorMessage } from '../api';

export interface Poll<T> {
  data: T | undefined;
  error: string | undefined;
  /** Fetch now and restart the interval. */
  refresh: () => void;
  /** Replace the data locally, e.g. with the response of a mutation. */
  setData: Dispatch<SetStateAction<T | undefined>>;
}

/**
 * Calls `load` immediately and then `intervalMs` after each completion (requests never overlap).
 * Restarts when `deps` change. Disabled polls keep their last data.
 */
export function usePoll<T>(
  load: () => Promise<T>,
  intervalMs: number,
  deps: readonly unknown[],
  enabled = true,
): Poll<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const value = await loadRef.current();
        if (cancelled) return;
        setData(value);
        setError(undefined);
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      }
      if (!cancelled) timer = window.setTimeout(tick, intervalMs);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, enabled, nonce, ...deps]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, refresh, setData };
}
