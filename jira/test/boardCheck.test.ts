// Unit 9, acceptance 5 and 6: the board check end to end on synthetic data. The dashboard is the real app with
// the real reader, its Jira REST side is a loopback peer, and the cross-check goes through a fake twg. The
// expected IDs come from the table in boardLogic.test.ts, written by hand.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { parseConfig } from '../src/server/config';
import { createTwgReader } from '../src/server/twg';
import { startDashboardChild } from '../checks/dashboardChild';
import { boardChildEnv, readBoardList, runBoardCheck, membershipJql, projectJql, readBoardScope, type BoardScope } from '../checks/boardRun';
import type { Row, Sort } from '../checks/boardLogic';
import { startApp, type Harness } from './appHarness';
import { fakeTwg, withBoards, type FakeTwg } from './fakeTwg';
import { restIssue, restPeer, type RestPeer } from './restPeer';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOGIN = { JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'SENTINEL-REST-TOKEN-4711' };
const MEMBER = 'filter = 777 AND status IN (10,20,21,30) AND assignee IS EMPTY AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC';
const FIRST = 'filter = 777 AND status IN (10) AND assignee IS EMPTY AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC';
const PROJECT = 'project = "UMP" AND assignee IS EMPTY AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC';

// The issues of the table: n is the issue number (id 10000 + n, key UMP-n).
const B1 = 1;
const S1 = 2;
const S2 = 3;
const P1 = 4;

interface World {
  type?: 'kanban' | 'scrum';
  member: number[];
  first: number[];
  project: number[];
  failSearch?: boolean;
}

/** The fake twg of the check: the board's configuration, and each query answered from the lists above by its text. */
const twgWorld = (w: World): string => {
  const scope = {
    apiVersion: 'v2', command: 'jira.board.scope.query', request: { boardId: '186', site: 'ajdigital.atlassian.net' },
    data: {
      id: 186, name: 'Fictional board', type: w.type ?? 'kanban', self: 'x', location: { type: 'project', key: 'UMP', id: '1', self: 'x', name: 'UMP' }, filter: { id: '777', self: 'x' },
      columnConfig: { columns: [{ name: 'a', statuses: [{ id: '10' }] }, { name: 'b', statuses: [{ id: '20' }, { id: '21' }] }, { name: 'c', statuses: [{ id: '30' }] }], constraintType: 'none' },
    },
    meta: {},
  };
  const epics = w.type === 'scrum' ? ' AND issuetype != Epic' : '';
  const member = `filter = 777 AND status IN (10,20,21,30)${epics} AND assignee IS EMPTY`;
  const first = `filter = 777 AND status IN (10)${epics} AND assignee IS EMPTY`;
  return `(args, h) => {
    if (args[0] === 'user') return h.emit(h.me('acct-fictional-1'));
    if (args[1] === 'board' && args[2] === 'scope') return h.emit(${JSON.stringify(scope)});
    if (args[1] !== 'workitem') return h.emit(h.page([], false));
    if (${JSON.stringify(w.failSearch ?? false)}) return h.fail(500, 'TWG_TOOL_EXECUTION_FAILED', 'x');
    const jql = h.arg(args, '--jql');
    const lists = { member: ${JSON.stringify(w.member)}, first: ${JSON.stringify(w.first)}, project: ${JSON.stringify(w.project)} };
    const which = jql.startsWith(${JSON.stringify(member)}) ? 'member' : jql.startsWith(${JSON.stringify(first)}) ? 'first' : jql.startsWith('project = "UMP"') ? 'project' : undefined;
    if (!which) return h.fail(400, 'TWG_BAD', 'unexpected query ' + jql);
    const from = Number((h.arg(args, '--after') || 'c0').slice(1));
    const rows = lists[which].slice(from, from + 100).map((n) => h.issue(n));
    return h.emit(h.page(rows, from + 100 < lists[which].length ? 'c' + (from + 100) : undefined));
  }`;
};

const GOOD_WORLD: World = { member: [B1, S1], first: [B1], project: [B1, S1, S2, P1] };

interface Setup {
  fake: FakeTwg;
  peer: RestPeer;
  app: Harness;
  config: ReturnType<typeof parseConfig>;
}

async function setup(t: TestContext, world: World, restIssues: unknown[], pageSize = 2): Promise<Setup> {
  const fake = await fakeTwg(t, twgWorld(world));
  const peer = await restPeer(t);
  peer.setIssues(186, restIssues);
  const config = parseConfig({ HOME: '/home/fictional', TWG_PATH: fake.path, ...LOGIN, JIRA_VERIFIED_BOARDS: '186' });
  const reader = createTwgReader(config, { restOrigin: peer.origin, pageSize });
  const app = await startApp(t, { reader, env: { ...LOGIN, JIRA_VERIFIED_BOARDS: '186' } });
  return { fake, peer, app, config };
}

/** The production paging loop of the check, over the real dashboard app. */
const appReader = (app: Harness, before?: () => void) => async (sort: Sort): Promise<Row[] | undefined> => {
  before?.();
  return readBoardList((route, body) => app.post(route, body), 186, sort);
};

const issue = (n: number) => restIssue(n, { id: String(10000 + n) });
const run = (s: Setup, readApp = appReader(s.app)) => runBoardCheck({ config: s.config, boardId: 186, readApp });

test('U09.5 the right board list passes: complete sets equal for both sorts, both witnesses present, counts only', async (t) => {
  const s = await setup(t, GOOD_WORLD, [issue(S1), issue(B1)]);
  const { judgement, attempts } = await run(s);
  assert.equal(judgement.outcome, 'pass', JSON.stringify(judgement));
  assert.equal(attempts, 1);
  assert.deepEqual(judgement.perSort.map((f) => [f.sort, f.expected, f.listed, f.sameSet, f.ordered]), [['created', 2, 2, true, true], ['updated', 2, 2, true, true]]);
  assert.deepEqual([judgement.outsideFirstColumn, judgement.projectOnly], [1, 2]);
});

test('U09.5 the cross-check composes the documented rule: the filter, every mapped status, no epic filter on kanban, unassigned, unfinished', async (t) => {
  const s = await setup(t, GOOD_WORLD, [issue(S1), issue(B1)]);
  await run(s);
  const queries = s.fake.calls().filter((c) => c.args[1] === 'workitem').map((c) => c.args.find((a) => a.startsWith('--jql='))!.slice(6));
  assert.deepEqual([...new Set(queries)].sort(), [MEMBER, FIRST, PROJECT].sort());
  // The same text from the exported composers: written once by hand above, once by the code.
  const scope: BoardScope = { type: 'kanban', filterId: '777', columns: [['10'], ['20', '21'], ['30']], projectKey: 'UMP' as never };
  assert.equal(membershipJql(scope, ['10', '20', '21', '30']), MEMBER);
  assert.equal(membershipJql(scope, ['10']), FIRST);
  assert.equal(projectJql('UMP' as never), PROJECT);
  assert.equal(membershipJql({ ...scope, type: 'scrum' }, ['10']), FIRST.replace('status IN (10)', 'status IN (10) AND issuetype != Epic'));
});

test('U09.5 a scrum board adds the epic exclusion to the cross-check', async (t) => {
  const s = await setup(t, { ...GOOD_WORLD, type: 'scrum' }, [issue(S1), issue(B1)]);
  const { judgement } = await run(s);
  assert.equal(judgement.outcome, 'pass', 'the fake answers only the scrum query text, so it was sent');
});

test('U09.5 a board list with the extra second-status issue fails; a backlog-only list fails; another order fails apart', async (t) => {
  const extra = await run(await setup(t, GOOD_WORLD, [issue(S2), issue(S1), issue(B1)]));
  assert.deepEqual([extra.judgement.outcome, extra.judgement.reason], ['fail', 'membership_differs']);
  assert.deepEqual(extra.judgement.perSort.map((f) => [f.missing, f.extra]), [[0, 1], [0, 1]]);

  const backlogOnly = await run(await setup(t, GOOD_WORLD, [issue(B1)]));
  assert.deepEqual([backlogOnly.judgement.outcome, backlogOnly.judgement.reason], ['fail', 'membership_differs']);
  assert.deepEqual(backlogOnly.judgement.perSort.map((f) => [f.missing, f.extra]), [[1, 0], [1, 0]]);

  const reordered = await run(await setup(t, GOOD_WORLD, [issue(B1), issue(S1)]));
  assert.deepEqual([reordered.judgement.outcome, reordered.judgement.reason], ['fail', 'order_wrong']);
  assert.deepEqual(reordered.judgement.perSort.map((f) => [f.sameSet, f.ordered]), [[true, false], [true, false]]);
});

test('U09.5 an inaccessible board answers an empty page in Jira, but the dashboard refuses it, so the check is inconclusive, not a pass', async (t) => {
  const s = await setup(t, GOOD_WORLD, []);
  s.peer.answer('/rest/api/3/filter/777', s.peer.json(404, {}));
  const { judgement } = await run(s);
  assert.deepEqual([judgement.outcome, judgement.reason], ['inconclusive', 'app_read_incomplete']);
});

test('U09.5 a page of the list that fails, or a failed cross-check read, is inconclusive', async (t) => {
  const page2 = await setup(t, GOOD_WORLD, [issue(S1), issue(B1), issue(S2)]);
  let reads = 0;
  page2.peer.answer('/rest/software/1.0/board/186/issue', (res, req) => {
    reads++;
    if (req.query.has('nextPageToken')) return void res.writeHead(500).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ issues: [issue(S1), issue(B1)], nextPageToken: 'Mg', isLast: false }));
  });
  const a = await run(page2);
  assert.deepEqual([a.judgement.outcome, a.judgement.reason], ['inconclusive', 'app_read_incomplete']);
  assert.ok(reads >= 2, 'the second page was asked for');

  const twgDown = await setup(t, { ...GOOD_WORLD, failSearch: true }, [issue(S1), issue(B1)]);
  const b = await run(twgDown);
  assert.deepEqual([b.judgement.outcome, b.judgement.reason], ['inconclusive', 'cross_check_failed']);

  const noScope = await setup(t, GOOD_WORLD, [issue(S1), issue(B1)]);
  noScope.fake.scenario(`(args, h) => args[1] === 'board' ? h.fail(404, 'NOT_FOUND', 'x') : h.emit(h.me('acct-fictional-1'))`);
  const c = await run(noScope);
  assert.deepEqual([c.judgement.outcome, c.judgement.reason], ['inconclusive', 'scope_unreadable']);
});

test('U09.5 no member outside the first column, or no project-only issue, is inconclusive with a right list', async (t) => {
  const onlyBacklog = await run(await setup(t, { member: [B1], first: [B1], project: [B1, P1] }, [issue(B1)]));
  assert.deepEqual([onlyBacklog.judgement.outcome, onlyBacklog.judgement.reason], ['inconclusive', 'no_member_outside_first_column']);
  const noProjectOnly = await run(await setup(t, { member: [B1, S1], first: [B1], project: [B1, S1] }, [issue(S1), issue(B1)]));
  assert.deepEqual([noProjectOnly.judgement.outcome, noProjectOnly.judgement.reason], ['inconclusive', 'no_project_only_issue']);
});

test('U09.5 Jira changing during the read repeats once: one change passes on the second read, a second change is inconclusive', async (t) => {
  const ids = (member: number[]) => async (jql: string) => (jql === MEMBER ? member.map((n) => String(10000 + n)) : jql === FIRST ? [String(10000 + B1)] : [B1, S1, S2, P1].map((n) => String(10000 + n)));
  const sequence = async (t2: TestContext, members: number[][]) => {
    const s = await setup(t2, GOOD_WORLD, [issue(S1), issue(B1)]);
    let memberReads = 0;
    const read = ids([]);
    return runBoardCheck({
      config: s.config,
      boardId: 186,
      readApp: appReader(s.app),
      // Each read of the member list takes the next answer: before, after, then before, after again.
      readIds: async (jql) => (jql === MEMBER ? ids(members[Math.min(memberReads++, members.length - 1)])(jql) : read(jql)),
    });
  };
  const once = await sequence(t, [[B1, S1], [B1, S1, S2], [B1, S1], [B1, S1]]);
  assert.equal(once.attempts, 2);
  assert.equal(once.judgement.outcome, 'pass', 'the second read is stable');
  const always = await sequence(t, [[B1, S1], [B1, S1, S2], [B1, S1], [B1, S1, S2]]);
  assert.equal(always.attempts, 2);
  assert.deepEqual([always.judgement.outcome, always.judgement.reason], ['inconclusive', 'jira_changed_between_reads']);
  const calm = await sequence(t, [[B1, S1]]);
  assert.equal(calm.attempts, 1, 'no change, no second read');
});

test('U09.5 the cross-check reads every page: 230 members across three pages are all compared', async (t) => {
  const many = Array.from({ length: 230 }, (_, i) => 100 + i);
  const world: World = { member: many, first: [many[0]], project: [...many, P1] };
  // One minute apart, so the order does not depend on a calendar: the larger n is the newer.
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString().replace('Z', '+0000');
  const s = await setup(t, world, many.map((n) => restIssue(n, { id: String(10000 + n), fields: { created: at(n), updated: at(n) } })).reverse(), 100);
  const { judgement } = await run(s);
  assert.equal(judgement.outcome, 'pass', JSON.stringify(judgement));
  assert.equal(judgement.perSort[0].expected, 230);
  const reads = s.fake.calls().filter((c) => c.args.includes(`--jql=${MEMBER}`));
  assert.equal(reads.length, 6, 'three pages, read before the dashboard and again after it');
  assert.deepEqual(reads.map((c) => c.args.find((x) => x.startsWith('--after='))?.slice(8)), [undefined, 'c100', 'c200', undefined, 'c100', 'c200']);
});

test('U09.6 nothing the check holds or prints contains the email or the token, and its twg children get neither', async (t) => {
  const s = await setup(t, GOOD_WORLD, [issue(S1), issue(B1)]);
  const result = await run(s);
  const printed = JSON.stringify(result);
  const children = JSON.stringify(s.fake.calls());
  const all = `${printed}${children}${JSON.stringify(s.app.answers.map((a) => a.text))}${JSON.stringify(s.app.logs)}`;
  for (const secret of [LOGIN.JIRA_EMAIL, LOGIN.JIRA_API_TOKEN, Buffer.from(`${LOGIN.JIRA_EMAIL}:${LOGIN.JIRA_API_TOKEN}`).toString('base64')]) assert.ok(!all.includes(secret));
  for (const call of s.fake.calls()) assert.deepEqual(Object.keys(call.env).filter((k) => k.startsWith('JIRA_')), []);
  assert.ok(!printed.includes('UMP-') && !printed.includes('Fictional'), 'counts only');
});

test('U09.5 the board scope decodes strictly: a type, filter or column that does not fit is malformed', async (t) => {
  const ok = JSON.parse(twgWorld(GOOD_WORLD).match(/h\.emit\((\{"apiVersion".*?\})\);\n/s)![1]) as { data: Record<string, unknown> };
  const bad: Array<[string, (d: Record<string, any>) => void]> = [
    ['unknown type', (d) => (d.type = 'simple')],
    ['wrong board', (d) => (d.id = 999)],
    ['filter not a number', (d) => (d.filter = { id: '17 OR 1=1' })],
    ['no filter', (d) => delete d.filter],
    ['status not a number', (d) => (d.columnConfig.columns[0].statuses = [{ id: '1) OR (1' }])],
    ['no columns', (d) => (d.columnConfig.columns = [])],
    ['an empty first column', (d) => (d.columnConfig.columns[0].statuses = [])],
  ];
  for (const [name, change] of bad) {
    const copy = structuredClone(ok);
    change(copy.data);
    const fake = await fakeTwg(t, `(args, h) => h.emit(${JSON.stringify(copy)})`);
    const config = parseConfig({ HOME: '/h', TWG_PATH: fake.path });
    await assert.rejects(readBoardScope(config, 186), (err: unknown) => (err as { code?: string }).code === 'malformed', name);
  }
});

// ------------------------------------------------------------------------------------------- the process

const check = (args: string[], env: Record<string, string>) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(process.execPath, ['--import', 'tsx', 'checks/board.ts', ...args], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: '/home/fictional', ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code as number) : 0, out: stdout + stderr }),
    ),
  );

test('U09.8 without credentials the check says inconclusive, names the reason, starts nothing and exits 1', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(500, 'X', 'must not be called')`);
  const run1 = await check(['186'], { TWG_PATH: fake.path });
  assert.equal(run1.code, 1);
  assert.deepEqual(JSON.parse(run1.out), { check: 'board', board: 186, outcome: 'inconclusive', reason: 'no_credentials' });
  assert.deepEqual(fake.calls(), [], 'twg was not called');
  const half = await check(['186'], { TWG_PATH: fake.path, JIRA_EMAIL: LOGIN.JIRA_EMAIL });
  assert.equal(half.code, 1);
  assert.deepEqual(JSON.parse(half.out), { check: 'board', board: 186, outcome: 'inconclusive', reason: 'config', variable: 'JIRA_API_TOKEN' });
  assert.ok(!half.out.includes(LOGIN.JIRA_EMAIL));
});

test('U09.8 a missing or malformed board ID is a usage line, not a read', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(500, 'X', 'must not be called')`);
  for (const args of [[], ['abc'], ['0'], ['12 OR 1=1']]) {
    const r = await check(args, { TWG_PATH: fake.path, ...LOGIN });
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(JSON.parse(r.out).reason, 'usage');
  }
  assert.deepEqual(fake.calls(), []);
});

test('U09.8 the child dashboard of the check enables only the checked board, in a real process, and its environment holds nothing else of the caller', async (t) => {
  const fake = await fakeTwg(t, withBoards([{ id: 186, name: 'UMP Kanban', type: 'kanban', key: 'UMP' }, { id: 268, name: 'UMP Scrum', type: 'scrum', key: 'UMP' }]));
  const source = { PATH: process.env.PATH, HOME: '/home/fictional', TWG_PATH: fake.path, ...LOGIN, JIRA_VERIFIED_BOARDS: '268,999', RAILS_API_URL: 'http://127.0.0.1:1/api', SOME_OTHER_SECRET: 'SENTINEL-OTHER' };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'jira-board-child-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = boardChildEnv(source, 186, dir);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'JIRA_API_TOKEN', 'JIRA_DATA_DIR', 'JIRA_EMAIL', 'JIRA_PAGE_SIZE', 'JIRA_VERIFIED_BOARDS', 'PATH', 'TWG_PATH']);
  assert.equal(env.JIRA_VERIFIED_BOARDS, '186', 'the caller\'s own list is not passed on');
  const child = await startDashboardChild(env);
  t.after(() => child.stop());
  const answer = await (await fetch(`${child.base}/boards`)).json();
  assert.deepEqual(answer.map((b: { id: number; available: boolean; reason?: string }) => [b.id, b.available, b.reason]), [[186, true, undefined], [268, false, 'not_verified']]);
  for (const call of fake.calls()) assert.deepEqual(Object.keys(call.env).filter((k) => k.startsWith('JIRA_') || k === 'SOME_OTHER_SECRET'), [], 'the twg child got none of it');
});
