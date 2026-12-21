/** Runs `fn` once every earlier holder of `key` is done, and lets the next one in only when it is done. */
export type WithLock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

export interface Lock extends WithLock {
  /**
   * Runs `then` right after the holder of `key` that is inside now is done, before the next one is let in; at once when no one is
   * inside. A holder uses it for what must start without the lock, such as a call to another service.
   */
  afterRelease(key: string, then: () => void): void;
}

export function createLocks(): Lock {
  const locks = new Map<string, Promise<void>>();
  /** What waits for the holder of each key that is inside now. */
  const inside = new Map<string, (() => void)[]>();

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const leaving: (() => void)[] = [];
    // Registered on `prev` before `fn`, so it runs first.
    void prev.then(() => void inside.set(key, leaving));
    const result = prev.then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    // Registered on `tail` before any later holder can be: it runs before the next one is let in.
    void tail.then(() => {
      if (inside.get(key) === leaving) inside.delete(key);
      if (locks.get(key) === tail) locks.delete(key);
      for (const then of leaving.splice(0)) then();
    });
    return result;
  }

  return Object.assign(withLock, {
    afterRelease(key: string, then: () => void): void {
      const leaving = inside.get(key);
      if (leaving) leaving.push(then);
      else then();
    },
  });
}
