// The projects the account can browse, for the view editor's Projects control. Loaded when the editor opens.

import type { Project } from '../domain';
import type { Api, Problem } from './api';
import { createStore } from './store';

export type ProjectsState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed'; problem: Problem } | { kind: 'ready'; items: Project[] };

export function createProjectsStore(api: Api) {
  const store = createStore<ProjectsState>({ kind: 'idle' });
  let generation = 0;
  return {
    store,
    async load(): Promise<void> {
      const g = ++generation;
      store.set({ kind: 'loading' });
      const result = await api.projects();
      if (g !== generation) return;
      store.set(result.ok ? { kind: 'ready', items: result.value } : { kind: 'failed', problem: result.problem });
    },
  };
}

export type ProjectsStore = ReturnType<typeof createProjectsStore>;
