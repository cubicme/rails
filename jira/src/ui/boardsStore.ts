// The boards the account can see, each with whether the dashboard can read it, for the view editor's
// Board choice. Loaded when the editor first opens. A failure is shown as a failure, never as "no boards".

import type { Board } from '../domain';
import type { Api, Problem } from './api';
import { createStore } from './store';

export type BoardsState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed'; problem: Problem } | { kind: 'ready'; items: Board[] };

export function createBoardsStore(api: Api) {
  const store = createStore<BoardsState>({ kind: 'idle' });
  let generation = 0;
  return {
    store,
    async load(): Promise<void> {
      const g = ++generation;
      store.set({ kind: 'loading' });
      const result = await api.boards();
      if (g !== generation) return;
      store.set(result.ok ? { kind: 'ready', items: result.value } : { kind: 'failed', problem: result.problem });
    },
  };
}

export type BoardsStore = ReturnType<typeof createBoardsStore>;
