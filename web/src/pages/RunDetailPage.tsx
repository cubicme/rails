import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Run } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ArtifactsTable } from '../components/ArtifactsTable';
import { ArtifactText } from '../components/ArtifactText';
import { CopyText } from '../components/CopyText';
import { ErrorBanner } from '../components/ErrorBanner';
import { HistoryItem } from '../components/HistoryItem';
import { StatusBadge } from '../components/StatusBadge';
import { VarsTable } from '../components/VarsTable';
import { RunFlow } from '../flow/RunFlow';
import { formatDateTime } from '../format';
import { usePoll } from '../hooks/usePoll';

export default function RunDetailPage() {
  const { id = '' } = useParams();
  const poll = usePoll(() => api.getRun(id), 2000, [id]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [attach, setAttach] = useState<{ runId: string; command: string }>();
  const onAttachCommand = useCallback((command: string) => setAttach({ runId: id, command }), [id]);
  const [viewing, setViewing] = useState<{ runId: string; name: string }>();
  const viewerRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    if (viewingName) viewerRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [viewingName]);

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
  const canPause = status === 'running' && !pauseRequested;
  const canResume = status === 'paused' || (status === 'running' && pauseRequested);
  const canCancel = status === 'running' || status === 'paused';
  const current = currentStep(run);
  const { artifacts } = run.current;
  const viewed = viewingName ? artifacts.find((a) => a.name === viewingName) : undefined;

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
            onClick={() => act(api.cancelRun, 'Cancel this run? A running step is stopped.')}
          >
            Cancel
          </button>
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
                  artifacts={artifacts}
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
          {viewingName && (
            <div className="artifact-viewer card" ref={viewerRef}>
              <ArtifactText key={viewingName} runId={run.id} name={viewingName} bytes={viewed?.bytes} />
              <div className="panel-actions">
                <button type="button" className="small" onClick={() => setViewing(undefined)}>
                  Close
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function currentStep(run: Run): string | undefined {
  const last = run.history[run.history.length - 1];
  if (last?.status === 'running') return `${last.stepName} (running)`;
  if (run.pendingStepId) {
    const step = run.workflow.steps.find((s) => s.id === run.pendingStepId);
    return `${step?.name ?? run.pendingStepId} (pending)`;
  }
  return undefined;
}
