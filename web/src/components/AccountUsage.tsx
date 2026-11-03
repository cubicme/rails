// The account usage of the app sidebar, and under it what the last days cost at list price. Only the
// layout renders it, once for every page, so moving between pages keeps the same panels and does not
// ask the broker again.
import { useEffect, useState } from 'react';
import type { AccountAvailability, CostReport } from '../../../shared/broker';
import { errorMessage } from '../api';
import { useBroker } from '../BrokerContext';
import { useAvailability } from '../hooks/useAvailability';
import { useCatalog } from '../hooks/useCatalog';
import type { BrokerPort } from '../ports/broker';
import { AvailabilityPanel } from './AvailabilityPanel';
import { COST_DAYS, CostPanel } from './CostPanel';

/** Often enough for a "~ 1m" reset label to stay right; the labels never show seconds. */
const TICK_MS = 30_000;

export function AccountUsage() {
  const usage = useAvailability();
  // The catalog only names and orders the accounts, so the panel shows without it.
  const { catalog } = useCatalog();
  const now = useNow(TICK_MS);
  const costs = useCosts(usage.availability);
  return (
    <>
      <AvailabilityPanel
        availability={usage.availability}
        catalog={catalog}
        error={usage.error}
        onRefresh={usage.refresh}
        now={now}
      />
      <CostPanel report={costs.report} error={costs.error} />
    </>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The ask of the costs made for each usage answer. The usage store answers at most every 120 s
 * while someone looks, and each answer is a new array, so the costs follow its clock: a render, the
 * sidebar coming back after the editor, or StrictMode's second effect finds the ask of the same
 * answer and asks nothing. A WeakMap, so an old answer and its ask go away together.
 */
const asks = new WeakMap<AccountAvailability[], Promise<CostReport>>();

function askCosts(broker: BrokerPort, answer: AccountAvailability[]): Promise<CostReport> {
  let ask = asks.get(answer);
  if (!ask) {
    const until = Date.now();
    ask = broker.costs({ since: new Date(until - COST_DAYS * DAY_MS).toISOString(), until: new Date(until).toISOString() });
    asks.set(answer, ask);
  }
  return ask;
}

interface CostState {
  report?: CostReport;
  error?: string;
}

/**
 * The costs of the last COST_DAYS days, asked once per usage answer (none before the first). The
 * last answer shows while the next loads, and stays when an ask fails.
 */
function useCosts(answer: AccountAvailability[] | undefined): CostState {
  const broker = useBroker();
  const [state, setState] = useState<CostState>({});
  useEffect(() => {
    if (!answer) return;
    let current = true;
    askCosts(broker, answer).then(
      (report) => current && setState({ report }),
      (err: unknown) => current && setState((last) => ({ report: last.report, error: errorMessage(err) })),
    );
    return () => {
      current = false;
    };
  }, [broker, answer]);
  return state;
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
