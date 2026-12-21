import { useState, type FormEvent } from 'react';
import { MAX_RUN_NAME, type TerminalView } from '../../../shared/api';
import { api, errorMessage } from '../api';
import type { Poll } from '../hooks/usePoll';

interface Props {
  runId: string;
  /** Shown while the run has no name of its own. */
  workflowName: string;
  /** The run's terminal view, polled by the page apart from the run. */
  terminal: Poll<TerminalView>;
}

/**
 * The run's name in the page header, edited in place. The server keeps it at once, also while the terminal cannot be reached, and says
 * when the terminal does not show it yet. What is typed is the owner's until it is saved: no poll and no refusal replaces it.
 */
export function RunName({ runId, workflowName, terminal }: Props) {
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const view = terminal.data?.runId === runId ? terminal.data : undefined;
  const name = view?.name;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (draft === undefined) return;
    const sent = draft;
    setBusy(true);
    setError(undefined);
    try {
      terminal.setData(await api.renameRun(runId, { name: sent }));
      // Text typed while it was sent stays to be saved.
      setDraft((now) => (now === sent ? undefined : now));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (draft !== undefined) {
    return (
      <form className="run-name-edit" onSubmit={save}>
        <input aria-label="Run name" autoFocus maxLength={MAX_RUN_NAME} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="small" disabled={busy || !draft.trim()}>
          {busy ? 'Saving...' : 'Save'}
        </button>
        <button type="button" className="small" disabled={busy} onClick={() => { setDraft(undefined); setError(undefined); }}>
          Not now
        </button>
        {error && (
          <span className="warn-text rename-error" role="alert">
            Not renamed: {error}
          </span>
        )}
      </form>
    );
  }
  return (
    <>
      <h1>{name?.text ?? workflowName}</h1>
      {name && <span className="muted">{workflowName}</span>}
      {name && !name.applied && (
        <span className="badge warn run-name-pending" title={name.problem}>
          saved; not in the terminal yet{name.problem ? `: ${name.problem}` : ''}
        </span>
      )}
      <button type="button" className="small" onClick={() => setDraft(name?.text ?? '')}>
        Rename
      </button>
    </>
  );
}
