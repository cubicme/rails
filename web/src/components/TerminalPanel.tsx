import { useState, type FormEvent } from 'react';
import { MAX_RUN_NAME, type TerminalView } from '../../../shared/api';
import type { CloseAction } from '../../../shared/close';
import { api, errorMessage } from '../api';
import { formatDateTime } from '../format';
import { usePoll } from '../hooks/usePoll';
import { CopyText } from './CopyText';
import { ErrorBanner } from './ErrorBanner';

const STATE: Record<TerminalView['state'], string> = {
  none: 'No terminal yet',
  connected: 'Connected',
  disconnected: 'Disconnected',
  replaced: 'Replaced by another server',
  ended: 'Ended',
};

const CLOSE_ACTION: Record<CloseAction, string> = {
  repair: 'Reconnect the terminal; Rails then closes the agent by itself.',
  'exit-by-hand': "Type /exit in the step's terminal.",
  cancel: 'Cancel the run. What the agent did in this turn may be lost.',
};

/**
 * The run's terminal as the server last saw it: how to attach, its name, and why an interactive agent still waits to be closed.
 * What is shown and done here never changes the run.
 */
export function TerminalPanel({ runId }: { runId: string }) {
  const poll = usePoll(() => api.terminal(runId), 3000, [runId]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const view = poll.data?.runId === runId ? poll.data : undefined;

  const act = async (action: () => Promise<TerminalView>) => {
    setBusy(true);
    setError(undefined);
    try {
      poll.setData(await action());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const rename = (e: FormEvent) => {
    e.preventDefault();
    void act(() => api.renameRun(runId, { name })).then(() => setName(''));
  };

  if (!view) return null;
  return (
    <section className="terminal-panel card">
      <h2>Terminal</h2>
      <dl className="facts">
        <dt>Name</dt>
        <dd className="run-name">
          {view.name ? (
            <>
              {view.name.text}
              {!view.name.applied && <span className="muted"> (not shown in the terminal yet{view.name.problem ? `: ${view.name.problem}` : ''})</span>}
            </>
          ) : (
            <span className="muted">-</span>
          )}
        </dd>
        <dt>State</dt>
        <dd className="terminal-state">
          {STATE[view.state]}
          {view.since && <span className="muted"> since {formatDateTime(view.since)}</span>}
          {view.reason && <p className="terminal-reason">{view.reason}</p>}
          {view.state === 'disconnected' && view.nextCheckAt && <p className="muted">Next check {formatDateTime(view.nextCheckAt)}</p>}
        </dd>
        <dt>Attach</dt>
        <dd>{view.attachCommand ? <CopyText text={view.attachCommand} /> : <span className="muted">Only while connected.</span>}</dd>
      </dl>
      {view.actions.includes('reconnect') && (
        <button type="button" disabled={busy} onClick={() => act(() => api.reconnectTerminal(runId))}>
          Reconnect
        </button>
      )}
      <form className="rename" onSubmit={rename}>
        <input aria-label="New name" maxLength={MAX_RUN_NAME} value={name} placeholder="Name this run" onChange={(e) => setName(e.target.value)} />
        <button type="submit" disabled={busy || !name.trim()}>
          Rename
        </button>
      </form>
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      {view.closes.map((c) => (
        <div key={c.attemptId} className="waiting-banner waiting-close">
          <strong>
            Step #{c.index} {c.stepName} finished its turn and still runs.
          </strong>
          {c.reason && <p>{c.reason}</p>}
          <p className="muted">
            Waiting since {formatDateTime(c.since)}
            {c.nextTryAt && `; Rails tries again ${formatDateTime(c.nextTryAt)}`}
          </p>
          <ul>
            {c.actions.map((a) => (
              <li key={a}>{CLOSE_ACTION[a]}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
