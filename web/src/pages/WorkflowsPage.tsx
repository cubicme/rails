import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { WorkflowsTable } from '../components/WorkflowsTable';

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
        <WorkflowsTable
          workflows={workflows}
          onOpen={(wf) => navigate(`/workflows/${wf.id}`)}
          onDuplicate={duplicate}
          onDelete={remove}
        />
      )}
    </div>
  );
}
