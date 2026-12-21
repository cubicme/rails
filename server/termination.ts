import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Run } from '../shared/types';
import { endingOf, running, TERMINAL } from './domain/ending';
import type { Store } from './interfaces';
import { readJson, writeJsonAtomic } from './store';

/** If run.json cannot be replaced, journal the decision against its exact prior revision.
 * The next locked operation can stop live siblings even during a prolonged write failure.
 * A successful primary write advances updatedAt, so an old journal can never win. */
export function terminationRecords(store: Store) {
  const file = (id: string) => path.join(store.runDir(id), '.pending-failure.json');
  const restored = new WeakSet<Run>();

  async function restore(run: Run): Promise<Run> {
    if (TERMINAL.has(run.status) || running(run).length === 0) return run;
    const pending = await readJson<Run>(file(run.id));
    if (!pending || pending.updatedAt !== run.updatedAt) return run;
    if (pending.id !== run.id || endingOf(pending)?.kind !== 'failure') {
      throw new Error(`invalid failure record for run ${run.id}`);
    }
    restored.add(pending);
    return pending;
  }

  return {
    async get(id: string) {
      const run = await store.runs.get(id);
      return run && restore(run);
    },
    async list() {
      const runs = await store.runs.list();
      const items = await Promise.all(runs.map((run) => restore(run).catch((err) => {
        console.error(`[engine] skipping run ${run.id} with unreadable failure record:`, err);
        return undefined;
      })));
      return items.filter((run): run is Run => run !== undefined);
    },
    async put(run: Run, updatedAt: string) {
      await store.runs.put({ ...run, updatedAt });
      run.updatedAt = updatedAt;
      if (restored.delete(run)) {
        await rm(file(run.id), { force: true }).catch((err) => console.warn(`[engine] could not remove stale failure record for ${run.id}:`, err));
      }
    },
    async defer(run: Run) {
      await writeJsonAtomic(file(run.id), run);
    },
  };
}
