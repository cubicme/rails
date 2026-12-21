// The run's terminal record (`<runDir>/terminal.json`, domain/terminal.ts) with the one lock for it. The owner's view of the terminal
// (access.ts), launch and interactive close share it through TerminalReplacements. A launch saves here where it goes before it opens
// anything, so this is where the run's current session is known, whatever happens to the launch. Once another server took the
// place of a binding, none of them can authorize repair or automatic input there again.

import path from 'node:path';
import { emptyRecord, launchBound, launchPlace, replacementOf, replacementSeen, type TerminalRecord } from '../domain/terminal';
import type { Store, TerminalReplacements } from '../interfaces';
import { createLocks } from '../locks';
import { readJson, writeJsonAtomic } from '../store';

const FILE = 'terminal.json';

export interface TerminalRecords extends TerminalReplacements {
  load(runId: string): Promise<TerminalRecord>;
  /**
   * Decides on the saved record under the lock, and saves what changed with the next record revision. So the revision orders every saved
   * state of the run's record, also across restarts: a view made from a later one has a higher revision.
   */
  decide(runId: string, change: (record: TerminalRecord) => TerminalRecord): Promise<TerminalRecord>;
}

export function createTerminalRecords({ store, now = Date.now }: { store: Pick<Store, 'runDir'>; now?: () => number }): TerminalRecords {
  const withLock = createLocks();
  const fileOf = (runId: string) => path.join(store.runDir(runId), FILE);
  async function read(runId: string) {
    const record = (await readJson<TerminalRecord>(fileOf(runId))) ?? emptyRecord();
    // Older records kept replacement only in the current access state. Carry it forward even if the binding changes.
    if (record.binding && record.access?.state === 'replaced' && !record.replaced) {
      return replacementSeen(record, record.binding, 'another server took the place of the original', Date.parse(record.access.since));
    }
    return record;
  }
  // A dispatch check must wait for an earlier replacement decision to reach disk.
  const load = (runId: string) => withLock(runId, () => read(runId));
  const decide: TerminalRecords['decide'] = (runId, change) => withLock(runId, async () => {
    const before = await read(runId);
    const after = change(before);
    if (after === before) return before;
    const saved = { ...after, revision: (before.revision ?? 0) + 1 };
    await writeJsonAtomic(fileOf(runId), saved);
    return saved;
  });
  return {
    load,
    decide,
    launchPlace: async (runId, own) => launchPlace(await load(runId), own),
    async bindLaunch(runId, terminal, place) {
      let bound = true;
      await decide(runId, (r) => {
        const next = launchBound(r, terminal, place, now());
        bound = next !== undefined;
        return next ?? r;
      });
      return bound;
    },
    replacementReason: async (runId, binding) => replacementOf(await load(runId), binding)?.why,
    async recordReplacement(runId, binding, why) {
      await decide(runId, (r) => replacementSeen(r, binding, why, now()));
    },
  };
}
