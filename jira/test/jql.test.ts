import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueQuery, ProjectKey } from '../src/domain';
import { toJql } from '../src/server/jql';

const keys = (...k: string[]) => k as ProjectKey[];
const HIDE = 'statusCategory != Done AND resolution IS EMPTY';

test('U01.1 the three default views compose exactly the documented query text', () => {
  const base = { hideFinished: true } as const;
  assert.equal(
    toJql({ ...base, scope: { kind: 'projects', keys: keys('UMP') }, relationship: 'creator', sort: 'created' }),
    'project = "UMP" AND creator = currentUser() AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC',
  );
  assert.equal(
    toJql({ ...base, scope: { kind: 'all' }, relationship: 'creator', sort: 'created' }),
    'creator = currentUser() AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC',
  );
  assert.equal(
    toJql({ ...base, scope: { kind: 'projects', keys: keys('UMP', 'AJNOW') }, relationship: 'assignee', sort: 'updated' }),
    'project IN ("UMP", "AJNOW") AND assignee = currentUser() AND statusCategory != Done AND resolution IS EMPTY ORDER BY updated DESC, key DESC',
  );
});

test('U01.1 hide finished off removes both conditions, and only that', () => {
  const query: IssueQuery = { scope: { kind: 'projects', keys: keys('UMP') }, relationship: 'creator', sort: 'created', hideFinished: false };
  const off = toJql(query);
  assert.equal(off, 'project = "UMP" AND creator = currentUser() ORDER BY created DESC, key DESC');
  assert.ok(!off.includes('statusCategory') && !off.includes('resolution'));
  assert.ok(toJql({ ...query, hideFinished: true }).includes(HIDE));
});

test('U01.1 relationship and sort each pick their own text', () => {
  const q = (relationship: IssueQuery['relationship'], sort: IssueQuery['sort']): IssueQuery => ({ scope: { kind: 'all' }, relationship, sort, hideFinished: false });
  assert.equal(toJql(q('assignee', 'created')), 'assignee = currentUser() ORDER BY created DESC, key DESC');
  assert.equal(toJql(q('unassigned', 'updated')), 'assignee IS EMPTY ORDER BY updated DESC, key DESC');
  assert.equal(toJql(q('creator', 'updated')), 'creator = currentUser() ORDER BY updated DESC, key DESC');
});

test('U01.1 a project key that could change the query is refused, and a JQL word stays quoted', () => {
  const query = (k: string): IssueQuery => ({ scope: { kind: 'projects', keys: keys(k) }, relationship: 'creator', sort: 'created', hideFinished: true });
  for (const bad of ['UMP" OR 1=1 --', 'ump', 'UMP)', '', 'A B', 'UMP\n', '1UMP']) assert.throws(() => toJql(query(bad)), RangeError, JSON.stringify(bad));
  assert.throws(() => toJql({ ...query('UMP'), scope: { kind: 'projects', keys: [] } }), RangeError);
  assert.ok(toJql(query('ORDER')).startsWith('project = "ORDER" AND'));
});
