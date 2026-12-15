// The confirmation that a selected scope is real (design D4), the project list, and the throttle gate.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Failure, type IssueQuery, type ProjectKey } from '../src/domain';
import { aborted, failure } from './expect';
import { calledTimes, fakeTwg, gone, world, type FakeTwg } from './fakeTwg';
import { ALL_CREATED, reader, UMP_CREATED } from './queries';

const EMPTY = `h.emit(h.page([], undefined))`;
const projectsQuery = (...keys: string[]): IssueQuery => ({ ...UMP_CREATED, scope: { kind: 'projects', keys: keys as ProjectKey[] } });
/** A search scenario that answers the project list only after the search child has recorded its call. */
const listAfterSearchStarted = (projects: string, search: string) =>
  `(args, h) => args[1] === 'space' ? h.afterSearchStarted(() => h.emit(h.spaces(${projects}, args))) : ${search}`;
const spaceCalls = (fake: FakeTwg) => fake.calls().filter((c) => c.args[1] === 'space');

test('U01.2 a selected key missing from the project list is scope_unavailable even when the search returns an empty page', async (t) => {
  // The list answers once the search child exists, so the search always ran: the list is what rejected it.
  const fake = await fakeTwg(t, listAfterSearchStarted(`['AJNOW', 'OTHER', 'UMP']`, EMPTY));
  // Jira answers a query on a project the account cannot see with exit 0 and no rows. Only the list tells them apart.
  await assert.rejects(reader(fake).search(projectsQuery('SECRET')), failure('search', 'scope_unavailable'));
  await assert.rejects(reader(fake).search(projectsQuery('UMP', 'SECRET')), failure('search', 'scope_unavailable'), 'one missing key of several');
  assert.ok(fake.calls().some((c) => c.args[1] === 'workitem'), 'the empty search did run: the list is what rejected it');
});

test('U01.2 a visible project with an empty page is an empty queue, not a failure', async (t) => {
  const fake = await fakeTwg(t, world(EMPTY));
  const page = await reader(fake).search(UMP_CREATED);
  assert.deepEqual(page.items, []);
  assert.equal(page.next, undefined);
});

test('U01.2 the scope all reads no project list and cannot fail on it', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => args[1] === 'space' ? h.fail(403, 'X', 'denied') : h.emit(h.page([h.issue(1)], false))`);
  assert.equal((await reader(fake).search(ALL_CREATED)).items.length, 1);
  assert.deepEqual(spaceCalls(fake), []);
});

test('U01.2 a failing project list fails the search with that read\'s own class, never an empty page', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => args[1] === 'space' ? h.fail(403, 'X', 'denied') : h.emit(h.page([], undefined))`);
  await assert.rejects(reader(fake).search(UMP_CREATED), failure('projects', 'forbidden'));
});

test('U01.2 the confirmation runs beside the search, not after it, and a page needs both', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => args[1] === 'space' ? setTimeout(() => h.emit(h.spaces(['UMP'], args)), 400) : setTimeout(() => h.emit(h.page([h.issue(1)], false)), 400)`,
  );
  const read = reader(fake).search(UMP_CREATED);
  const calls = await calledTimes(fake, 2, 250);
  assert.equal(calls.length, 2, 'both children started before either finished');
  assert.equal((await read).items.length, 1);
});

test('U01.2 a refused scope stops the search child that runs beside it', async (t) => {
  const fake = await fakeTwg(t, listAfterSearchStarted(`['AJNOW']`, `h.hang()`));
  await assert.rejects(reader(fake).search(UMP_CREATED), failure('search', 'scope_unavailable'));
  const [search] = fake.calls().filter((c) => c.args[1] === 'workitem');
  assert.ok(await gone(search.pid), 'the search child was ended');
});

test('U01.2 the project list pages through start-at until isLast, in order, and is complete', async (t) => {
  const keys = Array.from({ length: 120 }, (_, i) => `P${String(i).padStart(3, '0')}`);
  const fake = await fakeTwg(t, world(`h.hang()`, keys));
  const projects = await reader(fake).projects();
  assert.deepEqual(projects.map((p) => p.key), keys);
  assert.deepEqual(spaceCalls(fake).map((c) => c.args.find((a) => a.startsWith('--start-at'))), ['--start-at=0', '--start-at=50', '--start-at=100']);
});

test('U01.2 a project on the last page is found by the scope check', async (t) => {
  const keys = Array.from({ length: 120 }, (_, i) => `P${String(i).padStart(3, '0')}`);
  const fake = await fakeTwg(t, world(EMPTY, keys));
  assert.deepEqual((await reader(fake).search(projectsQuery('P119'))).items, []);
  await assert.rejects(reader(fake).search(projectsQuery('P120')), failure('search', 'scope_unavailable'));
});

test('U01.2 a project list that does not advance, repeats a key or ignores the offset is malformed, never a loop', async (t) => {
  const fake = await fakeTwg(t, `() => {}`);
  const page = (data: string) =>
    `(args, h) => h.emit({ apiVersion: 'v2', command: 'jira.space.query', request: { site: h.SITE }, data: ${data}, meta: {} })`;
  const cases = [
    `{ projects: [], startAt: 0, isLast: false }`,
    `{ projects: [{ key: 'UMP', name: 'U' }, { key: 'UMP', name: 'U' }], startAt: 0, isLast: true }`,
    `{ projects: [{ key: 'UMP', name: 'U' }], startAt: 7, isLast: true }`,
    `{ projects: [{ key: 'ump', name: 'U' }], startAt: 0, isLast: true }`,
    `{ projects: [{ key: 'UMP' }], startAt: 0, isLast: true }`,
    `{ projects: [{ key: 'UMP', name: 'U' }], startAt: 0 }`,
    `{ startAt: 0, isLast: true }`,
  ];
  for (const data of cases) {
    fake.scenario(page(data));
    await assert.rejects(reader(fake).projects(), failure('projects', 'malformed'), data);
  }
  assert.ok(fake.calls().length <= cases.length * 2, 'no case kept paging');
});

test('U01.2 concurrent callers share one project read, and it is kept for a minute', async (t) => {
  const fake = await fakeTwg(t, world(EMPTY));
  let clock = 1_000_000;
  const r = reader(fake, { now: () => clock });
  await Promise.all([r.search(UMP_CREATED), r.search(UMP_CREATED), r.projects()]);
  assert.equal(spaceCalls(fake).length, 1, 'three callers, one child');
  clock += 59_000;
  await r.projects();
  assert.equal(spaceCalls(fake).length, 1, 'still fresh');
  clock += 2_000;
  await r.projects();
  assert.equal(spaceCalls(fake).length, 2, 'expired after 60 s');
});

test('U01.2 a failed project read is not kept', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(403, 'X', 'denied')`);
  const r = reader(fake);
  await assert.rejects(r.projects(), failure('projects', 'forbidden'));
  fake.scenario(world(EMPTY));
  assert.equal((await r.projects()).length, 3, 'the next call reads again');
});

const accountWorld = (account: string, projects: readonly string[], slowMs = 0) =>
  `(args, h) => args[0] === 'user' ? h.emit(h.me('${account}')) : args[1] === 'space' ? setTimeout(() => h.emit(h.spaces(${JSON.stringify(projects)}, args)), ${slowMs}) : h.emit(h.page([], undefined))`;

test('U01.2 a login change seen by identity() drops the project list, so the new account never gets an empty queue for a project it cannot see', async (t) => {
  const fake = await fakeTwg(t, accountWorld('acct-fictional-1', ['UMP']));
  let clock = 1_000_000;
  const r = reader(fake, { now: () => clock });
  const first = await r.identity();
  assert.deepEqual((await r.search(UMP_CREATED)).items, [], 'account 1 sees UMP: an empty queue');
  fake.scenario(accountWorld('acct-fictional-2', ['AJNOW']));
  clock += 5_000;
  assert.notEqual((await r.identity()).tag, first.tag, 'the login changed');
  await assert.rejects(r.search(UMP_CREATED), failure('search', 'scope_unavailable'), 'within the 60 s the old list is not reused');
  assert.equal(spaceCalls(fake).length, 2, 'the list was read again for the new account');
});

test('U01.2 the same login keeps the project list, and identity() does not read the list itself', async (t) => {
  const fake = await fakeTwg(t, accountWorld('acct-fictional-1', ['UMP']));
  const r = reader(fake);
  await r.identity();
  await r.search(UMP_CREATED);
  await r.identity();
  await r.search(UMP_CREATED);
  assert.equal(spaceCalls(fake).length, 1, 'one list read for two searches around an unchanged identity');
});

test('U01.2 a project read started before a login change and finished after it is not kept for the new account', async (t) => {
  const fake = await fakeTwg(t, accountWorld('acct-fictional-1', ['UMP'], 300));
  const r = reader(fake);
  await r.identity();
  const before = r.projects();
  await calledTimes(fake, 2);
  fake.scenario(accountWorld('acct-fictional-2', ['AJNOW']));
  await r.identity();
  assert.deepEqual((await before).map((p) => p.key), ['UMP'], 'the read that began under account 1 still answers its own caller');
  await assert.rejects(r.search(UMP_CREATED), failure('search', 'scope_unavailable'), 'the late answer did not become the new account\'s list');
});

test('U01.2 a project list read before any login was known belongs to no account, so the first identity() after a login change drops it', async (t) => {
  const fake = await fakeTwg(t, accountWorld('acct-fictional-1', ['UMP']));
  let clock = 1_000_000;
  const r = reader(fake, { now: () => clock });
  assert.deepEqual((await r.search(UMP_CREATED)).items, [], 'account 1 sees UMP, and no identity() has been read yet');
  fake.scenario(accountWorld('acct-fictional-2', ['AJNOW']));
  clock += 5_000;
  await r.identity();
  await assert.rejects(r.search(UMP_CREATED), failure('search', 'scope_unavailable'), 'within the 60 s the list of an unknown login is not reused');
  assert.equal(spaceCalls(fake).length, 2, 'the list was read again for the new account');
});

test('U01.2 a project read still in flight at the first identity() is not kept either, and its own caller still gets its answer', async (t) => {
  const fake = await fakeTwg(t, accountWorld('acct-fictional-1', ['UMP'], 300));
  const r = reader(fake);
  const before = r.projects();
  await calledTimes(fake, 1);
  fake.scenario(accountWorld('acct-fictional-2', ['AJNOW']));
  await r.identity();
  assert.deepEqual((await before).map((p) => p.key), ['UMP'], 'the read that began under an unknown login still answers its own caller');
  await assert.rejects(r.search(UMP_CREATED), failure('search', 'scope_unavailable'), 'the late answer did not become the new account\'s list');
});

test('U01.2 one caller aborting does not end the shared read for the other', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => setTimeout(() => h.emit(h.spaces(['UMP'], args)), 300)`);
  const r = reader(fake);
  const controller = new AbortController();
  const a = r.projects(controller.signal);
  const b = r.projects();
  await calledTimes(fake, 1);
  controller.abort();
  await assert.rejects(a, aborted);
  assert.deepEqual((await b).map((p) => p.key), ['UMP']);
  assert.equal(fake.calls().length, 1);
});

test('U01.2 next keeps the query it was made for, whatever other searches happen between pages', async (t) => {
  const fake = await fakeTwg(
    t,
    world(`h.emit(h.page([h.issue(h.arg(args, '--after') ? 2 : 1)], h.arg(args, '--after') ? false : 'Q1'))`),
  );
  const r = reader(fake);
  const first = await r.search(UMP_CREATED);
  await r.search({ ...UMP_CREATED, relationship: 'assignee', sort: 'updated', hideFinished: false });
  const second = await first.next!();
  const searches = fake.calls().map((c) => c.args).filter((args) => args[1] === 'workitem');
  const jql = (args: string[]) => args.find((a) => a.startsWith('--jql='));
  assert.equal(jql(searches[0]), jql(searches[2]), 'the second page repeats the first page\'s query text');
  assert.notEqual(jql(searches[0]), jql(searches[1]));
  assert.ok(searches[2].includes('--after=Q1'));
  assert.deepEqual(second.items.map((i) => i.key), ['UMP-2']);
});

test('U01.2 a continuation re-confirms the scope, and a project that disappeared between pages fails the continuation', async (t) => {
  const fake = await fakeTwg(t, world(`h.emit(h.page([h.issue(1)], h.arg(args, '--after') ? false : 'Q1'))`));
  let clock = 0;
  const r = reader(fake, { now: () => clock });
  const first = await r.search(UMP_CREATED);
  fake.scenario(world(`h.emit(h.page([], undefined))`, ['AJNOW']));
  clock += 61_000;
  await assert.rejects(first.next!(), failure('search', 'scope_unavailable'));
});

test('U01.4 after a throttled answer no child starts until the delay has passed, and the delay counts down', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(429, 'TWG_RATE_LIMITED', 'Jira REST API returned 429 (reason=x, retry-after=7)')`);
  let clock = 5_000_000;
  const r = reader(fake, { now: () => clock });
  await assert.rejects(r.search(ALL_CREATED), failure('search', 'throttled', 7));
  assert.equal(fake.calls().length, 1);

  clock += 2_000;
  await assert.rejects(r.search(ALL_CREATED), failure('search', 'throttled', 5), 'the remaining seconds, rounded up');
  await assert.rejects(r.identity(), failure('identity', 'throttled', 5), 'every operation waits, not only search');
  await assert.rejects(r.projects(), failure('projects', 'throttled', 5));
  assert.equal(fake.calls().length, 1, 'no child was spawned during the delay');

  clock += 5_000;
  fake.scenario(world(`h.emit(h.page([h.issue(1)], false))`));
  assert.equal((await r.search(ALL_CREATED)).items.length, 1, 'the gate opens when the time is up');
  assert.equal(fake.calls().length, 2);
});

test('U01.4 a throttled answer without a delay holds reads for 30 seconds', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(429, 'TWG_RATE_LIMITED', 'Too many requests')`);
  let clock = 0;
  const r = reader(fake, { now: () => clock });
  await assert.rejects(r.identity(), failure('identity', 'throttled', undefined));
  clock += 1_000;
  await assert.rejects(r.identity(), failure('identity', 'throttled', 29));
  clock += 29_000;
  fake.scenario(`(args, h) => h.emit(h.me('a'))`);
  await r.identity();
  assert.equal(fake.calls().length, 2);
});

test('U01.4 a throttle on one reader does not hold another reader', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(429, 'TWG_RATE_LIMITED', 'x (retry-after=60)')`);
  await assert.rejects(reader(fake).identity(), failure('identity', 'throttled', 60));
  fake.scenario(`(args, h) => h.emit(h.me('a'))`);
  assert.ok(await reader(fake).identity());
});

test('U01.4 a throttled continuation holds the reader like any other read', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.arg(args, '--after') ? h.fail(429, 'TWG_RATE_LIMITED', 'x (retry-after=9)') : h.emit(h.page([h.issue(1)], 'Q1'))`);
  const r = reader(fake, { now: () => 0 });
  const first = await r.search(ALL_CREATED);
  const err = await first.next!().catch((e: unknown) => e);
  assert.ok(err instanceof Failure && err.code === 'throttled' && err.retryAfterSeconds === 9);
  await assert.rejects(r.search(ALL_CREATED), failure('search', 'throttled', 9));
});

test('U02.9 a board scope is refused as board_unavailable before any child is spawned', async (t) => {
  const fake = await fakeTwg(t, world(EMPTY));
  const board: IssueQuery = { ...UMP_CREATED, scope: { kind: 'board', boardId: 186, boardName: 'Fictional board' }, relationship: 'unassigned' };
  await assert.rejects(reader(fake).search(board), failure('search', 'board_unavailable'));
  assert.deepEqual(fake.calls(), [], 'no twg child ran');
  // Control: the same reader still reads a project scope.
  assert.deepEqual((await reader(fake).search(UMP_CREATED)).items, []);
  assert.ok(fake.calls().length > 0);
});
