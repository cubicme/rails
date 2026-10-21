import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Context, Vars, Workflow } from '../../../shared/types';
import { variableDefaults } from '../../../shared/variables';
import { api, errorMessage } from '../api';
import { contextToStart } from '../dispatch';
import { useAgents } from '../hooks/useAgents';
import { ErrorBanner } from './ErrorBanner';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  /** A context dispatched from the Contexts tab; picked over the first context when it exists. */
  dispatchedContextId?: string;
}

export function StartRunForm({ dispatchedContextId }: Props) {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const [contexts, setContexts] = useState<Context[]>();
  const [workflowId, setWorkflowId] = useState('');
  const [contextId, setContextId] = useState('');
  const [request, setRequest] = useState('');
  /** The run's variable values; reset to the workflow's defaults when another workflow is picked. */
  const [values, setValues] = useState<Vars>({});
  const { agents } = useAgents();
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
        setContextId((cur) => cur || contextToStart(sortedCtxs, dispatchedContextId));
      })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  // A dispatch while the form is already open (another context's Dispatch) picks that context too.
  useEffect(() => {
    if (contexts && dispatchedContextId) setContextId(contextToStart(contexts, dispatchedContextId));
  }, [contexts, dispatchedContextId]);

  const workflow = workflows?.find((w) => w.id === workflowId);
  const missingInitial = workflow !== undefined && !workflow.initialStepId;

  useEffect(() => {
    setValues(variableDefaults(workflow?.variables ?? []));
  }, [workflow]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!workflowId || !contextId) return;
    setStarting(true);
    setError(undefined);
    try {
      const run = await api.startRun({ workflowId, contextId, request, variables: values });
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
      {workflow?.variables.map((variable) => (
        <label key={variable.name} className="field">
          <span>
            <code>{variable.name}</code>
          </span>
          <VariableValueInput
            variable={variable}
            value={values[variable.name] ?? variable.default}
            agents={agents}
            steps={workflow.steps}
            onChange={(value) => setValues((cur) => ({ ...cur, [variable.name]: value }))}
          />
          {variable.description && <small className="help">{variable.description}</small>}
        </label>
      ))}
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
        <span>Request</span>
        <textarea
          rows={6}
          autoFocus={dispatchedContextId !== undefined}
          value={request}
          placeholder="What this run should achieve. Every step sees it."
          onChange={(e) => setRequest(e.target.value)}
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
