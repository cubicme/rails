import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Run } from '../shared/types';
import { endingOf, running, TERMINAL } from './domain/ending';
import type { Store } from './interfaces';
import { indexRun, listRunIndex, type RunIndex } from './runIndex';
import { readJson, writeJsonAtomic } from './store';

/** If run.json cannot be replaced, journal the decision against its exact prior revision.
 * The next locked operation can stop live siblings even during a prolonged write failure.
 * A successful primary write advances updatedAt, so an old journal can never win. */
export function terminationRecords(store: Store) {
  const file = (id: string) => path.join(store.runDir(id), '.pending-failure.json');
  const restored = new WeakSet<Run>();

  async function restore(run: Pick<Run, 'id' | 'updatedAt'>): Promise<Run | undefined> {
    const pending = await readJson<Run>(file(run.id));
    if (!pending || pending.updatedAt !== run.updatedAt) return undefined;
    if (pending.id !== run.id || endingOf(pending)?.kind !== 'failure') {
      throw new Error(`invalid failure record for run ${run.id}`);
    }
    restored.add(pending);
    return pending;
  }

  return {
    async get(id: string) {
      const run = await store.runs.get(id);
      if (!run || TERMINAL.has(run.status) || running(run).length === 0) return run;
      return (await restore(run)) ?? run;
    },
    async list() {
      const runs = await listRunIndex(store.runs);
      // The failure journal can change without a write to run.json.
      const items = await Promise.all(runs.map(async (run) => {
        if (TERMINAL.has(run.status) || !run.hasRunning) return run;
        try {
          const pending = await restore(run);
          return pending ? indexRun(pending) : run;
        } catch (err) {
          console.error(`[engine] skipping run ${run.id} with unreadable failure record:`, err);
          return undefined;
        }
      }));
      return items.filter((run): run is RunIndex => run !== undefined);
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
