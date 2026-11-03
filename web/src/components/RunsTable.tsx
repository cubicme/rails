import { Link } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import type { ModelPrice } from '../../../shared/broker';
import { pricedUsd, totalOf } from '../../../shared/cost';
import { formatDateTime, tokensTitle } from '../format';
import { canRerun } from '../rerun';
import { OpenableRow } from './OpenableRow';
import { StatusBadge } from './StatusBadge';
import { TokensCost } from './TokensCost';

interface Props {
  runs: RunSummary[];
  onOpen: (run: RunSummary) => void;
  /** Fills Start a run from `run`; offered on failed runs only. */
  onRerun: (run: RunSummary) => void;
  /** Today's price of a model (shared/cost.ts priceLookup), for the Tokens column's cost. */
  priceOf: (model: string) => ModelPrice | undefined;
}

/** The runs, one row each; a click on a row opens the run. A failed run can be re-run from its row. */
export function RunsTable({ runs, onOpen, onRerun, priceOf }: Props) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Status</th>
          <th>Workflow</th>
          <th>Context</th>
          <th>Current step</th>
          <th>Steps done</th>
          {/* A summary has one token sum and not the models that spent it, so the money is on the run page. */}
          <th title="Succeeded attempts only; the run page shows their cost">Tokens</th>
          <th>Started</th>
          <th>Updated</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <OpenableRow key={run.id} onOpen={() => onOpen(run)}>
            <td>
              <StatusBadge status={run.status} />
            </td>
            <td>
              <Link to={`/runs/${run.id}`}>{run.workflowName}</Link>{' '}
              <span className="muted">v{run.workflowVersion}</span>
            </td>
            <td>{run.contextName}</td>
            <td>
              {run.openRequest ? (
                <Link to={`/runs/${run.id}`}>Waiting: {run.openRequest.title}</Link>
              ) : (
                (run.currentStepName ?? <span className="muted">-</span>)
              )}
            </td>
            <td>{run.stepsCompleted}</td>
            <td className="nowrap" title={run.counted && tokensTitle(totalOf(run.counted).tokens)}>
              {run.counted && <TokensCost tokens={totalOf(run.counted).tokens} usd={pricedUsd(run.counted, priceOf)} />}
            </td>
            <td className="nowrap">{formatDateTime(run.createdAt)}</td>
            <td className="nowrap">{formatDateTime(run.updatedAt)}</td>
            <td className="actions">
              {canRerun(run.status) && (
                <button
                  type="button"
                  className="small"
                  title="Fill Start a run with this run's workflow, context, request and variables"
                  onClick={() => onRerun(run)}
                >
                  Re-run
                </button>
              )}
            </td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}
