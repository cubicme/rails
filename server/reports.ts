// What Rails tells the broker about an assignment. Nothing waits for a report, and one that fails is not sent again. The broker
// keeps the report that arrives last, so reports for one assignment are sent one after the other, in the order they were decided in:
// else a runner's hand-back that is slow on its way would replace how its attempt ended.

import type { AttemptReport } from '../shared/broker';
import type { BrokerClient } from './interfaces';

/** Calls `go` when a report may leave: at once, or once the decision that made it has let go of its run (Lock.afterRelease). */
export type Departure = (go: () => void) => void;

const atOnce: Departure = (go) => go();

export interface Reports {
  /**
   * Sends `report` once the earlier ones for the same assignment are done, and not before `departure` lets it go. Its place among the
   * assignment's reports is taken now. `about` names it in the log.
   */
  send(assignmentId: string, report: AttemptReport, about: string, departure?: Departure): void;
}

/**
 * Whether the broker knows the assignment. A record migrated from before the broker
 * (server/migrations.ts, legacyRunner) carries assignmentId 'legacy'; '' is treated the same.
 * Reporting either would only get a 404.
 */
function isReportable(assignmentId: string): boolean {
  return assignmentId !== '' && assignmentId !== 'legacy';
}

export function createReports(broker: Pick<BrokerClient, 'report'>): Reports {
  /** The last report of each assignment that has one under way. The client gives up on each in bounded time. */
  const latest = new Map<string, Promise<void>>();

  return {
    send(assignmentId, report, about, departure = atOnce) {
      if (!isReportable(assignmentId)) return;
      // The client never throws; a rejection is logged all the same, and the next report goes out.
      const deliver = () => {
        let call: Promise<void>;
        try {
          call = broker.report(assignmentId, report);
        } catch (err) {
          call = Promise.reject(err);
        }
        return call.catch((err: unknown) => {
          console.error(`[engine] ${about} failed:`, err);
        });
      };
      const earlier = latest.get(assignmentId);
      // The first of an assignment starts in `go` itself, so with nothing else in between.
      const sent = new Promise<void>((done) => {
        departure(() => void (earlier ? earlier.then(deliver) : deliver()).then(done));
      });
      latest.set(assignmentId, sent);
      void sent.then(() => {
        if (latest.get(assignmentId) === sent) latest.delete(assignmentId);
      });
    },
  };
}
