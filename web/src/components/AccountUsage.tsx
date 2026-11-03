// The account usage of the app sidebar, and under it what the last days cost at list price. Only the
// layout renders it, once for every page, so moving between pages keeps the same panels and does not
// ask the broker again.
import { useEffect, useState } from 'react';
import type { AccountAvailability, CostReport } from '../../../shared/broker';
import { useBroker } from '../BrokerContext';
import { DAY } from '../format';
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
  // The usage read the costs follow: its answer, or its failure while there is no answer. None
  // before the first read ends. The last costs show while the next load, and stay when an ask fails.
  const read = usage.availability ?? usage.error;
  const costs = useLoad(() => (read ? askCosts(broker, read) : Promise.resolve(undefined)), [broker, read]);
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
 * most every 120 s while someone looks, and each answer is a new array, so the costs follow its
 * clock: a render, the sidebar coming back after the editor, or StrictMode's second effect finds
 * the ask of the same read and asks nothing. One entry is enough: the reads only move forward.
 */
const lastAsk = new WeakMap<BrokerPort, { after: AccountAvailability[] | string; ask: Promise<CostReport> }>();

function askCosts(broker: BrokerPort, after: AccountAvailability[] | string): Promise<CostReport> {
  const last = lastAsk.get(broker);
  if (last?.after === after) return last.ask;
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
