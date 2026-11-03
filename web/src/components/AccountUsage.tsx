// The account usage of the app sidebar, and under it what the last days cost at list price. Only the
// layout renders it, once for every page, so moving between pages keeps the same panels and does not
// ask the broker again.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { CostReport } from '../../../shared/broker';
import { useBroker } from '../BrokerContext';
import { DAY } from '../format';
import { availabilityStore, type AvailabilitySnapshot } from '../hooks/availabilityStore';
import { useAvailability } from '../hooks/useAvailability';
import { useCatalog } from '../hooks/useCatalog';
import { useLoad } from '../hooks/useLoad';
import type { BrokerPort } from '../ports/broker';
import { AvailabilityPanel } from './AvailabilityPanel';
import { CostPanel } from './CostPanel';

/** Often enough for a "~ 1m" reset label to stay right; the labels never show seconds. */
const TICK_MS = 30_000;

/** The costs cover the days up to now. */
const COST_DAYS = 7;

export function AccountUsage() {
  const usage = useAvailability();
  // The catalog only names and orders the accounts, so the panel shows without it.
  const { catalog } = useCatalog();
  const now = useNow(TICK_MS);
  const broker = useBroker();
  // The costs follow the usage store's reads. Its snapshot is a new object each time a read starts
  // and each time one ends, with an answer or a failure.
  const store = availabilityStore(broker);
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const ended = !snapshot.reading && (snapshot.answeredAt !== undefined || snapshot.error !== undefined);
  // While a read is out the last ask answers again, so the last costs stay; a failed ask keeps them too.
  const costs = useLoad(() => askCosts(broker, ended ? snapshot : undefined), [broker, snapshot]);
  return (
    <>
      <AvailabilityPanel
        availability={usage.availability}
        catalog={catalog}
        error={usage.error}
        onRefresh={usage.refresh}
        now={now}
      />
      <CostPanel days={COST_DAYS} report={costs.data} error={costs.error} />
    </>
  );
}

/**
 * The last ask of the costs of each port, with the usage read it followed. The usage store reads at
 * most every 120 s while someone looks, so the costs follow its clock: one ask per finished read.
 * A render, the sidebar coming back after the editor, or StrictMode's second effect finds the ask of
 * the same read and asks nothing. One entry is enough: the reads only move forward.
 */
const lastAsk = new WeakMap<BrokerPort, { after: AvailabilitySnapshot; ask: Promise<CostReport> }>();

/** Asks for the costs after the finished read `after`; with no read (none yet, or one out), the last ask. */
function askCosts(broker: BrokerPort, after: AvailabilitySnapshot | undefined): Promise<CostReport | undefined> {
  const last = lastAsk.get(broker);
  if (!after || last?.after === after) return last?.ask ?? Promise.resolve(undefined);
  const until = Date.now();
  const ask = broker.costs({ since: new Date(until - COST_DAYS * DAY).toISOString(), until: new Date(until).toISOString() });
  lastAsk.set(broker, { after, ask });
  return ask;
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
