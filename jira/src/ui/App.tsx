import { useMemo, useState } from 'react';
import type { Dashboard } from './dashboard';
import { DropPanel } from './DropPanel';
import { DRAG_TYPE } from './draftStore';
import { Header } from './Header';
import { problemText } from './problemText';
import { useSelected, useStore } from './store';
import { TicketList } from './TicketList';
import { ViewEditor } from './ViewEditor';
import { ViewTabs } from './ViewTabs';

/** One document, two panels: the tickets on the left, the drop zone on the right. */
export function App({ dashboard }: { dashboard: Dashboard }) {
  const session = useStore(dashboard.session.store);
  const [editing, setEditing] = useState(false);
  const runs = useSelected(dashboard.draft.store, (d) => d.started);
  const actions = useMemo(() => ({ stage: (id: string) => dashboard.draft.stage(id), dragType: DRAG_TYPE }), [dashboard]);
  const view = session.kind === 'ready' ? session.views.find((v) => v.id === session.selectedId) : undefined;

  const edit = () => {
    setEditing(true);
    const projects = dashboard.projects.store.get();
    if (projects.kind === 'idle' || projects.kind === 'failed') void dashboard.projects.load();
    const boards = dashboard.boards.store.get();
    if (boards.kind === 'idle' || boards.kind === 'failed') void dashboard.boards.load();
  };

  return (
    <>
      <Header session={dashboard.session} />
      <main className="grid">
        <section aria-labelledby="tickets-heading">
          <div className="row">
            <h1 id="tickets-heading">Jira tickets</h1>
            {view && (
              <button type="button" aria-expanded={editing} aria-controls="view-editor" onClick={editing ? () => setEditing(false) : edit}>
                Edit view
              </button>
            )}
          </div>
          {session.kind === 'loading' && (
            <p role="status" data-state="session-loading">
              Loading your views…
            </p>
          )}
          {session.kind === 'failed' && (
            <div role="alert" data-state={`session-${session.problem.code}`}>
              <p>{problemText(session.problem)}</p>
              <button type="button" onClick={() => void dashboard.enter()}>
                Try again
              </button>
            </div>
          )}
          {session.kind === 'ready' && view && (
            <>
              <ViewTabs session={session} onSelect={(id) => dashboard.selectView(id)} />
              {session.notice && (
                <p role="status" data-testid="notice">
                  {session.notice}
                </p>
              )}
              {editing && (
                <div id="view-editor">
                  <ViewEditor key={`${view.id}|${view.name}|${JSON.stringify(view.query)}`} dashboard={dashboard} session={session} view={view} onClose={() => setEditing(false)} />
                </div>
              )}
              <TicketList list={dashboard.list} site={session.site} actions={actions} runs={runs} />
            </>
          )}
        </section>
        <DropPanel draft={dashboard.draft} session={session.kind === 'ready' ? session : undefined} />
      </main>
    </>
  );
}
