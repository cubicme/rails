export type Lock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

export function createLocks(): Lock {
  const locks = new Map<string, Promise<void>>();

  return function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const result = prev.then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return result;
  };
}
