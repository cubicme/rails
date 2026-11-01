import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Context, Vars, Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { contextToStart } from '../dispatch';
import { useAgents } from '../hooks/useAgents';
import { rerunPrefill, startValues, type RerunPrefill } from '../rerun';
import { ErrorBanner } from './ErrorBanner';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  /** A context dispatched from the Contexts tab; picked over the first context when it exists. */
  dispatchedContextId?: string;
  /** A failed run to re-run: the form is filled with its workflow, context, request and start variables. */
  rerunOf?: string;
}

export function StartRunForm({ dispatchedContextId, rerunOf }: Props) {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const [contexts, setContexts] = useState<Context[]>();
  const [workflowId, setWorkflowId] = useState('');
  const [contextId, setContextId] = useState('');
  const [request, setRequest] = useState('');
  /** The run's variable values; reset to the workflow's defaults (and the re-run's values) when another workflow is picked. */
  const [values, setValues] = useState<Vars>({});
  const requestField = useRef<HTMLTextAreaElement>(null);
  /** The re-run the form is filled from, once its run is read. */
  const [prefill, setPrefill] = useState<RerunPrefill>();
  const [filling, setFilling] = useState(false);
  const [fillError, setFillError] = useState<string>();
  /** What the re-run could not keep: a workflow or context that is gone. */
  const [fillWarnings, setFillWarnings] = useState<string[]>([]);
  /** Bumped by Try again to read the run once more. */
  const [fillAttempt, setFillAttempt] = useState(0);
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

  // A re-run (on load, or another row's Re-run while the form is open) fills the form from that run.
  useEffect(() => {
    if (!rerunOf || !workflows || !contexts) return;
    let current = true;
    setFilling(true);
    setPrefill(undefined);
    setFillError(undefined);
    setFillWarnings([]);
    api
      .getRun(rerunOf)
      .then((run) => {
        if (!current) return;
        const filled = rerunPrefill(run, workflows);
        const warnings: string[] = [];
        if (filled.missingWorkflow) warnings.push(`The workflow of run ${run.id} no longer exists; pick one.`);
        if (!contexts.some((c) => c.id === filled.contextId)) {
          warnings.push(`The context of run ${run.id} no longer exists; pick one.`);
        }
        warnings.forEach((warning) => console.warn(`Re-run of ${run.id}: ${warning}`));
        setPrefill(filled);
        setFillWarnings(warnings);
        setWorkflowId(filled.missingWorkflow ? (workflows[0]?.id ?? '') : filled.workflowId);
        setContextId(contextToStart(contexts, filled.contextId));
        setRequest(filled.request);
        requestField.current?.focus();
      })
      .catch((err) => {
        if (!current) return;
        console.warn(`Re-run of ${rerunOf}: could not read the run`, err);
        setFillError(`Could not fill from run ${rerunOf}: ${errorMessage(err)}`);
      })
      .finally(() => current && setFilling(false));
    return () => {
      current = false;
    };
  }, [rerunOf, workflows, contexts, fillAttempt]);

  const workflow = workflows?.find((w) => w.id === workflowId);
  const missingInitial = workflow !== undefined && !workflow.initialStepId;

  useEffect(() => {
    setValues(startValues(workflow, prefill));
  }, [workflow, prefill]);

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
      {rerunOf && filling && (
        <p className="muted">
          Filling from run <code>{rerunOf}</code>...
        </p>
      )}
      {fillError && (
        <>
          <ErrorBanner error={fillError} onDismiss={() => setFillError(undefined)} />
          <div className="panel-actions">
            <button type="button" className="small" onClick={() => setFillAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        </>
      )}
      {fillWarnings.map((warning) => (
        <ErrorBanner
          key={warning}
          error={warning}
          onDismiss={() => setFillWarnings((cur) => cur.filter((w) => w !== warning))}
        />
      ))}
      {prefill && rerunOf && (
        <p className="muted">
          Filled from failed run <Link to={`/runs/${rerunOf}`}>{rerunOf}</Link>. Start uses the workflow as stored now.
        </p>
      )}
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
          ref={requestField}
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
