import { rm } from 'node:fs/promises';
import path from 'node:path';
import { isQuotaStop } from '../shared/recovery';
import type { Run } from '../shared/types';
import type { Store } from './interfaces';
import { readJson, writeJsonAtomic } from './store';

export const TERMINAL: ReadonlySet<Run['status']> = new Set(['done', 'failed', 'cancelled']);

export type Termination = { kind: 'failure'; reason: string } | { kind: 'cancel'; reason?: string };

export function pendingTermination(run: Run): Termination | undefined {
  if (TERMINAL.has(run.status)) return undefined;
  if (run.resumePoint !== undefined) return { kind: 'failure', reason: run.error ?? 'no reason was saved' };
  if (run.requests.some(isQuotaStop)) return { kind: 'cancel' };
  return undefined;
}

/** If run.json cannot be replaced, journal the decision against its exact prior revision.
 * The next locked operation can stop live siblings even during a prolonged write failure.
 * A successful primary write advances updatedAt, so an old journal can never win. */
export function terminationRecords(store: Store) {
  const file = (id: string) => path.join(store.runDir(id), '.pending-failure.json');
  const restored = new WeakSet<Run>();

  async function restore(run: Run): Promise<Run> {
    if (TERMINAL.has(run.status) || !run.history.some((step) => step.status === 'running')) return run;
    const pending = await readJson<Run>(file(run.id));
    if (!pending || pending.updatedAt !== run.updatedAt) return run;
    if (pending.id !== run.id || pendingTermination(pending)?.kind !== 'failure') {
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
