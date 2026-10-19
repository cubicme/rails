import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { formatDateTime } from '../format';

export default function WorkflowsPage() {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const [error, setError] = useState<string>();

  const reload = () =>
    api
      .listWorkflows()
      .then((list) => setWorkflows([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch((err) => setError(errorMessage(err)));

  useEffect(() => {
    void reload();
  }, []);

  const duplicate = async (wf: Workflow) => {
    setError(undefined);
    try {
      const copy = await api.duplicateWorkflow(wf.id);
      navigate(`/workflows/${copy.id}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const remove = async (wf: Workflow) => {
    if (!window.confirm(`Delete workflow "${wf.name}"? Existing runs keep their snapshot.`)) return;
    setError(undefined);
    try {
      await api.deleteWorkflow(wf.id);
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>Workflows</h1>
        <button type="button" className="primary" onClick={() => navigate('/workflows/new')}>
          New workflow
        </button>
      </div>
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      {!workflows ? (
        <p className="muted">Loading...</p>
      ) : workflows.length === 0 ? (
        <p className="muted">No workflows yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Version</th>
              <th>Steps</th>
              <th>Updated</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {workflows.map((wf) => (
              <tr key={wf.id}>
                <td>
                  <Link to={`/workflows/${wf.id}`}>{wf.name}</Link>
                  {wf.steps.length > 0 && !wf.initialStepId && (
                    <span className="badge warn" title="Runs cannot start without an initial step">
                      no initial step
                    </span>
                  )}
                </td>
                <td>v{wf.version}</td>
                <td>{wf.steps.length}</td>
                <td className="nowrap">{formatDateTime(wf.updatedAt)}</td>
                <td className="actions">
                  <button type="button" className="small" onClick={() => navigate(`/workflows/${wf.id}`)}>
                    Open
                  </button>
                  <button type="button" className="small" title="Create a copy and open it" onClick={() => duplicate(wf)}>
                    Duplicate
                  </button>
                  <button type="button" className="small danger" onClick={() => remove(wf)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
