// What is left on each account: one bar per usage window, with the time it resets. A dumb
// presenter: the layout's AccountUsage reads the broker (useAvailability, useCatalog) and hands the
// answers in, with the clock the reset times count down by.
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { AccountAvailability, Catalog, UsageWindow } from '../../../shared/broker';
import { compactDuration, formatDateTime } from '../format';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  /** Undefined until the first read answers. */
  availability: AccountAvailability[] | undefined;
  /** Names and orders the accounts. Undefined while it loads: the ids stand in. */
  catalog: Catalog | undefined;
  /** Why the last read failed. The bars of the read before stay. */
  error?: string;
  /** Asks the broker to read the providers again. */
  onRefresh(): void;
  /** The time the reset labels count from. Defaults to the time of this render. */
  now?: number;
}

export function AvailabilityPanel({ availability, catalog, error, onRefresh, now = Date.now() }: Props) {
  return (
    <section className="card usage-panel" aria-label="Account usage">
      <div className="usage-head">
        <h2>Account usage</h2>
        <span className="spacer" />
        <button type="button" className="small" title="Read every account's usage again" onClick={onRefresh}>
          Refresh
        </button>
      </div>
      <ErrorBanner error={error && `Could not read usage: ${error}`} />
      {!availability ? (
        !error && <p className="muted">Reading usage...</p>
      ) : availability.length === 0 ? (
        <p className="muted">No accounts.</p>
      ) : (
        <ul className="usage-accounts">
          {inCatalogOrder(availability, catalog).map((account) => (
            <li key={account.accountId} className="usage-account">
              <span className="usage-account-name" title={`Read ${formatDateTime(account.fetchedAt)}`}>
                {accountLabel(account.accountId, catalog)}
              </span>
              {account.error ? (
                <span className="usage-unknown">{`usage unknown: ${account.error}`}</span>
              ) : account.windows.length === 0 ? (
                <span className="muted">no limits reported</span>
              ) : (
                <ul className="usage-windows">
                  {account.windows.map((usage, i) => (
                    <WindowBar key={`${i}-${usage.kind}`} usage={usage} now={now} />
                  ))}
                </ul>
              )}
              {/* Low usage does not mean every model runs: the provider can refuse one on this login. */}
              {account.unavailableModels.length > 0 && (
                <span className="usage-unavailable">
                  {`not available: ${account.unavailableModels.map((id) => modelLabel(id, catalog)).join(', ')}`}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function WindowBar({ usage, now }: { usage: UsageWindow; now: number }) {
  const percent = `${Math.round(clampPercent(usage.percent))}%`;
  const reset = resetLabel(usage.resetsAt, now);
  const bar = useRef<HTMLSpanElement>(null);
  const blocks = useBlockCount(bar);
  return (
    <li className={`usage-window severity-${usage.severity}${usage.exhausted ? ' exhausted' : ''}`}>
      <span className="usage-label">{usage.label}</span>
      <span className="usage-bar" aria-hidden="true" ref={bar}>
        {usageBar(usage.percent, blocks)}
      </span>
      <span className="usage-percent">{percent}</span>
      {usage.exhausted && <span className="usage-exhausted">exhausted</span>}
      {reset && (
        <span className="usage-reset" title={formatDateTime(usage.resetsAt)}>
          {reset}
        </span>
      )}
    </li>
  );
}

/** The blocks of a bar where nothing can be measured (tests, no layout yet). */
const BLOCKS = 10;

/** `blocks` blocks: ▓ for the used share, ░ for the free one. */
function usageBar(percent: number, blocks: number): string {
  const used = Math.round((clampPercent(percent) / 100) * blocks);
  return '▓'.repeat(used) + '░'.repeat(blocks - used);
}

/**
 * How many blocks fill the bar: its width over the width of one block glyph, measured in its own
 * font, and measured again when the bar's width changes. At least BLOCKS, and BLOCKS where nothing
 * can be measured.
 */
function useBlockCount(bar: RefObject<HTMLSpanElement>): number {
  const [blocks, setBlocks] = useState(BLOCKS);
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const probe = document.createElement('span');
      probe.textContent = '▓'.repeat(BLOCKS);
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      el.appendChild(probe);
      const glyph = probe.offsetWidth / BLOCKS;
      probe.remove();
      setBlocks(glyph > 0 ? Math.max(BLOCKS, Math.floor(el.clientWidth / glyph)) : BLOCKS);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bar]);
  return blocks;
}

/** 0..100; a value that is not a number counts as 0. */
function clampPercent(percent: number): number {
  return Number.isNaN(percent) ? 0 : Math.min(100, Math.max(0, percent));
}

/** "~ 2h" (the window resets in about 2 hours), "now"; undefined when the provider gave no readable time. */
function resetLabel(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined;
  const left = compactDuration(Date.parse(resetsAt) - now);
  if (!left) return undefined;
  return left === 'now' ? 'now' : `~ ${left}`;
}

/** The catalog's order; accounts the catalog does not know come last, in the order given. */
function inCatalogOrder(availability: AccountAvailability[], catalog: Catalog | undefined): AccountAvailability[] {
  const rank = new Map(catalog?.accounts.map((account, i) => [account.id, i]));
  const rankOf = (a: AccountAvailability) => rank.get(a.accountId) ?? Number.MAX_SAFE_INTEGER;
  return [...availability].sort((a, b) => rankOf(a) - rankOf(b));
}

function accountLabel(id: string, catalog: Catalog | undefined): string {
  return catalog?.accounts.find((account) => account.id === id)?.label ?? id;
}

function modelLabel(id: string, catalog: Catalog | undefined): string {
  return catalog?.models.find((model) => model.id === id)?.label ?? id;
}
