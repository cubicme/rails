import { useEffect, useRef } from 'react';
import { composeRequest } from '../domain';
import { NOTE_LIMIT } from './api';
import { canStart, DRAG_TYPE, type DraftStore, type Launch } from './draftStore';
import type { Ready } from './sessionStore';
import { useStore } from './store';

const dragTypes = (e: React.DragEvent): string[] => Array.from(e.dataTransfer?.types ?? []);

/** The right panel: a drop target, the draft and the one Start run button. */
export function DropPanel({ draft: store, session }: { draft: DraftStore; session: Ready | undefined }) {
  const state = useStore(store.store);
  const { draft, replacing } = state;
  const contextField = useRef<HTMLSelectElement>(null);

  // A new draft moves focus to its first field, so a keyboard user can go on at once. Focus is not a command.
  useEffect(() => {
    if (state.staged > 0) contextField.current?.focus();
  }, [state.staged]);

  const startable = canStart(state);
  const submitting = draft?.launch.kind === 'submitting';
  const locked = !draft || submitting || draft.launch.kind === 'started';
  const request = draft && session ? (draft.launch.kind === 'submitting' ? draft.launch.request : composeRequest(session.site, draft.issue.key, draft.note)) : undefined;
  const contexts = state.contexts;
  const workflows = state.workflows;
  const chosenContext = draft && contexts.kind === 'ready' ? contexts.items.find((c) => c.id === draft.contextId) : undefined;
  const tooLong = draft !== null && draft.note.length > NOTE_LIMIT;

  return (
    <aside className="box" aria-labelledby="drop-heading" aria-busy={submitting} data-testid="drop-panel">
      <h2 id="drop-heading">Drop into Rails</h2>
      <div
        className="target"
        data-testid="target"
        onDragOver={(e) => {
          // Always a valid target, so a link dragged from another page is not opened in this tab; only our own data is accepted.
          e.preventDefault();
          e.dataTransfer.dropEffect = dragTypes(e).includes(DRAG_TYPE) ? 'copy' : 'none';
        }}
        onDrop={(e) => {
          e.preventDefault();
          const id = e.dataTransfer.getData(DRAG_TYPE);
          if (id) store.stage(id);
        }}
      >
        {draft ? (
          <>
            <span className="key">{draft.issue.key}</span> <strong data-testid="draft-summary">{draft.issue.summary}</strong>
          </>
        ) : (
          <>
            <strong>Drop a ticket here</strong>
            <p className="hint">Drag a ticket by its handle, or press Send to Rails on a ticket.</p>
          </>
        )}
      </div>

      {state.message && <p role="status">{state.message}</p>}

      {replacing && draft && (
        <div role="group" aria-label="Replace the draft?" data-testid="replace" className="ask">
          <p>
            Replace the draft of {draft.issue.key} with {replacing.key}? The note and choices of {draft.issue.key} are discarded.
          </p>
          <div className="actions">
            <button type="button" onClick={() => store.confirmReplace()}>
              Replace
            </button>
            <button type="button" onClick={() => store.keepDraft()}>
              Keep
            </button>
          </div>
        </div>
      )}

      {draft && (
        <>
          <div className="two">
            <label>
              Context
              <select ref={contextField} value={draft.contextId ?? ''} disabled={locked || contexts.kind !== 'ready'} onChange={(e) => store.setContext(e.target.value || null)}>
                <option value="">{contexts.kind === 'loading' ? 'Loading…' : 'Choose…'}</option>
                {contexts.kind === 'ready' &&
                  contexts.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} — {c.cwd} — {c.personal ? 'personal' : 'work'}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Workflow
              <select value={draft.workflowId ?? ''} disabled={locked || workflows.kind !== 'ready'} onChange={(e) => store.setWorkflow(e.target.value || null)}>
                <option value="">{workflows.kind === 'loading' ? 'Loading…' : 'Choose…'}</option>
                {workflows.kind === 'ready' &&
                  workflows.items.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {contexts.kind === 'failed' && <p role="alert">Rails is offline: the list of contexts could not be loaded.</p>}
          {workflows.kind === 'failed' && <p role="alert">Rails is offline: the list of workflows could not be loaded.</p>}
          <button type="button" disabled={locked} onClick={() => store.reloadLists()}>
            Reload lists
          </button>
          {draft.contextNotice && <p role="status">{draft.contextNotice}</p>}
          {draft.workflowNotice && <p role="status">{draft.workflowNotice}</p>}
          {chosenContext && (
            <p className="hint" data-testid="context-detail">
              Directory {chosenContext.cwd} · {chosenContext.personal ? 'personal' : 'work'}
            </p>
          )}

          <label>
            Extra instructions <span className="hint">(optional)</span>
            <textarea value={draft.note} maxLength={NOTE_LIMIT} disabled={locked} rows={4} onChange={(e) => store.setNote(e.target.value)} />
          </label>
          <p className="hint">
            {draft.note.length} of {NOTE_LIMIT.toLocaleString('en-GB')} characters at most.
          </p>
          {tooLong && <p role="alert">The note is too long for one request.</p>}

          <small id="request-label">Exact request to Rails</small>
          <pre aria-labelledby="request-label" data-testid="request">
            {request}
          </pre>

          <LaunchStatus launch={draft.launch} railsWebUrl={session?.railsWebUrl} onAllowAnother={() => store.allowAnotherStart()} />

          <div className="actions">
            <button type="button" disabled={submitting} onClick={() => store.clear()}>
              Clear
            </button>
            <button type="button" className="primary end" disabled={!startable} onClick={() => store.start()}>
              Start run
            </button>
          </div>
          {!startable && !locked && draft.launch.kind !== 'unconfirmed' && <p className="hint">Choose a context and a workflow, from lists that have loaded, to start.</p>}
        </>
      )}
    </aside>
  );
}

function LaunchStatus({ launch, railsWebUrl, onAllowAnother }: { launch: Launch; railsWebUrl: string | undefined; onAllowAnother: () => void }) {
  if (launch.kind === 'idle') return null;
  return (
    <div role="status" aria-live="polite" data-testid="launch" data-launch={launch.kind}>
      {launch.kind === 'submitting' && <p>Starting the run… Please wait.</p>}
      {launch.kind === 'started' && (
        <p>
          Run started.{' '}
          <a href={launch.runUrl} target="_blank" rel="noopener noreferrer">
            Open run
          </a>
        </p>
      )}
      {launch.kind === 'rejected' && (
        <div role="alert">
          <p>Rails refused this start, so nothing was started: {launch.message}</p>
          {launch.problems.length > 0 && (
            <ul>
              {launch.problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {launch.kind === 'offline' && <p>Rails is offline. Nothing was sent. You can start again.</p>}
      {launch.kind === 'refused' && <p role="alert">The dashboard refused this start. Nothing was sent. Check the draft and try again.</p>}
      {launch.kind === 'unconfirmed' && (
        <div role="alert">
          <p>
            <strong>Start unconfirmed.</strong> Rails may have started this run. The dashboard will not try again by itself. Look in Runs before you start again.
          </p>
          {launch.message && <p>{launch.message}</p>}
          {railsWebUrl && <a href={`${railsWebUrl}/runs`}>Open Runs in Rails</a>}{' '}
          <button type="button" onClick={onAllowAnother}>
            Allow another start
          </button>
        </div>
      )}
    </div>
  );
}
