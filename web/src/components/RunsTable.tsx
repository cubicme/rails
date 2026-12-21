import { Link } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import type { ModelPrice } from '../../../shared/broker';
import { pricedUsd, totalOf } from '../../../shared/cost';
import { formatDateTime, tokensTitle } from '../format';
import { OpenableRow } from './OpenableRow';
import { StatusBadge } from './StatusBadge';
import { TokensCost } from './TokensCost';

interface Props {
  runs: RunSummary[];
  onOpen: (run: RunSummary) => void;
  /** Fills Start a run from `run`; offered on every row. */
  onRerun: (run: RunSummary) => void;
  /** Today's price of a model (shared/cost.ts priceLookup), for the Tokens column's cost. */
  priceOf: (model: string) => ModelPrice | undefined;
}

/**
 * The runs, one row each, in the given order, with each run a tool call started indented under its caller,
 * oldest first. A click on a row opens the run. Every run can be re-run from its row.
 */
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
          <th title="Succeeded attempts only, with their list-price cost">Tokens</th>
          <th>Started</th>
          <th>Updated</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {nested(runs).map(({ run, depth }) => (
          <OpenableRow key={run.id} onOpen={() => onOpen(run)}>
            <td>
              <StatusBadge status={run.status} />
            </td>
            <td style={depth > 0 ? { paddingLeft: `${10 + depth * 18}px` } : undefined}>
              {depth > 0 && (
                <span className="muted" title="Called as a tool by the run above">
                  ↳{' '}
                </span>
              )}
              {/* The owner's name for the run, else its workflow's. */}
              <Link to={`/runs/${run.id}`}>{run.name ?? run.workflowName}</Link>{' '}
              {run.name ? (
                <div className="muted run-workflow">
                  {run.workflowName} v{run.workflowVersion}
                </div>
              ) : (
                <span className="muted">v{run.workflowVersion}</span>
              )}
            </td>
            <td>{run.contextName}</td>
            <td>
              {run.openRequest && <Link to={`/runs/${run.id}`}>Waiting: {run.openRequest.title}</Link>}
              {run.openRequest && run.currentStepNames.length > 0 && ' · '}
              {run.currentStepNames.join(', ')}
              {!run.openRequest && run.currentStepNames.length === 0 && <span className="muted">-</span>}
            </td>
            <td>{run.stepsCompleted}</td>
            <td className="nowrap" title={run.counted && tokensTitle(totalOf(run.counted).tokens)}>
              {run.counted && <TokensCost tokens={totalOf(run.counted).tokens} usd={pricedUsd(run.counted, priceOf)} />}
            </td>
            <td className="nowrap">{formatDateTime(run.createdAt)}</td>
            <td className="nowrap">{formatDateTime(run.updatedAt)}</td>
            <td className="actions">
              <button
                type="button"
                className="small"
                title="Fill Start a run with this run's workflow, context, request and variables"
                onClick={() => onRerun(run)}
              >
                Re-run
              </button>
            </td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}

function nested(runs: RunSummary[]): { run: RunSummary; depth: number }[] {
  const listed = new Set(runs.map((r) => r.id));
  const childrenOf = new Map<string, RunSummary[]>();
  for (const run of runs) {
    if (run.parentRunId && listed.has(run.parentRunId)) {
      childrenOf.set(run.parentRunId, [...(childrenOf.get(run.parentRunId) ?? []), run]);
    }
  }
  const rows: { run: RunSummary; depth: number }[] = [];
  const place = (run: RunSummary, depth: number) => {
    rows.push({ run, depth });
    const children = [...(childrenOf.get(run.id) ?? [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const child of children) place(child, depth + 1);
  };
  for (const run of runs) if (!run.parentRunId || !listed.has(run.parentRunId)) place(run, 0);
  return rows;
}
