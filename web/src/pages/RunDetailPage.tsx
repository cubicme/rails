import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { ModelPrice } from '../../../shared/broker';
import { costUsd, countedTokens } from '../../../shared/cost';
import type { Run, StepRecord } from '../../../shared/types';
import { openRequest } from '../answer';
import { api, errorMessage } from '../api';
import { AnswerForm } from '../components/AnswerForm';
import { ArtifactModal } from '../components/ArtifactModal';
import { ArtifactsTable } from '../components/ArtifactsTable';
import { ArtifactText } from '../components/ArtifactText';
import { CopyText } from '../components/CopyText';
import { ErrorBanner } from '../components/ErrorBanner';
import { HistoryItem } from '../components/HistoryItem';
import { StatusBadge } from '../components/StatusBadge';
import { VarsTable } from '../components/VarsTable';
import { RunFlow } from '../flow/RunFlow';
import { LIST_PRICE_NOTE, elapsed, formatDateTime, formatTokens, formatUsd, tokensTitle } from '../format';
import { useCatalog } from '../hooks/useCatalog';
import { usePoll } from '../hooks/usePoll';
import { canRerun, rerunPath } from '../rerun';

export default function RunDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const poll = usePoll(() => api.getRun(id), 2000, [id]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [attach, setAttach] = useState<{ runId: string; command: string }>();
  const onAttachCommand = useCallback((command: string) => setAttach({ runId: id, command }), [id]);
  const [viewing, setViewing] = useState<{ runId: string; name: string }>();
  // The list prices of the models; until it is read the tokens show without money.
  const { catalog } = useCatalog();

  // Ignore data left over from a previously viewed run until the new one loads.
  const run = poll.data?.id === id ? poll.data : undefined;
  const hasSteps = (run?.history.length ?? 0) > 0;
  const attachCommand = attach?.runId === id ? attach.command : undefined;
  const viewingName = viewing?.runId === id ? viewing.name : undefined;

  // The executor owns the session name; any step log of the run reports how to attach to it.
  useEffect(() => {
    if (!hasSteps || attachCommand) return;
    let cancelled = false;
    api.stepLog(id, 0, 1).then(
      (log) => !cancelled && log.attachCommand && setAttach({ runId: id, command: log.attachCommand }),
      () => undefined, // informational only; opening a log retries
    );
    return () => {
      cancelled = true;
    };
  }, [id, hasSteps, attachCommand]);

  const viewArtifact = useCallback((name: string) => setViewing({ runId: id, name }), [id]);

  if (!run) {
    return (
      <div className="page">
        <ErrorBanner error={poll.error} />
        {!poll.error && <p className="muted">Loading...</p>}
        <Link to="/runs">Back to runs</Link>
      </div>
    );
  }

  const act = async (action: (runId: string) => Promise<Run>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setActionError(undefined);
    try {
      poll.setData(await action(run.id));
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const { status, pauseRequested } = run;
  // A waiting run can only be answered (below) or cancelled.
  const canPause = status === 'running' && !pauseRequested;
  const canResume = status === 'paused' || (status === 'running' && pauseRequested);
  const canCancel = status === 'running' || status === 'paused' || status === 'waiting';
  const waitingOn = openRequest(run);
  const current = currentStep(run);
  const { artifacts } = run.current;
  const viewed = viewingName ? artifacts.find((a) => a.name === viewingName) : undefined;
  const priceOf = (model: string | undefined) => catalog?.models.find((m) => m.id === model)?.price;
  const counted = countedTokens(run.history);
  const countedUsd = counted && countedCost(run.history, priceOf);

  return (
    <div className="page run-page">
      <div className="run-header card">
        <div className="run-title">
          <Link to="/runs" className="muted">
            Runs
          </Link>
          <span className="muted">/</span>
          <h1>{run.workflow.name}</h1>
          <span className="badge">v{run.workflow.version}</span>
          <StatusBadge status={status} />
          {pauseRequested && status === 'running' && <span className="badge warn">pause requested</span>}
          <span className="spacer" />
          <button type="button" disabled={busy || !canPause} onClick={() => act(api.pauseRun)}>
            Pause
          </button>
          <button type="button" disabled={busy || !canResume} onClick={() => act(api.resumeRun)}>
            Resume
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy || !canCancel}
            onClick={() =>
              act(
                api.cancelRun,
                waitingOn
                  ? 'Cancel this run? Its open request is cancelled.'
                  : 'Cancel this run? A running step is stopped.',
              )
            }
          >
            Cancel
          </button>
          {canRerun(status) && (
            <button
              type="button"
              disabled={busy}
              title="Fill Start a run with this run's workflow, context, request and variables"
              onClick={() => navigate(rerunPath(run.id))}
            >
              Re-run
            </button>
          )}
        </div>
        <dl className="facts">
          <dt>Context</dt>
          <dd>
            {run.context.name} <code className="muted">{run.context.cwd}</code>
          </dd>
          <dt>Current</dt>
          <dd>{current ?? <span className="muted">-</span>}</dd>
          <dt>Started</dt>
          <dd>{formatDateTime(run.createdAt)}</dd>
          <dt>Updated</dt>
          <dd>{formatDateTime(run.updatedAt)}</dd>
          <dt>Tokens</dt>
          {counted ? (
            <dd title={tokensTitle(counted)}>
              {formatTokens(counted)}
              {countedUsd !== undefined && <span title={LIST_PRICE_NOTE}>{` · ${formatUsd(countedUsd)}`}</span>}
            </dd>
          ) : (
            <dd>
              <span className="muted" title="No attempt of this run succeeded with token counts">
                -
              </span>
            </dd>
          )}
          <dt>Attach</dt>
          <dd>
            {attachCommand ? (
              <CopyText text={attachCommand} />
            ) : (
              <span className="muted">{hasSteps ? 'Open a step log to see it.' : 'Available once a step has started.'}</span>
            )}
          </dd>
        </dl>
      </div>

      {run.error && (
        <div className="error-banner run-error" role="alert">
          <strong>Run error:</strong> {run.error}
        </div>
      )}
      {run.pendingRetry && (
        <div className="waiting-banner card" role="status">
          <strong>Model at capacity.</strong>{' '}
          Retry {run.pendingRetry.attempt} of {run.pendingRetry.maxAttempts}{' '}
          {status === 'paused' || pauseRequested ? 'is paused.' : 'is scheduled.'}{' '}
          Earliest start: {formatDateTime(run.pendingRetry.notBefore)}.
        </div>
      )}
      {waitingOn && (
        <div className="waiting-banner card" role="status">
          <div className="request-title">
            <strong>Waiting for you:</strong> {waitingOn.title}
            <span className="spacer" />
            <span className="muted" title={formatDateTime(waitingOn.createdAt)}>
              asked by #{waitingOn.stepIndex} {waitingOn.stepName}, {elapsed(waitingOn.createdAt)} ago
            </span>
          </div>
          <AskingMessage run={run} stepIndex={waitingOn.stepIndex} />
          <AnswerForm key={waitingOn.id} request={waitingOn} onDone={poll.setData} />
        </div>
      )}
      <ErrorBanner error={actionError} onDismiss={() => setActionError(undefined)} />
      {poll.error && <ErrorBanner error={`Refresh failed: ${poll.error}`} />}

      <div className="run-canvas card">
        <RunFlow run={run} />
        <div className="legend">
          <span className="legend-item running">running</span>
          <span className="legend-item pending">pending</span>
          <span className="legend-item visited">visited</span>
          <span className="legend-item failed">failed</span>
        </div>
      </div>

      <div className="two-col run-columns">
        <section>
          <h2>History</h2>
          {run.history.length === 0 ? (
            <p className="muted">No steps dispatched yet.</p>
          ) : (
            <ol className="history">
              {run.history.map((record) => (
                <HistoryItem
                  key={record.index}
                  runId={run.id}
                  record={record}
                  requests={run.requests}
                  price={priceOf(record.runner?.model)}
                  onViewArtifact={viewArtifact}
                  onAttachCommand={onAttachCommand}
                />
              ))}
            </ol>
          )}
        </section>
        <section className="run-context">
          <h2>Run context</h2>
          <h3>Request</h3>
          {run.request.trim() ? (
            <pre className="message request">{run.request}</pre>
          ) : (
            <p className="muted">No request.</p>
          )}
          {Object.keys(run.variables).length > 0 && (
            <>
              <h3>Started with</h3>
              <VarsTable vars={run.variables} />
            </>
          )}
          <h3>Variables</h3>
          <VarsTable vars={run.current.vars} />
          <h3>Artifacts</h3>
          <ArtifactsTable artifacts={artifacts} selected={viewingName} onSelect={viewArtifact} />
          {viewed && (
            <ArtifactModal key={viewed.name} runId={run.id} artifact={viewed} onClose={() => setViewing(undefined)} />
          )}
        </section>
      </div>
    </div>
  );
}

/** The asking step's final message, which says what to check. */
function AskingMessage({ run, stepIndex }: { run: Run; stepIndex: number }) {
  const name = run.history[stepIndex]?.messageArtifact;
  if (!name) return null;
  const bytes = run.current.artifacts.find((a) => a.name === name)?.bytes;
  return (
    <details className="request-message" open>
      <summary>Message from the step</summary>
      <ArtifactText runId={run.id} name={name} bytes={bytes} />
    </details>
  );
}

/**
 * The list price of the attempts countedTokens counts (succeeded, with counts), each at its own
 * model's price. Undefined when one of them ran on a model with no price.
 */
function countedCost(history: StepRecord[], priceOf: (model: string | undefined) => ModelPrice | undefined): number | undefined {
  let usd = 0;
  for (const record of history) {
    if (record.status !== 'succeeded' || !record.tokens) continue;
    const price = priceOf(record.runner?.model);
    if (!price) return undefined;
    usd += costUsd(record.tokens, price);
  }
  return usd;
}

function currentStep(run: Run): string | undefined {
  const waitingOn = openRequest(run);
  if (waitingOn) return `${waitingOn.stepName} (waiting for an answer)`;
  const last = run.history[run.history.length - 1];
  if (last?.status === 'running') return `${last.stepName} (running)`;
  if (run.pendingStepId) {
    const step = run.workflow.steps.find((s) => s.id === run.pendingStepId);
    return `${step?.name ?? run.pendingStepId} (pending)`;
  }
  return undefined;
}
