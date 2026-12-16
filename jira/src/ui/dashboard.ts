// The tab's state, wired together: the session (login and saved views), the ticket list of the selected
// view, and the projects for the editor. This is the only place that knows which store follows which:
//  - the list always loads the STORED query of the selected view, never what the editor shows;
//  - a changed login reloads the session first and then the selected view.

import type { IssueQuery } from '../domain';
import type { ViewInput, ViewsFile } from '../views';
import type { Api, Result } from './api';
import { createBoardsStore } from './boardsStore';
import { createDraftStore } from './draftStore';
import { createListStore } from './listStore';
import { createProjectsStore } from './projectsStore';
import { createSessionStore } from './sessionStore';

export interface DashboardDeps {
  api: Api;
  now?: () => Date;
  newLaunchId?: () => string;
}

export function createDashboard({ api, now, newLaunchId }: DashboardDeps) {
  let recovering = false;
  /** Reloads the session and then the view. False when one is already running. */
  const recover = (): boolean => {
    if (recovering) return false;
    recovering = true;
    void (async () => {
      try {
        if (await session.load()) await syncList(true);
        else list.recoveryFailed();
      } finally {
        recovering = false;
      }
    })();
    return true;
  };

  const session = createSessionStore(api, () => void recover());
  const list = createListStore({ api, onAccountChanged: recover, now });
  const projects = createProjectsStore(api);
  const boards = createBoardsStore(api);
  // The draft is its own store: a refresh or a view change never touches it. It stages only IDs of the rows on screen.
  const draft = createDraftStore({
    api,
    newLaunchId,
    findIssue(id) {
      const s = list.store.get();
      return s.kind === 'loaded' ? s.rows.find((t) => t.id === id) : undefined;
    },
    site() {
      const s = session.store.get();
      return s.kind === 'ready' ? s.site : undefined;
    },
  });

  const viewById = (id: string) => {
    const s = session.store.get();
    return s.kind === 'ready' ? s.views.find((v) => v.id === id) : undefined;
  };
  const selected = () => {
    const s = session.store.get();
    return s.kind === 'ready' ? viewById(s.selectedId) : undefined;
  };
  const missing = (): Promise<Result<ViewsFile>> => Promise.resolve({ ok: false, problem: { code: 'view_not_found', status: 0 } });

  /** Loads the selected view's stored query when it is not the one on screen (or always, when forced). */
  async function syncList(force = false): Promise<void> {
    const query = selected()?.query;
    if (!query) return;
    const shown = list.query();
    if (!force && shown && JSON.stringify(shown) === JSON.stringify(query)) return;
    await list.load(query);
  }

  const afterWrite = async (result: Result<ViewsFile>): Promise<Result<ViewsFile>> => {
    if (result.ok) await syncList();
    return result;
  };

  return {
    session,
    list,
    projects,
    boards,
    draft,
    /** On entry: the session, then the selected view. */
    async enter(): Promise<void> {
      if (await session.load()) await syncList();
    },
    /**
     * Shows the chosen view's rows now, from the copy of the file on screen. The save's answer is the whole
     * file: if another tab changed this view's query, the list is loaded again for the query now stored.
     * A running account recovery reloads the session and the list itself, so it is left alone.
     */
    selectView(id: string): void {
      const answer = session.select(id);
      void syncList();
      void answer.then((result) => {
        if (result?.ok && !recovering) return syncList();
      });
    },
    saveChanges(id: string, query: IssueQuery): Promise<Result<ViewsFile>> {
      const view = viewById(id);
      return view ? session.update(id, { name: view.name, query }).then(afterWrite) : missing();
    },
    rename(id: string, name: string): Promise<Result<ViewsFile>> {
      const view = viewById(id);
      return view ? session.update(id, { name, query: view.query }).then(afterWrite) : missing();
    },
    /** Saves a new view and selects it, so the list shows what was just saved. */
    async saveAsNew(input: ViewInput): Promise<Result<ViewsFile>> {
      const s = session.store.get();
      const known = new Set(s.kind === 'ready' ? s.views.map((v) => v.id) : []);
      const result = await session.create(input);
      if (!result.ok) return result;
      const created = result.value.views.find((v) => !known.has(v.id));
      if (created) session.select(created.id);
      return afterWrite(result);
    },
    remove: (id: string) => session.remove(id).then(afterWrite),
  };
}

export type Dashboard = ReturnType<typeof createDashboard>;
