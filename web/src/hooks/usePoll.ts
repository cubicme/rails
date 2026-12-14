import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { errorMessage } from '../api';

export interface Poll<T> {
  data: T | undefined;
  error: string | undefined;
  /** Fetch now and restart the interval. */
  refresh: () => void;
  /** Replace the data locally, e.g. with the response of a mutation. A load already in flight is then dropped. */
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
  const [data, setState] = useState<T>();
  const [error, setError] = useState<string>();
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const generation = useRef(0);
  const setData = useCallback<Dispatch<SetStateAction<T | undefined>>>((value) => {
    generation.current += 1;
    setState(value);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      const seen = generation.current;
      try {
        const value = await loadRef.current();
        if (cancelled) return;
        if (generation.current === seen) {
          setState(value);
          setError(undefined);
        }
      } catch (err) {
        if (!cancelled && generation.current === seen) setError(errorMessage(err));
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
