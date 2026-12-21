import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { errorMessage } from '../api';

export interface Poll<T> {
  data: T | undefined;
  error: string | undefined;
  /** Fetch now and restart the interval. */
  refresh: () => void;
  /**
   * Replace the data locally, e.g. with the response of a mutation. A load already in flight is then dropped, unless the poll has
   * `reconcile`: that load may carry newer facts than the response, and `reconcile` decides which one is shown. Its error is dropped either way.
   */
  setData: Dispatch<SetStateAction<T | undefined>>;
}

/** How a value that arrives (a load, or a response given to setData) is combined with the one shown. Without it, it replaces it. */
export type Reconcile<T> = (shown: T | undefined, arrived: T) => T;

/**
 * Calls `load` immediately and then `intervalMs` after each completion (requests never overlap).
 * Restarts when `deps` change. Disabled polls keep their last data. With `reconcile`, every value that
 * arrives, from a load or from setData, passes through it, also a load that was on its way when setData ran,
 * so responses that arrive out of order cannot take back what a later one showed.
 */
export function usePoll<T>(
  load: () => Promise<T>,
  intervalMs: number,
  deps: readonly unknown[],
  enabled = true,
  reconcile?: Reconcile<T>,
): Poll<T> {
  const [data, setState] = useState<T>();
  const [error, setError] = useState<string>();
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const generation = useRef(0);
  const arrive = useCallback((shown: T | undefined, arrived: T | undefined) => {
    const combine = reconcileRef.current;
    return combine && arrived !== undefined ? combine(shown, arrived) : arrived;
  }, []);
  const setData = useCallback<Dispatch<SetStateAction<T | undefined>>>((value) => {
    generation.current += 1;
    setState((shown) => arrive(shown, typeof value === 'function' ? (value as (prev: T | undefined) => T | undefined)(shown) : value));
  }, [arrive]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      const seen = generation.current;
      try {
        const value = await loadRef.current();
        if (cancelled) return;
        // A response given to setData meanwhile may be older or newer than this load: with `reconcile`, it decides.
        if (generation.current === seen || reconcileRef.current) {
          setState((shown) => arrive(shown, value));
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
