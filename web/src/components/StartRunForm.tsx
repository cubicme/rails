import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Context, Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ErrorBanner } from './ErrorBanner';

export function StartRunForm() {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const [contexts, setContexts] = useState<Context[]>();
  const [workflowId, setWorkflowId] = useState('');
  const [contextId, setContextId] = useState('');
  const [initialDispatch, setInitialDispatch] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    Promise.all([api.listWorkflows(), api.listContexts()])
      .then(([wfs, ctxs]) => {
        const sortedWfs = [...wfs].sort((a, b) => a.name.localeCompare(b.name));
        const sortedCtxs = [...ctxs].sort((a, b) => a.name.localeCompare(b.name));
        setWorkflows(sortedWfs);
        setContexts(sortedCtxs);
        setWorkflowId((cur) => cur || sortedWfs[0]?.id || '');
        setContextId((cur) => cur || sortedCtxs[0]?.id || '');
      })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  const workflow = workflows?.find((w) => w.id === workflowId);
  const missingInitial = workflow !== undefined && !workflow.initialStepId;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!workflowId || !contextId) return;
    setStarting(true);
    setError(undefined);
    try {
      const run = await api.startRun({ workflowId, contextId, initialDispatch });
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setStarting(false);
    }
  };

  if (!workflows || !contexts) {
    return (
      <div className="card">
        <h3>Start a run</h3>
        <ErrorBanner error={error} />
        {!error && <p className="muted">Loading...</p>}
      </div>
    );
  }

  return (
    <form className="card form" onSubmit={submit}>
      <h3>Start a run</h3>
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      {workflows.length === 0 && (
        <p className="muted">
          No workflows yet. <Link to="/workflows/new">Create one</Link>.
        </p>
      )}
      {contexts.length === 0 && (
        <p className="muted">
          No contexts yet. <Link to="/contexts">Create one</Link>.
        </p>
      )}
      <label className="field">
        <span>Workflow</span>
        <select value={workflowId} onChange={(e) => setWorkflowId(e.target.value)}>
          {workflows.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} (v{w.version})
            </option>
          ))}
        </select>
        {missingInitial && <small className="help warn-text">This workflow has no initial step.</small>}
      </label>
      <label className="field">
        <span>Context</span>
        <select value={contextId} onChange={(e) => setContextId(e.target.value)}>
          {contexts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Initial dispatch</span>
        <textarea
          rows={6}
          value={initialDispatch}
          placeholder="Appended to the initial step's dispatch for this run only."
          onChange={(e) => setInitialDispatch(e.target.value)}
        />
      </label>
      <div className="panel-actions">
        <button
          type="submit"
          className="primary"
          disabled={starting || !workflowId || !contextId || missingInitial}
        >
          {starting ? 'Starting...' : 'Start'}
        </button>
      </div>
    </form>
  );
}
