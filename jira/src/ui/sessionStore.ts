// Who is signed in, and the saved views. The tab holds a copy and replaces it with the whole file every
// write returns. Selecting a view is saved in the background. The other writes (`busy`) are one at a time:
// the editor disables its buttons while a write is `pending` and the tabs while one is `busy`, so an older
// answer can never describe a file newer than the one on screen.

import type { Site } from '../domain';
import type { View, ViewInput, ViewsFile } from '../views';
import type { Api, Problem, Result } from './api';
import { problemText } from './problemText';
import { createStore } from './store';

export type SessionState =
  | { kind: 'loading' }
  | { kind: 'failed'; problem: Problem }
  | { kind: 'ready'; site: Site; account: string; railsWebUrl: string; views: View[]; selectedId: string; pending: number; busy: number; notice?: string };

export type Ready = Extract<SessionState, { kind: 'ready' }>;

export function createSessionStore(api: Api, onAccountChanged: () => void) {
  const store = createStore<SessionState>({ kind: 'loading' });
  let loadGeneration = 0;
  let writeSequence = 0;

  const ready = (): Ready | undefined => {
    const s = store.get();
    return s.kind === 'ready' ? s : undefined;
  };
  const adopt = (s: Ready, file: ViewsFile, extra: Partial<Ready> = {}): Ready => ({ ...s, views: file.views, selectedId: file.selectedId, ...extra });

  /** Reads the login and the views again. A failure keeps what is shown and says why. */
  async function load(): Promise<boolean> {
    const generation = ++loadGeneration;
    const result = await api.session();
    if (generation !== loadGeneration) return false;
    if (!result.ok) {
      const s = ready();
      if (s) store.set({ ...s, notice: problemText(result.problem) });
      else store.set({ kind: 'failed', problem: result.problem });
      return false;
    }
    const { site, account, railsWebUrl, file } = result.value;
    // A notice survives the reload it caused: "your login changed" is the reason the reload happened.
    store.set({ kind: 'ready', site, account, railsWebUrl, views: file.views, selectedId: file.selectedId, pending: 0, busy: 0, notice: ready()?.notice });
    return true;
  }

  /** One write. Only the newest write's answer is adopted: an older answer can describe an older file. */
  async function write(run: (account: string) => Promise<Result<ViewsFile>>, edit: boolean): Promise<Result<ViewsFile>> {
    const before = ready();
    if (!before) return { ok: false, problem: { code: 'invalid', status: 0 } };
    const sequence = ++writeSequence;
    store.set({ ...before, pending: before.pending + 1, busy: before.busy + (edit ? 1 : 0), notice: undefined });
    const result = await run(before.account);
    const now = ready();
    if (!now) return result;
    const counts = { pending: Math.max(0, now.pending - 1), busy: Math.max(0, now.busy - (edit ? 1 : 0)) };
    if (result.ok) {
      store.set(sequence === writeSequence ? adopt(now, result.value, counts) : { ...now, ...counts });
    } else {
      store.set({ ...now, ...counts, notice: problemText(result.problem) });
      if (result.problem.code === 'account_changed') onAccountChanged();
    }
    return result;
  }

  return {
    store,
    load,
    /**
     * Shows the choice now and saves it. The answer is the whole file, which may hold a newer query for the
     * chosen view than the copy shown so far (another tab saved it): the caller waits for it to compare.
     */
    select(id: string): Promise<Result<ViewsFile> | undefined> {
      const s = ready();
      if (!s || s.selectedId === id || !s.views.some((v) => v.id === id)) return Promise.resolve(undefined);
      store.set({ ...s, selectedId: id });
      return write((account) => api.select(account, id), false);
    },
    create: (input: ViewInput) => write((account) => api.createView(account, input), true),
    update: (id: string, input: ViewInput) => write((account) => api.updateView(account, id, input), true),
    remove: (id: string) => write((account) => api.removeView(account, id), true),
    dismissNotice(): void {
      const s = ready();
      if (s?.notice) store.set({ ...s, notice: undefined });
    },
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;
