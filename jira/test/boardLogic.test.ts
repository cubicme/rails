// Unit 9, acceptance 5: the comparison that decides whether a board may be enabled, on synthetic data.
// The expected IDs are written by hand from the table below, never computed by any query:
//
//   id  what it is                                                   member of the board?
//   B1  unassigned, in the board's first column (the backlog)        yes
//   S1  unassigned, in a second mapped status                         yes
//   S2  unassigned, in the same second status as S1, not on the board no  (the other of two issues sharing a status)
//   P1  unassigned, in the board's project, in an unmapped status     no  (project-only)

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNewestFirst, judgeBoard, type Evidence, type Row, type Sort, type SortRead } from '../checks/boardLogic';

const row = (id: string, day: number): Row => ({ id, created: `2026-01-${String(day).padStart(2, '0')}T09:00:00.000Z`, updated: `2026-02-${String(day).padStart(2, '0')}T09:00:00.000Z` });
/** Newest first: S1 (day 5) then B1 (day 3). */
const GOOD = [row('S1', 5), row('B1', 3)];

const read = (sort: Sort, app: Row[] | undefined, over: Partial<SortRead> = {}): SortRead => ({ sort, app, expectedBefore: ['B1', 'S1'], expectedAfter: ['S1', 'B1'], ...over });
const evidence = (app: Row[] | undefined = GOOD, over: Partial<Evidence> = {}): Evidence => ({
  reads: [read('created', app), read('updated', app)],
  inFirstColumn: ['B1'],
  projectWide: ['B1', 'S1', 'S2', 'P1'],
  ...over,
});

test('U09.5 the right set, newest first, with a member outside the backlog and a project-only issue, passes', () => {
  const result = judgeBoard(evidence());
  assert.equal(result.outcome, 'pass');
  assert.deepEqual([result.outsideFirstColumn, result.projectOnly], [1, 2], 'S1 is outside the first column; S2 and P1 are project-only');
  assert.deepEqual(result.perSort.map((f) => [f.sort, f.expected, f.listed, f.missing, f.extra, f.duplicates, f.sameSet, f.ordered]), [
    ['created', 2, 2, 0, 0, 0, true, true],
    ['updated', 2, 2, 0, 0, 0, true, true],
  ]);
});

test('U09.5 a result with the extra second-status issue fails: the board does not hold S2', () => {
  const result = judgeBoard(evidence([row('S2', 6), ...GOOD]));
  assert.equal(result.outcome, 'fail');
  assert.equal(result.reason, 'membership_differs');
  assert.deepEqual(result.perSort.map((f) => [f.missing, f.extra]), [[0, 1], [0, 1]]);
});

test('U09.5 a backlog-only result fails: S1 is a member the backlog does not show', () => {
  const result = judgeBoard(evidence([row('B1', 3)]));
  assert.equal(result.outcome, 'fail');
  assert.equal(result.reason, 'membership_differs');
  assert.deepEqual(result.perSort.map((f) => [f.missing, f.extra]), [[1, 0], [1, 0]]);
});

test('U09.5 the same set in another order passes the membership comparison; the order assertion fails apart from it', () => {
  const reordered = judgeBoard(evidence([row('B1', 3), row('S1', 5)]));
  assert.deepEqual(reordered.perSort.map((f) => [f.sameSet, f.ordered]), [[true, false], [true, false]]);
  assert.deepEqual([reordered.outcome, reordered.reason], ['fail', 'order_wrong']);
  // Only one sort misordered: the sets are equal for both, the order fails for that one alone.
  const one = judgeBoard({ ...evidence(), reads: [read('created', GOOD), read('updated', [row('B1', 3), row('S1', 5)])] });
  assert.deepEqual(one.perSort.map((f) => [f.sort, f.sameSet, f.ordered]), [['created', true, true], ['updated', true, false]]);
  assert.equal(one.outcome, 'fail');
  // Equal dates may come in any order.
  assert.equal(isNewestFirst([row('A', 3), row('B', 3)], 'created'), true);
  assert.equal(isNewestFirst([row('A', 3), row('B', 4)], 'created'), false);
});

test('U09.5 a duplicated ID fails even when the set is right', () => {
  const result = judgeBoard(evidence([row('S1', 5), row('S1', 5), row('B1', 3)]));
  assert.deepEqual([result.outcome, result.reason], ['fail', 'duplicate_ids']);
  assert.equal(result.perSort[0].duplicates, 1);
});

test('U09.5 a missing page or a failed read is inconclusive, never a pass', () => {
  const cases: Array<[string, Evidence, string]> = [
    ['a page of the app list is missing', { ...evidence(), reads: [read('created', undefined), read('updated', undefined)] }, 'app_read_incomplete'],
    ['one sort could not be read', { ...evidence(), reads: [read('created', GOOD), read('updated', undefined)] }, 'app_read_incomplete'],
    ['the cross-check failed before the app read', { ...evidence(), reads: [read('created', GOOD, { expectedBefore: undefined }), read('updated', GOOD)] }, 'cross_check_failed'],
    ['the cross-check failed after the app read', { ...evidence(), reads: [read('created', GOOD), read('updated', GOOD, { expectedAfter: undefined })] }, 'cross_check_failed'],
    ['the first-column read failed', evidence(GOOD, { inFirstColumn: undefined }), 'cross_check_failed'],
    ['the project read failed', evidence(GOOD, { projectWide: undefined }), 'cross_check_failed'],
    ['nothing was read', { ...evidence(), reads: [] }, 'no_read'],
  ];
  for (const [name, e, reason] of cases) {
    const result = judgeBoard(e);
    assert.deepEqual([result.outcome, result.reason], ['inconclusive', reason], name);
  }
});

test('U09.5 no member outside the backlog, or no project-only issue, is inconclusive even when the sets are equal', () => {
  const noOutside = judgeBoard({ ...evidence([row('B1', 3)]), reads: [read('created', [row('B1', 3)], { expectedBefore: ['B1'], expectedAfter: ['B1'] }), read('updated', [row('B1', 3)], { expectedBefore: ['B1'], expectedAfter: ['B1'] })] });
  assert.deepEqual([noOutside.outcome, noOutside.reason, noOutside.outsideFirstColumn], ['inconclusive', 'no_member_outside_first_column', 0]);
  const noProjectOnly = judgeBoard(evidence(GOOD, { projectWide: ['B1', 'S1'] }));
  assert.deepEqual([noProjectOnly.outcome, noProjectOnly.reason, noProjectOnly.projectOnly], ['inconclusive', 'no_project_only_issue', 0]);
});

test('U09.5 a wrong list is a failure even when a witness is missing, and drift is inconclusive even when the sets differ', () => {
  const wrongNoWitness = judgeBoard(evidence([row('S2', 6), ...GOOD], { projectWide: ['B1', 'S1'] }));
  assert.equal(wrongNoWitness.outcome, 'fail');
  const drift = judgeBoard({ ...evidence([row('S2', 6), ...GOOD]), reads: [read('created', [row('S2', 6), ...GOOD], { expectedAfter: ['B1', 'S1', 'S3'] }), read('updated', GOOD)] });
  assert.deepEqual([drift.outcome, drift.reason], ['inconclusive', 'jira_changed_between_reads']);
});

test('U09.5 the sorts must agree on the cross-check set: two different sets are inconclusive', () => {
  const result = judgeBoard({ ...evidence(), reads: [read('created', GOOD), read('updated', GOOD, { expectedBefore: ['B1', 'S1', 'S3'], expectedAfter: ['B1', 'S1', 'S3'] })] });
  assert.deepEqual([result.outcome, result.reason], ['inconclusive', 'jira_changed_between_reads']);
});
