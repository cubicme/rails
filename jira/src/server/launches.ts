// The table of launches (design D9). A launchId maps to the promise of its outcome, so a second request
// with the same ID gets the first outcome and Rails is never sent the run twice. An outcome that is not
// certain stays in the table too: nothing here retries.

import type { Outcome, StartInput } from '../domain';

export interface Launches {
  /** Start the launch once. `conflict` means the ID was used for a different request: nothing was sent. */
  run(launchId: string, input: StartInput): Promise<Outcome | 'conflict'>;
}

const MAX_ENTRIES = 100;

export function createLaunches(start: (input: StartInput) => Promise<Outcome>): Launches {
  interface Entry {
    fingerprint: string;
    outcome: Promise<Outcome>;
    settled: boolean;
  }
  // A Map keeps insertion order, so the first settled entry found is the oldest.
  const table = new Map<string, Entry>();

  return {
    run(launchId, input) {
      const fingerprint = JSON.stringify([input.contextId, input.workflowId, input.request]);
      const known = table.get(launchId);
      if (known) return Promise.resolve(known.fingerprint === fingerprint ? known.outcome : 'conflict');

      // An unexpected throw says nothing about whether Rails got the request, so it is not certain.
      const entry: Entry = {
        fingerprint,
        outcome: new Promise<Outcome>((resolve) => resolve(start(input))).catch((): Outcome => ({ kind: 'unconfirmed' })),
        settled: false,
      };
      void entry.outcome.then(() => (entry.settled = true));
      table.set(launchId, entry);
      for (const [id, old] of table) {
        if (table.size <= MAX_ENTRIES) break;
        if (old.settled) table.delete(id);
      }
      return entry.outcome;
    },
  };
}
