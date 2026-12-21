import { useState } from 'react';
import type { TerminalView, WaitingClose } from '../../../shared/api';
import type { CloseAction } from '../../../shared/close';
import { api, errorMessage } from '../api';
import { formatDateTime } from '../format';
import type { Poll } from '../hooks/usePoll';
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

/** R7: what is left when the agent's own server was replaced. Only a terminal attached before that reaches the original agent. */
const REPLACED_CLOSE =
  'If a terminal of yours is still attached to this agent since before its server was replaced, type /exit there: that is the original agent, and Rails then takes its real end. Do not attach again to type it: a new attach reaches the other server.';

/** R7 without proof: the step's own terminal is not known, and a terminal of the run was replaced. */
const MAYBE_REPLACED_CLOSE =
  'Rails cannot tell which terminal this agent was started in, and another server took the place of a terminal of this run, which may be this one. If a terminal of yours is still attached to this agent since before that, type /exit there: Rails then takes its real end. Do not attach again or reconnect to type it: that may reach the other server.';

/**
 * The run's terminal as the server last saw it: how to attach, and why an interactive agent still waits to be closed. The page polls it
 * apart from the run, so that a terminal that cannot be read hides nothing else. What is shown and done here never changes the run.
 */
export function TerminalPanel({ runId, poll }: { runId: string; poll: Poll<TerminalView> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const view = poll.data?.runId === runId ? poll.data : undefined;

  const reconnect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      poll.setData(await api.reconnectTerminal(runId));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!view) {
    return poll.error ? (
      <section className="terminal-panel card">
        <h2>Terminal</h2>
        <p className="muted" role="status">
          Rails cannot show the terminal now: {poll.error}. The run goes on; this is tried again by itself.
        </p>
      </section>
    ) : null;
  }
  return (
    <section className="terminal-panel card">
      <h2>Terminal</h2>
      <dl className="facts">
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
        <button type="button" disabled={busy} onClick={reconnect}>
          Reconnect
        </button>
      )}
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      {poll.error && <p className="muted">Refresh failed: {poll.error}. Shown is what was seen last.</p>}
      {view.closes.map((c) => (
        <WaitingCloseNotice key={c.attemptId} close={c} />
      ))}
    </section>
  );
}

function WaitingCloseNotice({ close: c }: { close: WaitingClose }) {
  return (
    <div className="waiting-banner waiting-close">
      <strong>
        Step #{c.index} {c.stepName} finished its turn and still runs.
      </strong>
      {c.reason && <p>{c.reason}</p>}
      <p className="muted">
        Waiting since {formatDateTime(c.since)}
        {c.nextTryAt && `; Rails tries again ${formatDateTime(c.nextTryAt)}`}
      </p>
      {c.replaced && <p>{REPLACED_CLOSE}</p>}
      {c.mayBeReplaced && <p>{MAYBE_REPLACED_CLOSE}</p>}
      {c.messageSaved && <p className="close-message-saved">The agent&apos;s message of this turn is saved.</p>}
      <ul>
        {c.actions.map((a) => (
          <li key={a}>{CLOSE_ACTION[a]}</li>
        ))}
      </ul>
      <p className="muted">The step ends, and its turn counts, only when the agent really exits. Rails never takes this wait for success.</p>
    </div>
  );
}
