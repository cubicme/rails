import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Run } from '../../../shared/types';
import { api, errorMessage } from '../api';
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
  const [attachFromLog, setAttachFromLog] = useState<{ runId: string; command: string }>();
  const onAttachCommand = useCallback((command: string) => setAttachFromLog({ runId: id, command }), [id]);

  // Ignore data left over from a previously viewed run until the new one loads.
  const run = poll.data?.id === id ? poll.data : undefined;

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
  const attachCommand =
    attachFromLog?.runId === run.id ? attachFromLog.command : `tmux attach -t ${run.tmuxSession}`;
  const current = currentStep(run);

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
            onClick={() => act(api.cancelRun, 'Cancel this run? Its tmux session will be killed.')}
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
            <CopyText text={attachCommand} />
          </dd>
        </dl>
        {run.initialDispatch && (
          <details>
            <summary>Initial dispatch</summary>
            <pre className="message">{run.initialDispatch}</pre>
          </details>
        )}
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
                  onAttachCommand={onAttachCommand}
                />
              ))}
            </ol>
          )}
        </section>
        <section>
          <h2>Variables</h2>
          <VarsTable vars={run.vars} />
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
