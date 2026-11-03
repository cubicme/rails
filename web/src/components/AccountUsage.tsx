// The account usage of the app sidebar. Only the layout renders it, once for every page, so moving
// between pages keeps the same panel and does not ask the broker again.
import { useEffect, useState } from 'react';
import { useAvailability } from '../hooks/useAvailability';
import { useCatalog } from '../hooks/useCatalog';
import { AvailabilityPanel } from './AvailabilityPanel';

/** Often enough for a "~ 1m" reset label to stay right; the labels never show seconds. */
const TICK_MS = 30_000;

export function AccountUsage() {
  const usage = useAvailability();
  // The catalog only names and orders the accounts, so the panel shows without it.
  const { catalog } = useCatalog();
  const now = useNow(TICK_MS);
  return (
    <AvailabilityPanel
      availability={usage.availability}
      catalog={catalog}
      error={usage.error}
      onRefresh={usage.refresh}
      now={now}
    />
  );
}

/**
 * The time, again every `everyMs`. The reset labels count down with it between two reads of the
 * broker, which are minutes apart; without it they would move only when something else re-renders.
 */
function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}
