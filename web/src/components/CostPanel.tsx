// What the succeeded attempts of the last days would cost at list price, per account and per model.
// A dumb presenter: the layout's AccountUsage asks the broker (`costs`) and hands the answer in. The
// broker prices the tokens at today's prices; a line with an unpriced model has no `usd`, so it
// shows its tokens instead.
import type { CostLine, CostReport } from '../../../shared/broker';
import { LIST_PRICE_NOTE, formatTokens, formatUsd, tokensTitle } from '../format';
import { ErrorBanner } from './ErrorBanner';

/** The days the panel covers; AccountUsage asks the broker for the same span. */
export const COST_DAYS = 7;

interface Props {
  /** Undefined until the first answer. */
  report: CostReport | undefined;
  /** Why the last ask failed. The answer before it stays. */
  error?: string;
}

export function CostPanel({ report, error }: Props) {
  const empty = report && report.accounts.length === 0 && report.models.length === 0;
  return (
    <section className="card cost-panel" aria-label="Costs">
      <h2 title={LIST_PRICE_NOTE}>{`Last ${COST_DAYS} days, list price`}</h2>
      <ErrorBanner error={error && `Could not read costs: ${error}`} />
      {!report ? (
        !error && <p className="muted">Reading costs...</p>
      ) : empty ? (
        <p className="muted">{`No succeeded attempts in the last ${COST_DAYS} days.`}</p>
      ) : (
        <>
          <CostLines title="Accounts" lines={report.accounts} />
          <CostLines title="Models" lines={report.models} />
        </>
      )}
    </section>
  );
}

function CostLines({ title, lines }: { title: string; lines: CostLine[] }) {
  return (
    <>
      <h3>{title}</h3>
      <ul className="cost-lines">
        {lines.map((line) => (
          <li key={line.id} className="cost-line" title={lineTitle(line)}>
            <span className="cost-label">{line.label}</span>
            {line.usd !== undefined ? (
              <span className="cost-value">{formatUsd(line.usd)}</span>
            ) : (
              <span className="cost-value muted">{formatTokens(line.tokens)}</span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** The attempts and exact counts of a line, and why it has no cost when it has none. */
function lineTitle({ attempts, tokens, usd }: CostLine): string {
  const parts = [`${attempts} succeeded attempt${attempts === 1 ? '' : 's'}`, tokensTitle(tokens)];
  if (usd === undefined) parts.push('a model of this line has no price, so its cost is unknown');
  return parts.join('; ');
}
