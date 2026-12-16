// Unit 9 through the dashboard's HTTP API: the boards route, an available board, an unavailable one,
// and one end-to-end journey with the real reader, a fake twg and a loopback peer standing in for Jira's REST API.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, IssueQuery, ProjectKey } from '../src/domain';
import { createTwgReader } from '../src/server/twg';
import { parseConfig } from '../src/server/config';
import type { View } from '../src/views';
import { startApp, type Answer, type Harness } from './appHarness';
import { fakeTwg, SITE, withBoards } from './fakeTwg';
import { restIssue, restPeer } from './restPeer';

const LOGIN = { JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'SENTINEL-REST-TOKEN-4711' };
const boardQuery = (id: number, over: Partial<IssueQuery> = {}): IssueQuery => ({
  scope: { kind: 'board', boardId: id, boardName: 'Synthetic board' },
  relationship: 'unassigned',
  sort: 'created',
  hideFinished: true,
  ...over,
});
const keys = (answer: Answer): string[] => answer.json.items.map((i: { key: string }) => i.key);
const session = async (h: Harness) => (await h.get('session')).json as { account: string; views: View[] };

const BOARDS: Board[] = [
  { id: 186, name: 'UMP Kanban', type: 'kanban', projectKey: 'UMP' as ProjectKey, available: true },
  { id: 268, name: 'UMP Scrum', type: 'scrum', projectKey: 'UMP' as ProjectKey, available: false, reason: 'not_verified' },
];

test('U09.3 GET boards answers the fields the tab needs and nothing else, and a failure is an error, never an empty list', async (t) => {
  const h = await startApp(t);
  h.fake.boardList.push(...BOARDS, { id: 5, name: 'No project', type: 'scrum', available: false, reason: 'no_credentials', extra: 'x' } as Board);
  const answer = await h.get('boards');
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(answer.json, [
    { id: 186, name: 'UMP Kanban', type: 'kanban', projectKey: 'UMP', available: true },
    { id: 268, name: 'UMP Scrum', type: 'scrum', projectKey: 'UMP', available: false, reason: 'not_verified' },
    { id: 5, name: 'No project', type: 'scrum', available: false, reason: 'no_credentials' },
  ]);
  h.fake.fail('boards', 'offline');
  const failed = await h.get('boards');
  assert.deepEqual([failed.status, failed.json], [503, { error: 'offline' }]);
  assert.equal((await h.post('boards', {})).status, 405);
});

test('U09.3 an available board is read by its stored query, page after page, in the order the reader gave', async (t) => {
  const h = await startApp(t, { env: { ...LOGIN, JIRA_VERIFIED_BOARDS: '186' } });
  h.fake.members.set(186, ['UMP-1', 'UMP-6', 'AJNOW-3', 'UMP-2']);
  // The fake applies the meaning of the query to the members the test wrote: unassigned (UMP-1, UMP-6, AJNOW-3),
  // not finished, newest created first (AJNOW-3 is 9, UMP-6 is 6, UMP-1 is 1).
  const first = await h.post('issues', { query: boardQuery(186) });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(keys(first), ['AJNOW-3', 'UMP-6']);
  const second = await h.post('issues/more', { next: first.json.next });
  assert.deepEqual([keys(second), second.json.next], [['UMP-1'], undefined]);
  assert.deepEqual(h.fake.calls.filter((c) => c.op === 'search').map((c) => c.query), [boardQuery(186)]);
});

test('U09.3 a board that is not available is 404 board_unavailable with zero reader calls, from a request and from a stored view, and the view survives a restart', async (t) => {
  const settings: Array<Record<string, string>> = [{}, { ...LOGIN }, { ...LOGIN, JIRA_VERIFIED_BOARDS: '268' }, { JIRA_VERIFIED_BOARDS: '186' }];
  for (const env of settings) {
    const h = await startApp(t, { env });
    h.fake.members.set(186, ['UMP-1']);
    const direct = await h.post('issues', { query: boardQuery(186) });
    assert.deepEqual([direct.status, direct.json], [404, { error: 'board_unavailable' }], JSON.stringify(Object.keys(env)));
    const s = await session(h);
    assert.equal((await h.post('views', { account: s.account, view: { name: 'Board view', query: boardQuery(186) } })).status, 200);
    const stored = (await session(h)).views.find((v) => v.name === 'Board view');
    const fromView = await h.post('issues', { query: stored?.query });
    assert.deepEqual([fromView.status, fromView.json], [404, { error: 'board_unavailable' }]);
    assert.equal(h.fake.count('search'), 0, 'the reader was never asked');

    // A restart: a new process on the same folder still has the view.
    const again = await startApp(t, { env, dataDir: h.dataDir });
    assert.deepEqual((await session(again)).views.find((v) => v.name === 'Board view')?.query, boardQuery(186));
  }
});

test('U09.3 a board scope with any relationship but unassigned is rejected as invalid, with zero reader calls, also when saving a view', async (t) => {
  const h = await startApp(t, { env: { ...LOGIN, JIRA_VERIFIED_BOARDS: '186' } });
  for (const relationship of ['creator', 'assignee']) {
    const answer = await h.post('issues', { query: boardQuery(186, { relationship: relationship as 'creator' }) });
    assert.deepEqual([answer.status, answer.json], [400, { error: 'invalid' }], relationship);
    const s = await session(h);
    const saved = await h.post('views', { account: s.account, view: { name: `Bad ${relationship}`, query: boardQuery(186, { relationship: relationship as 'creator' }) } });
    assert.equal(saved.status, 400);
  }
  assert.equal(h.fake.count('search'), 0);
});

test('U09.3 project-wide unassigned still returns rows, with no board involved, whatever the board settings', async (t) => {
  const h = await startApp(t);
  const answer = await h.post('issues', { query: { scope: { kind: 'all' }, relationship: 'unassigned', sort: 'created', hideFinished: true } satisfies IssueQuery });
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(keys(answer), ['AJNOW-3', 'UMP-6']);
});

test('U09.3 an account_mismatch from the reader is 409, and a board read the reader refused is never an empty list', async (t) => {
  const h = await startApp(t, { env: { ...LOGIN, JIRA_VERIFIED_BOARDS: '186' } });
  h.fake.fail('search', 'account_mismatch');
  const answer = await h.post('issues', { query: boardQuery(186) });
  assert.deepEqual([answer.status, answer.json], [409, { error: 'account_mismatch' }]);
});

test('U09.7 end to end with the real reader: boards, a board page and its next page, through the route, with no secret anywhere', async (t) => {
  const fake = await fakeTwg(t, withBoards([{ id: 186, name: 'UMP Kanban', type: 'kanban', key: 'UMP' }, { id: 268, name: 'UMP Scrum', type: 'scrum', key: 'UMP' }]));
  const peer = await restPeer(t);
  peer.setIssues(186, [restIssue(1), restIssue(2), restIssue(3)]);
  const config = parseConfig({ HOME: '/home/fictional', TWG_PATH: fake.path, ...LOGIN, JIRA_VERIFIED_BOARDS: '186' });
  const reader = createTwgReader(config, { restOrigin: peer.origin, pageSize: 2 });
  const h = await startApp(t, { reader, env: { ...LOGIN, JIRA_VERIFIED_BOARDS: '186' } });

  const boards = await h.get('boards');
  assert.deepEqual(boards.json.map((b: Board) => [b.id, b.available, b.reason]), [[186, true, undefined], [268, false, 'not_verified']]);
  const first = await h.post('issues', { query: boardQuery(186) });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(keys(first), ['UMP-1', 'UMP-2']);
  const second = await h.post('issues/more', { next: first.json.next });
  assert.deepEqual([keys(second), second.json.next], [['UMP-3'], undefined]);
  const refused = await h.post('issues', { query: boardQuery(268) });
  assert.deepEqual([refused.status, refused.json], [404, { error: 'board_unavailable' }]);
  assert.equal(peer.requests.filter((r) => r.path.includes('/268/')).length, 0, 'board 268 was never asked of Jira');

  // Failures leave no secret in an answer, a log line or a twg child.
  peer.answer('/rest/software/1.0/board/186/issue', peer.json(403, { message: `no access for ${LOGIN.JIRA_EMAIL}` }));
  const forbidden = await h.post('issues', { query: boardQuery(186, { sort: 'updated' }) });
  assert.deepEqual([forbidden.status, forbidden.json], [403, { error: 'forbidden' }]);

  const everything = JSON.stringify([h.answers.map((a) => a.text), h.logs, fake.calls()]);
  const basic = Buffer.from(`${LOGIN.JIRA_EMAIL}:${LOGIN.JIRA_API_TOKEN}`).toString('base64');
  for (const secret of [LOGIN.JIRA_EMAIL, LOGIN.JIRA_API_TOKEN, basic, 'Basic ']) assert.ok(!everything.includes(secret), `a secret appears: ${secret.slice(0, 6)}`);
  void SITE;
});
