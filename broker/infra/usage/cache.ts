// The usage of every account, read through a per-account cache. A read is reused while it is
// younger than the TTL and no exhausted window in it has reset since; `refresh` reads again.
// Accounts are read in parallel, each under its own timeout, and at most one read per account is
// in flight: a second caller waits for the same one.
// A failed or timed-out read is cached like any other, so a dead source is not hit on every call.

import type { AccountAvailability } from '../../../shared/broker';
import type { Clock, UsageReader, UsageSource } from '../../application/ports';

/** `sources` is keyed by account id, in the order `read` returns the accounts. */
export function createUsageReader(
  sources: Record<string, UsageSource>,
  options: { ttlMs: number; timeoutMs: number; clock: Clock },
): UsageReader {
  const { ttlMs, timeoutMs, clock } = options;
  const accountIds = Object.keys(sources);
  const cached = new Map<string, AccountAvailability>();
  const inFlight = new Map<string, Promise<AccountAvailability>>();

  function young(availability: AccountAvailability, now: number): boolean {
    const fetchedAt = Date.parse(availability.fetchedAt);
    const age = now - fetchedAt;
    const resetSince = availability.windows.some((w) => {
      const reset = w.exhausted && w.resetsAt !== undefined ? Date.parse(w.resetsAt) : Number.NaN;
      return fetchedAt < reset && reset <= now;
    });
    return age >= 0 && age < ttlMs && !resetSince;
  }

  /** Joins the read in flight for the account, or starts one. Never rejects. */
  function readAccount(accountId: string): Promise<AccountAvailability> {
    const running = inFlight.get(accountId);
    if (running) return running;
    const read = readOnce(accountId, sources[accountId]).then((availability) => {
      cached.set(accountId, availability);
      inFlight.delete(accountId);
      return availability;
    });
    inFlight.set(accountId, read);
    return read;
  }

  /**
   * One read under its own timeout. The source gets a signal that aborts at the timeout, and the
   * read stops waiting then even when the source ignores the signal.
   */
  async function readOnce(accountId: string, source: UsageSource): Promise<AccountAvailability> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`usage read timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const usage = await Promise.race([source.fetch(controller.signal), timeout]);
      return {
        accountId,
        fetchedAt: clock.now().toISOString(),
        windows: usage.windows,
        unavailableModels: usage.unavailableModels,
      };
    } catch (err) {
      const error = controller.signal.aborted ? `usage read timed out after ${timeoutMs} ms` : oneLine(err);
      return { accountId, fetchedAt: clock.now().toISOString(), windows: [], unavailableModels: [], error };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async read(readOptions = {}) {
      const now = clock.now().getTime();
      const results = await Promise.all(
        accountIds.map((accountId) => {
          const hit = cached.get(accountId);
          return !readOptions.refresh && hit && young(hit, now) ? hit : readAccount(accountId);
        }),
      );
      // Copies, so a caller can never change what the cache keeps.
      return structuredClone(results);
    },
  };
}

/** The first non-empty line of the error's message. */
function oneLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const line = message.split('\n').map((l) => l.trim()).find((l) => l !== '');
  return line ?? 'usage read failed';
}
