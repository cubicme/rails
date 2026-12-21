// How a decision on a run and the slow work it asks for take turns. A decision is made under the run's lock and is saved there. What
// it asks for is carried out without the lock, so that a broker or a terminal that does not answer holds up nothing else, and
// the result goes into another decision, which loads the run again. There is no policy here, and nothing to restore: what is due is
// always worked out from the saved run, so after a restart it is simply asked for again.

import type { WithLock } from './locks';

/** Made under the run's lock. It loads the run, decides and saves, and returns what is due now. */
export type Decision = () => Promise<Effect[]>;

export interface Effect {
  /** Names the request. While one with this key is under way, another is not started. */
  key: string;
  /** Carries it out, without any lock, and returns the decision on its result. It must not hold on to a run: that one may be old by then. */
  perform(): Promise<Decision>;
}

export interface Effects {
  /**
   * Makes a decision on the run, then carries out what is due and decides on each result, until nothing is due. Resolves when all
   * that it started is done. It does nothing while an earlier call for this run is not past its first decision: calls must not queue
   * up behind a lock that is held for long. What that decision did not see any more, the next call does.
   */
  advance(runId: string, decide: Decision): Promise<void>;
  /** A user command waits for the lock even when a tick is deciding. */
  execute(runId: string, decide: Decision): Promise<void>;
  underWay(key: string): boolean;
}

export function createEffects(withLock: WithLock): Effects {
  const keys = new Set<string>();
  const deciding = new Set<string>();

  /** `done` runs before the lock is let go, so that who gets it next sees that the result is in. */
  async function decide(runId: string, decision: Decision, done: () => void): Promise<void> {
    const due = await withLock(runId, () => decision().finally(done));
    const results = await Promise.allSettled(due.map((effect) => perform(runId, effect)));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function perform(runId: string, effect: Effect): Promise<void> {
    if (keys.has(effect.key)) return;
    keys.add(effect.key);
    const done = () => void keys.delete(effect.key);
    let decision: Decision;
    try {
      decision = await effect.perform();
    } catch (err) {
      done();
      throw err;
    }
    await decide(runId, decision, done);
  }

  return {
    async advance(runId, decision) {
      if (deciding.has(runId)) return;
      deciding.add(runId);
      await decide(runId, decision, () => void deciding.delete(runId));
    },
    execute: (runId, decision) => decide(runId, decision, () => {}),
    underWay: (key) => keys.has(key),
  };
}
