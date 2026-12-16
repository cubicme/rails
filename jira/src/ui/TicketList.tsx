import { memo } from 'react';
import { browseUrl, type Site, type Ticket } from '../domain';
import { formatDate, formatTime } from './format';
import type { ListStore, Loaded } from './listStore';
import { problemText } from './problemText';
import { useStore } from './store';

/** What a row needs from the drop zone. Without it a row has no drag handle and no button. */
export interface RowActions {
  stage(issueId: string): void;
  /** The MIME type of the private drag data. */
  dragType: string;
}

/** Runs started in this session, by issue ID: the cards show a link to each. */
export type StartedRuns = Readonly<Record<string, { runUrl: string }>>;

/** The rows of the selected view and the state of the read behind them. Ticket text is only ever text. */
export const TicketList = memo(function TicketList({ list, site, actions, runs }: { list: ListStore; site: Site; actions?: RowActions; runs?: StartedRuns }) {
  const state = useStore(list.store);

  if (state.kind === 'loading') {
    return (
      <p role="status" data-state="loading">
        Loading tickets…
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <div role="alert" data-state={`failed-${state.problem.code}`}>
        <p>{problemText(state.problem)}</p>
        <button type="button" onClick={() => void list.refresh()}>
          Try again
        </button>
      </div>
    );
  }
  return <Rows list={list} state={state} site={site} actions={actions} runs={runs} />;
});

function Rows({ list, state, site, actions, runs }: { list: ListStore; state: Loaded; site: Site; actions?: RowActions; runs?: StartedRuns }) {
  const dateLabel = state.query.sort === 'created' ? 'Created' : 'Updated';
  const dateOf = (t: Ticket) => (state.query.sort === 'created' ? t.created : t.updated);
  return (
    <div data-state={state.rows.length === 0 && !state.stale ? 'empty' : 'loaded'}>
      <div className="listbar">
        <span aria-live="polite" data-testid="count">
          {state.rows.length} {state.rows.length === 1 ? 'ticket' : 'tickets'} · loaded {formatTime(state.loadedAt)}
        </span>
        <button type="button" disabled={state.refreshing} onClick={() => void list.refresh()}>
          {state.refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      {state.query.hideFinished && <p className="hint">Finished tickets are hidden.</p>}
      {state.stale && (
        <p role="status" data-state="stale">
          These tickets may be out of date. {problemText(state.stale)}
        </p>
      )}
      {state.rows.length === 0 && !state.stale && <p data-testid="empty">No tickets match this view.</p>}
      <ul className="rows">
        {state.rows.map((t) => {
          const run = runs?.[t.id]?.runUrl;
          const date = dateOf(t);
          return (
            <li key={t.id} data-issue-id={t.id}>
              <span
                className="grip"
                aria-hidden="true"
                draggable={actions !== undefined}
                onDragStart={(e) => {
                  if (!actions) return;
                  e.dataTransfer.setData(actions.dragType, t.id);
                  e.dataTransfer.effectAllowed = 'copy';
                  const row = e.currentTarget.closest('li');
                  if (row) e.dataTransfer.setDragImage?.(row, 12, 12);
                }}
              />
              <div className="body">
                <div className="meta">
                  <a className="key" href={browseUrl(site, t.key)} target="_blank" rel="noopener noreferrer">
                    {t.key}
                  </a>
                  <span className="badge">{t.status}</span>
                  <time dateTime={date} title={date}>
                    {dateLabel} {formatDate(date)}
                  </time>
                </div>
                <div className="summary">{t.summary}</div>
                {run && (
                  <a className="runlink" href={run} target="_blank" rel="noopener noreferrer">
                    Run started · Open run
                  </a>
                )}
              </div>
              {actions && (
                <button type="button" className="send" aria-label={`Send to Rails: ${t.key}`} onClick={() => actions.stage(t.id)}>
                  Send to Rails
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {state.more !== 'idle' && state.more !== 'loading' && <p role="alert">Could not load more. {problemText(state.more.failed)}</p>}
      {state.next && (
        <button type="button" disabled={state.more === 'loading' || state.refreshing} onClick={() => void list.loadMore()}>
          {state.more === 'loading' ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
}
