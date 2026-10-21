import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { AgentUsageLine } from '../components/AgentUsageLine';
import { ErrorBanner } from '../components/ErrorBanner';
import { StartRunForm } from '../components/StartRunForm';
import { StatusBadge } from '../components/StatusBadge';
import { formatDateTime } from '../format';
import { usePoll } from '../hooks/usePoll';

export default function RunsPage() {
  const { data, error } = usePoll(api.listRuns, 3000, []);
  const runs = useMemo(
    () => [...(data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [data],
  );

  return (
    <div className="page">
      <h1>Runs</h1>
      <div className="two-col runs-layout">
        <section>
          <ErrorBanner error={error} />
          {!data ? (
            <p className="muted">Loading...</p>
          ) : runs.length === 0 ? (
            <p className="muted">No runs yet.</p>
          ) : (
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
                  <tr key={run.id}>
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
                    <td>
                      <Link to={`/runs/${run.id}`}>Details</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <aside>
          <StartRunForm />
          <AgentUsageLine />
        </aside>
      </div>
    </div>
  );
}
