// The comparison that decides whether a board may be enabled (design D5), kept apart from the process
// work so tests can run it on synthetic data written by hand.
//
// Two lists are compared as complete sets of issue IDs: what the dashboard listed for the board (Jira's own
// board list, read over REST) and what a second computation of the documented rule lists through twg.
// A pass needs more than equal sets. It needs proof that the check could tell a wrong list from a right one:
//  - at least one member that a backlog-only reading would miss (a member outside the board's first column),
//  - at least one issue that belongs to the board's project but not to the board (project-only).
// Missing proof, a failed or incomplete read, or Jira changing between reads is `inconclusive`, never a pass.

export type Outcome = 'pass' | 'fail' | 'inconclusive';
export type Sort = 'created' | 'updated';

/** One issue the dashboard listed. The dates are ISO instants. */
export interface Row {
  id: string;
  created: string;
  updated: string;
}

export interface SortRead {
  sort: Sort;
  /** Every row of every page, in the order listed; undefined when a page was missing or a read failed. */
  app: Row[] | undefined;
  /** The cross-check set read just before the dashboard was read and just after; undefined when a read failed. */
  expectedBefore: string[] | undefined;
  expectedAfter: string[] | undefined;
}

export interface Evidence {
  reads: SortRead[];
  /** Unassigned, unfinished issues of the board's filter in the statuses of its first column. */
  inFirstColumn: string[] | undefined;
  /** Unassigned, unfinished issues of the board's project, whatever the board. */
  projectWide: string[] | undefined;
}

export interface SortFacts {
  sort: Sort;
  expected: number;
  listed: number;
  missing: number;
  extra: number;
  duplicates: number;
  /** Membership equal, as sets. */
  sameSet: boolean;
  /** Newest first by the sorted date. Judged apart from the set. */
  ordered: boolean;
}

export interface Judgement {
  outcome: Outcome;
  /** A fixed token naming what decided it. */
  reason: string;
  perSort: SortFacts[];
  outsideFirstColumn: number;
  projectOnly: number;
}

const ids = (list: readonly string[]) => new Set(list);
const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

/** Newest first by the date the view sorts on. Equal dates may come in any order. */
export function isNewestFirst(rows: readonly Row[], sort: Sort): boolean {
  return rows.every((row, i) => i === 0 || Date.parse(rows[i - 1][sort]) >= Date.parse(row[sort]));
}

/** A verdict that could not be reached, with no facts. */
export const inconclusive = (reason: string, extra: Partial<Judgement> = {}): Judgement => ({ outcome: 'inconclusive', reason, perSort: [], outsideFirstColumn: 0, projectOnly: 0, ...extra });

export function judgeBoard(evidence: Evidence): Judgement {

  if (evidence.reads.length === 0) return inconclusive('no_read');
  if (evidence.reads.some((r) => r.app === undefined)) return inconclusive('app_read_incomplete');
  if (evidence.reads.some((r) => r.expectedBefore === undefined || r.expectedAfter === undefined)) return inconclusive('cross_check_failed');
  if (evidence.inFirstColumn === undefined || evidence.projectWide === undefined) return inconclusive('cross_check_failed');

  // Jira changed under the check: the two cross-check reads around the dashboard's read disagree.
  for (const r of evidence.reads) if (!same(ids(r.expectedBefore!), ids(r.expectedAfter!))) return inconclusive('jira_changed_between_reads');

  const perSort: SortFacts[] = evidence.reads.map((r) => {
    const expected = ids(r.expectedBefore!);
    const listed = r.app!.map((row) => row.id);
    const got = ids(listed);
    return {
      sort: r.sort,
      expected: expected.size,
      listed: listed.length,
      missing: [...expected].filter((id) => !got.has(id)).length,
      extra: [...got].filter((id) => !expected.has(id)).length,
      duplicates: listed.length - got.size,
      sameSet: same(expected, got),
      ordered: isNewestFirst(r.app!, r.sort),
    };
  });

  // The cross-check set is the same for both sorts: it must be, or the check itself is unstable.
  const first = ids(evidence.reads[0].expectedBefore!);
  if (evidence.reads.some((r) => !same(ids(r.expectedBefore!), first))) return inconclusive('jira_changed_between_reads', { perSort });

  const firstColumn = ids(evidence.inFirstColumn);
  const outsideFirstColumn = [...first].filter((id) => !firstColumn.has(id)).length;
  const projectOnly = [...ids(evidence.projectWide)].filter((id) => !first.has(id)).length;
  const facts = { perSort, outsideFirstColumn, projectOnly };

  // A wrong list is a failure whatever else is missing.
  if (perSort.some((f) => !f.sameSet)) return { outcome: 'fail', reason: 'membership_differs', ...facts };
  if (perSort.some((f) => f.duplicates > 0)) return { outcome: 'fail', reason: 'duplicate_ids', ...facts };
  if (outsideFirstColumn === 0) return { outcome: 'inconclusive', reason: 'no_member_outside_first_column', ...facts };
  if (projectOnly === 0) return { outcome: 'inconclusive', reason: 'no_project_only_issue', ...facts };
  if (perSort.some((f) => !f.ordered)) return { outcome: 'fail', reason: 'order_wrong', ...facts };
  return { outcome: 'pass', reason: 'sets_equal_with_witnesses', ...facts };
}
