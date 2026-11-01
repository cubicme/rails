import { Link } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import { formatDateTime } from '../format';
import { canRerun } from '../rerun';
import { OpenableRow } from './OpenableRow';
import { StatusBadge } from './StatusBadge';

interface Props {
  runs: RunSummary[];
  onOpen: (run: RunSummary) => void;
  /** Starts a new run like `run`; offered on failed runs only. */
  onRerun: (run: RunSummary) => void;
  /** The id of the run being re-run now, if any. One re-run at a time: while set, every Re-run button waits. */
  rerunning?: string;
}

/** The runs, one row each; a click on a row opens the run. A failed run can be re-run from its row. */
export function RunsTable({ runs, onOpen, onRerun, rerunning }: Props) {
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
            <td className="nowrap">{formatDateTime(run.createdAt)}</td>
            <td className="nowrap">{formatDateTime(run.updatedAt)}</td>
            <td className="actions">
              {canRerun(run.status) && (
                <button
                  type="button"
                  className="small"
                  title="Start a new run with the same workflow, context, request and variables"
                  disabled={rerunning !== undefined}
                  onClick={() => onRerun(run)}
                >
                  {rerunning === run.id ? 'Re-running...' : 'Re-run'}
                </button>
              )}
            </td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}
