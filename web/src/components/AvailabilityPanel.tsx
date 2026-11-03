// What is left on each account: one bar per usage window, with the time it resets. A dumb
// presenter: the layout's AccountUsage reads the broker (useAvailability, useCatalog) and hands the
// answers in, with the clock the reset times count down by.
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
  return (
    <li className={`usage-window severity-${usage.severity}${usage.exhausted ? ' exhausted' : ''}`}>
      <span className="usage-label">{usage.label}</span>
      {/* Two long block strings, clipped by the bar's width: the track, and the used share over it. */}
      <span className="usage-bar" aria-hidden="true">
        <span className="usage-track">{TRACK}</span>
        <span className="usage-fill" style={{ width: `${clampPercent(usage.percent)}%` }}>
          {FILL}
        </span>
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

/** More blocks than any bar is wide; the bar clips what does not fit. */
const GLYPHS = 200;
const TRACK = '░'.repeat(GLYPHS);
const FILL = '▓'.repeat(GLYPHS);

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
