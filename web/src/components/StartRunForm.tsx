import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { RunView } from '../../../shared/api';
import type { Context, Vars, Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { contextToStart } from '../dispatch';
import { useCatalog } from '../hooks/useCatalog';
import { rerunPrefill, startValues, type RerunPrefill } from '../rerun';
import { ErrorBanner } from './ErrorBanner';
import { lossCautions } from './StepStandings';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  /** A context dispatched from the Contexts tab; picked over the first context when it exists. */
  dispatchedContextId?: string;
  /** A run to re-run, of any status: the form is filled with its workflow, context, request and start variables. */
  rerunOf?: string;
  /** Changes on each Re-run click, so a click on the same run fills the form again from the stored workflows. */
  rerunKey?: string;
}

/** What Start sends, apart from the variable values (derived from the workflow and the re-run). */
interface Draft {
  workflowId: string;
  contextId: string;
  request: string;
  /** The re-run the draft is filled from. */
  prefill?: RerunPrefill;
  /** What to make sure of first, for each step of the source run that was lost (from the run as read for this fill). */
  cautions?: string[];
}

/** Nothing picked: Start is off until the workflows and contexts are read. */
const BLANK: Draft = { workflowId: '', contextId: '', request: '' };

/** A new run: the first workflow, the dispatched (or first) context, no request. */
function freshDraft(workflows: Workflow[], contexts: Context[], dispatchedContextId?: string): Draft {
  return { workflowId: workflows[0]?.id ?? '', contextId: contextToStart(contexts, dispatchedContextId), request: '' };
}

/** The draft filled from `prefill`, against the workflows and contexts stored now, and what it could not keep. */
function filledDraft(run: RunView, workflows: Workflow[], contexts: Context[]) {
  const prefill = rerunPrefill(run, workflows);
  const runId = run.id;
  const warnings: string[] = [];
  if (prefill.missingWorkflow) warnings.push(`The workflow of run ${runId} no longer exists; pick one.`);
  if (!contexts.some((c) => c.id === prefill.contextId)) {
    warnings.push(`The context of run ${runId} no longer exists; pick one.`);
  }
  const draft: Draft = {
    workflowId: prefill.missingWorkflow ? (workflows[0]?.id ?? '') : prefill.workflowId,
    contextId: contextToStart(contexts, prefill.contextId),
    request: prefill.request,
    prefill,
    cautions: lossCautions(run),
  };
  return { draft, warnings };
}

export function StartRunForm({ dispatchedContextId, rerunOf, rerunKey }: Props) {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const [contexts, setContexts] = useState<Context[]>();
  const [draft, setDraft] = useState<Draft>(BLANK);
  const { workflowId, contextId, request, prefill, cautions } = draft;
  /** The run's variable values; reset to the workflow's defaults (and the re-run's values) when another workflow is picked. */
  const [values, setValues] = useState<Vars>({});
  const requestField = useRef<HTMLTextAreaElement>(null);
  /** Bumped when a fill is applied; Request takes the focus once the filled form is on screen. */
  const [filledCount, setFilledCount] = useState(0);
  const [filling, setFilling] = useState(false);
  /** Why the workflows and contexts, or the re-run's run, could not be read. Try again reads them again. */
  const [fillError, setFillError] = useState<string>();
  /** What the re-run could not keep: a workflow or context that is gone. */
  const [fillWarnings, setFillWarnings] = useState<string[]>([]);
  /** Bumped by Try again to read once more. */
  const [fillAttempt, setFillAttempt] = useState(0);
  const { catalog } = useCatalog();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();

  // The workflows and contexts are read when the form opens, and again for each Re-run click (and
  // Try again), so a re-run fills from them as stored now, not as they were when the page opened.
  // The run is read at the same time. Each read logs its own failure when it fails; only the
  // screen waits for this attempt to be the current one. A new fill starts from a blank draft, so
  // no part of an earlier fill can be started while this one is read.
  useEffect(() => {
    let current = true;
    const who = rerunOf ? `Re-run of ${rerunOf}` : 'Start a run';
    const lists = readLists(who);
    const run = rerunOf ? readRun(rerunOf, who) : undefined;
    setFillError(undefined);
    if (rerunOf) {
      setFilling(true);
      setDraft(BLANK);
      setFillWarnings([]);
    }
    void lists.then((read) => {
      if (!current) return;
      if ('error' in read) {
        // Without the lists nothing can be filled or picked: the form waits for Try again.
        setWorkflows(undefined);
        setContexts(undefined);
        setDraft(BLANK);
        setFillError(
          rerunOf
            ? `Could not fill from run ${rerunOf}: ${errorMessage(read.error)}`
            : `Could not read the workflows and contexts: ${errorMessage(read.error)}`,
        );
        setFilling(false);
        return;
      }
      setWorkflows(read.workflows);
      setContexts(read.contexts);
      // A form opened without a re-run keeps what the user picked; a re-run starts fresh.
      setDraft((cur) => (cur.workflowId ? cur : freshDraft(read.workflows, read.contexts, dispatchedContextId)));
    });
    if (run) {
      void Promise.all([lists, run]).then(([read, result]) => {
        // A list failure is already on screen; the run cannot be filled without the lists.
        if (!current || 'error' in read) return;
        setFilling(false);
        if ('error' in result) {
          setFillError(`Could not fill from run ${rerunOf}: ${errorMessage(result.error)}`);
          return;
        }
        const { workflows: wfs, contexts: ctxs } = read;
        const { draft: filled, warnings } = filledDraft(result.run, wfs, ctxs);
        warnings.forEach((warning) => console.warn(`Re-run of ${result.run.id}: ${warning}`));
        setDraft(filled);
        setFillWarnings(warnings);
        setFilledCount((n) => n + 1);
      });
    }
    return () => {
      current = false;
    };
  }, [rerunOf, rerunKey, fillAttempt]);

  useEffect(() => {
    if (filledCount) requestField.current?.focus();
  }, [filledCount]);

  // A dispatch while the form is already open (another context's Dispatch) picks that context too.
  useEffect(() => {
    if (contexts && dispatchedContextId) {
      setDraft((cur) => ({ ...cur, contextId: contextToStart(contexts, dispatchedContextId) }));
    }
  }, [contexts, dispatchedContextId]);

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

  // Without the lists the banner stays, so Try again stays in reach.
  const listsRead = workflows !== undefined && contexts !== undefined;
  const tryAgain = fillError && (
    <>
      <ErrorBanner error={fillError} onDismiss={listsRead ? () => setFillError(undefined) : undefined} />
      <div className="panel-actions">
        <button type="button" className="small" onClick={() => setFillAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    </>
  );

  if (!listsRead) {
    return (
      <div className="card">
        <h3>Start a run</h3>
        {tryAgain}
        {!fillError && <p className="muted">Loading...</p>}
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
      {tryAgain}
      {fillWarnings.map((warning) => (
        <ErrorBanner
          key={warning}
          error={warning}
          onDismiss={() => setFillWarnings((cur) => cur.filter((w) => w !== warning))}
        />
      ))}
      {prefill && rerunOf && (
        <p className="muted">
          Filled from run <Link to={`/runs/${rerunOf}`}>{rerunOf}</Link>. Start uses the workflow as stored now.
        </p>
      )}
      {prefill && rerunOf && cautions && cautions.length > 0 && (
        <div className="waiting-banner rerun-caution" role="alert">
          <p>
            <strong>Start begins a separate run that does all of its work again.</strong>
          </p>
          {cautions.map((caution) => (
            <p key={caution} className="warn-text">
              {caution}
            </p>
          ))}
        </div>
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
        <select value={workflowId} onChange={(e) => setDraft((cur) => ({ ...cur, workflowId: e.target.value }))}>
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
            catalog={catalog}
            steps={workflow.steps}
            onChange={(value) => setValues((cur) => ({ ...cur, [variable.name]: value }))}
          />
          {variable.description && <small className="help">{variable.description}</small>}
        </label>
      ))}
      <label className="field">
        <span>Context</span>
        <select value={contextId} onChange={(e) => setDraft((cur) => ({ ...cur, contextId: e.target.value }))}>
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
          onChange={(e) => setDraft((cur) => ({ ...cur, request: e.target.value }))}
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

/** The reason `what` could not be read, logged for `who` as soon as the read fails. */
function failed(who: string, what: string) {
  return (error: unknown) => {
    console.warn(`${who}: could not read ${what}`, error);
    return { error };
  };
}

/** The workflows and contexts as stored now, sorted by name, or why they could not be read (logged). */
function readLists(who: string): Promise<{ workflows: Workflow[]; contexts: Context[] } | { error: unknown }> {
  const byName = <T extends { name: string }>(items: T[]) => [...items].sort((a, b) => a.name.localeCompare(b.name));
  return Promise.all([api.listWorkflows(), api.listContexts()]).then(
    ([workflows, contexts]) => ({ workflows: byName(workflows), contexts: byName(contexts) }),
    failed(who, 'the workflows and contexts'),
  );
}

/** The run `runId`, or why it could not be read (logged): the form shows the reason instead of filling. */
function readRun(runId: string, who: string): Promise<{ run: RunView } | { error: unknown }> {
  return api.getRun(runId).then((run) => ({ run }), failed(who, 'the run'));
}
