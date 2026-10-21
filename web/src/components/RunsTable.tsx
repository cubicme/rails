import { Link } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import { formatDateTime } from '../format';
import { OpenableRow } from './OpenableRow';
import { StatusBadge } from './StatusBadge';

interface Props {
  runs: RunSummary[];
  onOpen: (run: RunSummary) => void;
}

/** The runs, one row each; a click on a row opens the run. */
export function RunsTable({ runs, onOpen }: Props) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Status</th>
          <th>Workflow</th>
          <th>Context</th>
          <th>Current step</th>
          <th>Steps done</th>
          <th>Started</th>
          <th>Updated</th>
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
            <td className="nowrap">{formatDateTime(run.createdAt)}</td>
            <td className="nowrap">{formatDateTime(run.updatedAt)}</td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}
