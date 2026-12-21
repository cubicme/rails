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
   * When the caller's reload fails it calls `recoveryFailed()` on this store, so the list never waits for it for good.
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
  /** The generation whose read answered account_changed and is waiting for the caller's session reload. */
  let parkedAt: number | undefined;

  const loaded = (): Loaded | undefined => {
    const s = store.get();
    return s.kind === 'loaded' ? s : undefined;
  };
  const stamp = () => now().toISOString();

  /** The login changed under a read: the caller reloads the session, and the list waits (as `loading` or `refreshing`) for it. */
  function parked(g: number): boolean {
    if (!onAccountChanged()) return false;
    parkedAt = g;
    return true;
  }

  function fresh(query: IssueQuery, result: Result<Page>, g: number): void {
    if (!result.ok) {
      if (result.problem.code === 'account_changed' && parked(g)) return;
      return store.set({ kind: 'failed', problem: result.problem });
    }
    store.set({ kind: 'loaded', query, rows: appended([], result.value.items), next: result.value.next, loadedAt: stamp(), refreshing: false, more: 'idle' });
  }

  /** A new view or a changed query: back to `loading`, nothing of the old rows stays. */
  async function load(query: IssueQuery): Promise<void> {
    const g = ++generation;
    current = query;
    parkedAt = undefined;
    store.set({ kind: 'loading' });
    const result = await api.issues(query);
    if (g === generation) fresh(query, result, g);
  }

  /** The same query again. Keeps the rows while it runs and, if it fails, says the rows are stale. */
  async function refresh(): Promise<void> {
    if (!current) return;
    const s = loaded();
    if (!s) return retry(current);
    if (s.refreshing) return;
    const g = ++generation;
    store.set({ ...s, refreshing: true, more: 'idle' });
    // A list that failed on a changed login is read again only after the session was reloaded: the
    // views on screen belong to the old login.
    if (s.stale?.code === 'account_changed' && parked(g)) return;
    const result = await api.issues(s.query);
    if (g !== generation) return;
    const latest = loaded();
    if (!latest) return;
    if (result.ok) return fresh(s.query, result, g);
    if (result.problem.code === 'account_changed' && parked(g)) return;
    store.set({ ...latest, refreshing: false, stale: result.problem });
  }

  /** Try again on a list that has no rows: after a changed login the session comes first. */
  async function retry(query: IssueQuery): Promise<void> {
    const s = store.get();
    if (s.kind === 'failed' && s.problem.code === 'account_changed') {
      const g = ++generation;
      store.set({ kind: 'loading' });
      if (parked(g)) return;
    }
    return load(query);
  }

  /**
   * The caller's session reload after a changed login did not work. The read it waits for is shown as a
   * failure: `failed` with Try again for a first load, the rows kept and marked stale for a refresh or a load more.
   */
  function recoveryFailed(): void {
    if (parkedAt === undefined || parkedAt !== generation) return;
    parkedAt = undefined;
    const problem: Problem = { code: 'account_changed', status: 409 };
    const s = store.get();
    if (s.kind === 'loading') store.set({ kind: 'failed', problem });
    else if (s.kind === 'loaded' && (s.refreshing || s.more === 'loading')) store.set({ ...s, refreshing: false, more: 'idle', stale: problem });
  }

  async function loadMore(): Promise<void> {
    const s = loaded();
    if (!s || !s.next || s.refreshing || s.more === 'loading') return;
    const g = generation;
    store.set({ ...s, more: 'loading' });
    // After a changed login the continuation belongs to the old login: the session is reloaded first, as for Refresh.
    if (s.stale?.code === 'account_changed' && parked(g)) return;
    const result = await api.more(s.next);
    if (g !== generation) return;
    const latest = loaded();
    if (!latest) return;
    if (result.ok) {
      store.set({ ...latest, rows: appended(latest.rows, result.value.items), next: result.value.next, more: 'idle' });
    } else if (result.problem.code === 'account_changed' && parked(g)) {
      // The session and the view reload from the start. If the session reload fails, `recoveryFailed` ends the loading state.
    } else if (result.problem.code === 'list_expired') {
      // The continuation is gone for good: keep the rows, mark them stale and let Refresh start over.
      store.set({ ...latest, next: undefined, more: 'idle', stale: result.problem });
    } else {
      store.set({ ...latest, more: { failed: result.problem } });
    }
  }

  return { store, load, refresh, loadMore, recoveryFailed, query: () => current };
}

export type ListStore = ReturnType<typeof createListStore>;
