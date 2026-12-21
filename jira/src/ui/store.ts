// The smallest store React can read with `useSyncExternalStore`. A command reads `get()` at the moment it
// runs, never a copy from an earlier render, so two clicks in one tick see the same current state.

import { useSyncExternalStore } from 'react';

export interface Store<T> {
  get(): T;
  set(next: T): void;
  update(change: (current: T) => T): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  const store: Store<T> = {
    get: () => state,
    set(next) {
      if (Object.is(next, state)) return;
      state = next;
      for (const listener of [...listeners]) listener();
    },
    update: (change) => store.set(change(state)),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return store;
}

export const useStore = <T,>(store: Store<T>): T => useSyncExternalStore(store.subscribe, store.get, store.get);

/** Reads one part of a store. The component renders again only when that part is a different value. */
export const useSelected = <T, S>(store: Store<T>, select: (state: T) => S): S => useSyncExternalStore(store.subscribe, () => select(store.get()), () => select(store.get()));
