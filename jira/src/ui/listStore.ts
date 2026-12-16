// The ticket list of the selected view (design D10). Three rules keep it honest:
//  - "Empty" is only `loaded` with no rows and no `stale`. A failure is never an empty queue.
//  - Every load, refresh and load-more belongs to a generation. An answer for an older generation is
//    dropped, so a late answer for an old view never replaces the rows of the current one.
//  - A refresh or a load-more that fails keeps the rows it had.

import type { IssueQuery, Ticket } from '../domain';
import type { Api, Page, Problem, Result } from './api';
import { createStore } from './store';

export type ListState =
  | { kind: 'loading' }
  | { kind: 'failed'; problem: Problem }
  | {
      kind: 'loaded';
      /** The query these rows answer, so the date label follows the rows and not the editor. */
      query: IssueQuery;
      rows: Ticket[];
      /** Absent on the last page. */
      next?: string;
      loadedAt: string;
      refreshing: boolean;
      more: 'idle' | 'loading' | { failed: Problem };
      stale?: Problem;
    };

export type Loaded = Extract<ListState, { kind: 'loaded' }>;

export interface ListDeps {
  api: Api;
  /**
   * The login changed under a running read: the caller reloads the session and then the view, and returns
   * true. It returns false when it is already doing that, and the list then shows the failure itself.
   */
  onAccountChanged: () => boolean;
  now?: () => Date;
}

/** Rows of `added` that are not already in `rows`. */
const appended = (rows: Ticket[], added: Ticket[]): Ticket[] => {
  const seen = new Set(rows.map((t) => t.id));
  return [...rows, ...added.filter((t) => !seen.has(t.id))];
};

export function createListStore({ api, onAccountChanged, now = () => new Date() }: ListDeps) {
  const store = createStore<ListState>({ kind: 'loading' });
  let generation = 0;
  /** The query of the current view, set by `load` and used by `refresh`. */
  let current: IssueQuery | undefined;

  const loaded = (): Loaded | undefined => {
    const s = store.get();
    return s.kind === 'loaded' ? s : undefined;
  };
  const stamp = () => now().toISOString();

  function fresh(query: IssueQuery, result: Result<Page>): void {
    if (!result.ok) {
      if (result.problem.code === 'account_changed' && onAccountChanged()) return;
      return store.set({ kind: 'failed', problem: result.problem });
    }
    store.set({ kind: 'loaded', query, rows: appended([], result.value.items), next: result.value.next, loadedAt: stamp(), refreshing: false, more: 'idle' });
  }

  /** A new view or a changed query: back to `loading`, nothing of the old rows stays. */
  async function load(query: IssueQuery): Promise<void> {
    const g = ++generation;
    current = query;
    store.set({ kind: 'loading' });
    const result = await api.issues(query);
    if (g === generation) fresh(query, result);
  }

  /** The same query again. Keeps the rows while it runs and, if it fails, says the rows are stale. */
  async function refresh(): Promise<void> {
    if (!current) return;
    const s = loaded();
    if (!s) return load(current);
    if (s.refreshing) return;
    const g = ++generation;
    store.set({ ...s, refreshing: true, more: 'idle' });
    const result = await api.issues(s.query);
    if (g !== generation) return;
    const latest = loaded();
    if (!latest) return;
    if (result.ok) return fresh(s.query, result);
    if (result.problem.code === 'account_changed' && onAccountChanged()) return;
    store.set({ ...latest, refreshing: false, stale: result.problem });
  }

  async function loadMore(): Promise<void> {
    const s = loaded();
    if (!s || !s.next || s.refreshing || s.more === 'loading') return;
    const g = generation;
    store.set({ ...s, more: 'loading' });
    const result = await api.more(s.next);
    if (g !== generation) return;
    const latest = loaded();
    if (!latest) return;
    if (result.ok) {
      store.set({ ...latest, rows: appended(latest.rows, result.value.items), next: result.value.next, more: 'idle' });
    } else if (result.problem.code === 'account_changed' && onAccountChanged()) {
      // The session and the view reload from the start.
    } else if (result.problem.code === 'list_expired') {
      // The continuation is gone for good: keep the rows, mark them stale and let Refresh start over.
      store.set({ ...latest, next: undefined, more: 'idle', stale: result.problem });
    } else {
      store.set({ ...latest, more: { failed: result.problem } });
    }
  }

  return { store, load, refresh, loadMore, query: () => current };
}

export type ListStore = ReturnType<typeof createListStore>;
