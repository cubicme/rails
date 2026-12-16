// Unit 9: the board search through the real reader, against a fake twg and a loopback peer standing in for
// Jira's REST API. Membership comes from the peer's issue list, which the test writes by hand: the reader
// never works it out.

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Failure, type IssueQuery, type JiraReader, type Ticket } from '../src/domain';
import { parseConfig } from '../src/server/config';
import { createTwgReader, type ReaderOptions } from '../src/server/twg';
import { aborted, failure } from './expect';
import { fakeTwg, withBoards, type FakeTwg } from './fakeTwg';
import { restIssue, restPeer, type RestPeer } from './restPeer';

const EMAIL = 'owner@example.test';
const TOKEN = 'SENTINEL-REST-TOKEN-4711';
const BASIC = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`;
const ISSUE_LIST = '/rest/software/1.0/board/186/issue';

const board = (over: Partial<IssueQuery> = {}): IssueQuery => ({
  scope: { kind: 'board', boardId: 186, boardName: 'Fictional board' },
  relationship: 'unassigned',
  sort: 'created',
  hideFinished: true,
  ...over,
});

const HIDE = 'statusCategory != Done AND resolution IS EMPTY';
const FIELDS = 'summary,status,resolution,created,updated';

interface Setup {
  fake: FakeTwg;
  peer: RestPeer;
  reader: JiraReader;
}

async function setup(t: TestContext, env: Record<string, string> = {}, options: ReaderOptions = {}, twg = withBoards([])): Promise<Setup> {
  const fake = await fakeTwg(t, twg);
  const peer = await restPeer(t);
  const reader = createTwgReader(
    parseConfig({ HOME: '/home/fictional', TWG_PATH: fake.path, JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, JIRA_VERIFIED_BOARDS: '186', ...env }),
    { restOrigin: peer.origin, pageSize: 2, ...options },
  );
  return { fake, peer, reader };
}

const keys = (items: Ticket[]) => items.map((i) => i.key);

test('U09.1 the first page asks for exactly the documented path, query text and fields, for both sorts and with or without hide finished', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(1)]);
  const cases: Array<[IssueQuery, string]> = [
    [board({ sort: 'created', hideFinished: true }), `assignee IS EMPTY AND ${HIDE} ORDER BY created DESC, key DESC`],
    [board({ sort: 'updated', hideFinished: true }), `assignee IS EMPTY AND ${HIDE} ORDER BY updated DESC, key DESC`],
    [board({ sort: 'created', hideFinished: false }), 'assignee IS EMPTY ORDER BY created DESC, key DESC'],
    [board({ sort: 'updated', hideFinished: false }), 'assignee IS EMPTY ORDER BY updated DESC, key DESC'],
  ];
  for (const [query, jql] of cases) {
    const before = peer.issueReads().length;
    await reader.search(query);
    const read = peer.issueReads()[before];
    assert.equal(read.method, 'GET');
    assert.equal(read.path, ISSUE_LIST);
    assert.equal(read.query.get('jql'), jql);
    assert.equal(read.query.get('fields'), FIELDS);
    assert.equal(read.query.get('maxResults'), '2');
    assert.equal(read.query.has('nextPageToken'), false, 'the first page has no token');
    assert.deepEqual([...read.query.keys()], ['jql', 'fields', 'maxResults'], 'no other parameter');
    assert.equal(read.headers.authorization, BASIC);
  }
});

test('U09.1 the second page sends the token the first returned, with the same query text', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(1), restIssue(2), restIssue(3), restIssue(4), restIssue(5)]);
  const first = await reader.search(board({ sort: 'updated' }));
  assert.deepEqual(keys(first.items), ['UMP-1', 'UMP-2']);
  const second = await first.next!();
  const third = await second.next!();
  assert.deepEqual([keys(second.items), keys(third.items), third.next], [['UMP-3', 'UMP-4'], ['UMP-5'], undefined]);
  const [a, b, c] = peer.issueReads();
  assert.equal(b.query.get('jql'), a.query.get('jql'));
  assert.equal(c.query.get('jql'), a.query.get('jql'));
  assert.equal(b.query.get('nextPageToken'), Buffer.from('2').toString('base64url'));
  assert.equal(c.query.get('nextPageToken'), Buffer.from('4').toString('base64url'));
  assert.equal(b.query.get('fields'), FIELDS);
  // The three reads share one set of confirmations (cached for a minute).
  assert.equal(peer.confirmations().filter((r) => r.path === '/rest/api/3/myself').length, 1);
});

test('U09.1 a token is percent-encoded and a query is sent as one parameter, not spliced', async (t) => {
  const { peer, reader } = await setup(t);
  peer.answer(ISSUE_LIST, (res) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ issues: [restIssue(1)], nextPageToken: 'a+b/c=&x', isLast: false })));
  const first = await reader.search(board());
  peer.answer(ISSUE_LIST, peer.json(200, { issues: [], isLast: true }));
  await first.next!();
  const second = peer.issueReads()[1];
  assert.equal(second.query.get('nextPageToken'), 'a+b/c=&x');
  assert.match(second.rawQuery, /nextPageToken=a%2Bb%2Fc%3D%26x$/);
});

test('U09.1 every confirmation and the list carry the owner login, and every request is a GET to the one host', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(1)]);
  await reader.search(board());
  assert.deepEqual(peer.requests.map((r) => r.path).sort(), ['/rest/agile/1.0/board/186/configuration', '/rest/api/3/filter/777', '/rest/api/3/myself', ISSUE_LIST].sort());
  for (const r of peer.requests) {
    assert.equal(r.method, 'GET');
    assert.equal(r.headers.authorization, BASIC);
  }
});

test('U09.1 a page decodes into tickets with the site\'s own link and normalised instants', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(7), restIssue(8, { fields: { resolution: { name: 'Done' }, status: { name: 'Closed', statusCategory: { key: 'done' } } } })]);
  const page = await reader.search(board({ hideFinished: false }));
  assert.deepEqual(page.items.map((i) => [i.site, i.id, i.key, i.summary, i.status, i.created, i.updated]), [
    ['ajdigital.atlassian.net', '30007', 'UMP-7', 'Fictional board issue 7', 'To Do', '2026-01-08T09:00:00.000Z', '2026-02-08T09:00:00.000Z'],
    ['ajdigital.atlassian.net', '30008', 'UMP-8', 'Fictional board issue 8', 'Closed', '2026-01-09T09:00:00.000Z', '2026-02-09T09:00:00.000Z'],
  ]);
});

// ------------------------------------------------------------------------------------------ confirmations

test('U09.2 an inaccessible board or filter, or another account, fails even when the issue list answers an empty page', async (t) => {
  const cases: Array<[string, (peer: RestPeer) => void, ReturnType<typeof failure>]> = [
    ['board 403', (p) => p.answer('/rest/agile/1.0/board/186/configuration', p.json(403, {})), failure('search', 'scope_unavailable')],
    ['board 404', (p) => p.answer('/rest/agile/1.0/board/186/configuration', p.json(404, {})), failure('search', 'scope_unavailable')],
    ['filter 404', (p) => p.answer('/rest/api/3/filter/777', p.json(404, {})), failure('search', 'scope_unavailable')],
    ['filter 403', (p) => p.answer('/rest/api/3/filter/777', p.json(403, {})), failure('search', 'scope_unavailable')],
    ['another account', (p) => p.answer('/rest/api/3/myself', p.json(200, { accountId: 'acct-someone-else' })), failure('search', 'account_mismatch')],
    ['no filter in the configuration', (p) => p.answer('/rest/agile/1.0/board/186/configuration', p.json(200, { id: 186 })), failure('search', 'malformed')],
    ['a filter id that is not a number', (p) => p.answer('/rest/agile/1.0/board/186/configuration', p.json(200, { filter: { id: '../x' } })), failure('search', 'malformed')],
    ['myself without an account', (p) => p.answer('/rest/api/3/myself', p.json(200, {})), failure('search', 'malformed')],
  ];
  for (const [name, change, expected] of cases) {
    const { peer, reader } = await setup(t);
    peer.setIssues(186, []); // Jira's answer for a board the login cannot see: an empty page
    change(peer);
    await assert.rejects(reader.search(board()), expected, name);
  }
});

test('U09.2 a failed confirmation is not kept: the next search reads it again, and a good one is kept for the next page', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(1), restIssue(2), restIssue(3)]);
  peer.answer('/rest/api/3/filter/777', peer.json(404, {}));
  await assert.rejects(reader.search(board()), failure('search', 'scope_unavailable'));
  peer.answer('/rest/api/3/filter/777', peer.json(200, { id: '777' }));
  const first = await reader.search(board());
  assert.equal(first.items.length, 2);
  const filterReads = () => peer.requests.filter((r) => r.path === '/rest/api/3/filter/777').length;
  const before = filterReads();
  await first.next!();
  assert.equal(filterReads(), before, 'the second page reuses the confirmation');
});

test('U09.2 the REST login is compared with the twg login of that moment: a changed twg login drops what was confirmed', async (t) => {
  const { peer, reader, fake } = await setup(t);
  peer.setIssues(186, [restIssue(1)]);
  await reader.search(board());
  fake.scenario(`(args, h) => args[0] === 'user' ? h.emit(h.me('acct-fictional-2')) : h.emit(h.page([], false))`);
  await reader.identity(); // the login changed: this is how the app learns it
  await assert.rejects(reader.search(board()), failure('search', 'account_mismatch'));
});

// ------------------------------------------------------------------------------------------ failure codes

test('U09.2 401, 403, 404, 429 with and without Retry-After, a redirect, malformed JSON, and a server error map to their codes', async (t) => {
  const answers: Array<[string, (p: RestPeer) => void, ReturnType<typeof failure>]> = [
    ['401', (p) => p.answer(ISSUE_LIST, p.json(401, {})), failure('search', 'signed_out')],
    ['403', (p) => p.answer(ISSUE_LIST, p.json(403, {})), failure('search', 'forbidden')],
    ['404', (p) => p.answer(ISSUE_LIST, p.json(404, {})), failure('search', 'scope_unavailable')],
    ['429 with delay', (p) => p.answer(ISSUE_LIST, p.json(429, {}, { 'retry-after': '17' })), failure('search', 'throttled', 17)],
    ['429 without delay', (p) => p.answer(ISSUE_LIST, p.json(429, {})), failure('search', 'throttled', undefined)],
    ['429 with a date', (p) => p.answer(ISSUE_LIST, p.json(429, {}, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' })), failure('search', 'throttled', undefined)],
    ['429 over an hour', (p) => p.answer(ISSUE_LIST, p.json(429, {}, { 'retry-after': '86400' })), failure('search', 'throttled', undefined)],
    ['500', (p) => p.answer(ISSUE_LIST, p.json(500, {})), failure('search', 'failed')],
    ['503', (p) => p.answer(ISSUE_LIST, p.json(503, {})), failure('search', 'failed')],
    ['not JSON', (p) => p.answer(ISSUE_LIST, p.json(200, '<html>not json</html>')), failure('search', 'malformed')],
    ['truncated JSON', (p) => p.answer(ISSUE_LIST, p.json(200, '{"issues": [')), failure('search', 'malformed')],
    ['a list that is not a list', (p) => p.answer(ISSUE_LIST, p.json(200, { issues: {} })), failure('search', 'malformed')],
  ];
  for (const [name, change, expected] of answers) {
    const { peer, reader } = await setup(t);
    change(peer);
    await assert.rejects(reader.search(board()), expected, name);
  }
});

test('U09.2 a redirect is refused and not followed, even to another host', async (t) => {
  const { peer, reader } = await setup(t);
  const other = await restPeer(t);
  peer.answer(ISSUE_LIST, (res) => void res.writeHead(302, { location: `${other.origin}/elsewhere` }).end());
  await assert.rejects(reader.search(board()), failure('search', 'failed'));
  assert.equal(other.requests.length, 0, 'the redirect target was never contacted');
});

test('U09.2 a redirect of a confirmation is refused too', async (t) => {
  const { peer, reader } = await setup(t);
  const other = await restPeer(t);
  peer.setIssues(186, []);
  peer.answer('/rest/api/3/myself', (res) => void res.writeHead(307, { location: `${other.origin}/rest/api/3/myself` }).end());
  await assert.rejects(reader.search(board()), failure('search', 'failed'));
  assert.equal(other.requests.length, 0);
});

test('U09.2 a peer that never answers ends at the deadline as timeout, and one that answers late is not waited for', async (t) => {
  const { peer, reader } = await setup(t, {}, { restTimeoutMs: 150 });
  peer.answer(ISSUE_LIST, () => {});
  const started = Date.now();
  await assert.rejects(reader.search(board()), failure('search', 'timeout'));
  assert.ok(Date.now() - started < 3000);
});

test('U09.2 a body that stops half way is a timeout, not a partial page', async (t) => {
  const { peer, reader } = await setup(t, {}, { restTimeoutMs: 200 });
  peer.answer(ISSUE_LIST, (res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"issues": [');
  });
  await assert.rejects(reader.search(board()), failure('search', 'timeout'));
});

test('U09.2 a connection that is refused is offline', async (t) => {
  const { peer } = await setup(t);
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const away = createTwgReader(parseConfig({ HOME: '/h', TWG_PATH: (await fakeTwg(t, withBoards([]))).path, JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, JIRA_VERIFIED_BOARDS: '186' }), {
    restOrigin: `http://127.0.0.1:${port}`,
  });
  await assert.rejects(away.search(board()), failure('search', 'offline'));
  assert.equal(peer.requests.length, 0);
});

test('U09.2 a body over the limit is rejected, never decoded', async (t) => {
  const fake = await fakeTwg(t, withBoards([]));
  const peer = await restPeer(t);
  const reader = createTwgReader(parseConfig({ HOME: '/h', TWG_PATH: fake.path, JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, JIRA_VERIFIED_BOARDS: '186' }), { restOrigin: peer.origin });
  // The limit is 16 MiB: send a little more.
  peer.answer(ISSUE_LIST, (res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`{"issues":[],"pad":"${'x'.repeat(16 * 1024 * 1024 + 10)}"}`);
  });
  await assert.rejects(reader.search(board()), failure('search', 'malformed'));
});

test('U09.2 one bad issue rejects the whole page; a page that says more is coming without a token is malformed', async (t) => {
  const bad: unknown[][] = [
    [restIssue(1), restIssue(2, { key: 'not a key' })],
    [restIssue(1), restIssue(2, { id: 'abc' })],
    [restIssue(1), restIssue(2, { fields: { created: 'yesterday' } })],
    [restIssue(1), restIssue(2, { fields: { summary: 5 } })],
    [restIssue(1), restIssue(2, { fields: { status: { name: 'x' } } })],
    [restIssue(1), restIssue(2, { fields: { resolution: 'Done' } })],
    [restIssue(1), { id: '30009', key: 'UMP-9' }],
    [restIssue(1), 'text'],
  ];
  for (const issues of bad) {
    const { peer, reader } = await setup(t);
    peer.answer(ISSUE_LIST, peer.json(200, { issues, isLast: true }));
    await assert.rejects(reader.search(board()), failure('search', 'malformed'), JSON.stringify(issues).slice(0, 60));
  }
  const pages: unknown[] = [
    { issues: [], isLast: false },
    { issues: [], nextPageToken: 'abc', isLast: true },
    { issues: [], nextPageToken: 5 },
    { issues: [], nextPageToken: 'has space' },
    { issues: [], isLast: 'yes' },
  ];
  for (const body of pages) {
    const { peer, reader } = await setup(t);
    peer.answer(ISSUE_LIST, peer.json(200, body));
    await assert.rejects(reader.search(board()), failure('search', 'malformed'), JSON.stringify(body));
  }
});

test('U09.2 after a throttled answer no REST read and no child is made until the delay has passed (one gate for both routes)', async (t) => {
  let now = 1_000_000;
  const { peer, reader, fake } = await setup(t, {}, { now: () => now });
  peer.setIssues(186, [restIssue(1)]);
  peer.answer(ISSUE_LIST, peer.json(429, {}, { 'retry-after': '9' }));
  await assert.rejects(reader.search(board()), failure('search', 'throttled', 9));
  const requests = peer.requests.length;
  const children = fake.calls().length;
  now += 4000;
  await assert.rejects(reader.search(board()), failure('search', 'throttled', 5));
  await assert.rejects(reader.identity(), failure('identity', 'throttled', 5), 'the twg route waits too');
  assert.equal(peer.requests.length, requests, 'no REST read while the delay runs');
  assert.equal(fake.calls().length, children, 'no child while the delay runs');
  now += 6000;
  peer.answer(ISSUE_LIST, peer.json(200, { issues: [restIssue(1)], isLast: true }));
  assert.equal((await reader.search(board())).items.length, 1);
});

test('U09.2 a throttle from the twg side holds the REST route too', async (t) => {
  let now = 5_000_000;
  const { peer, reader, fake } = await setup(t, {}, { now: () => now });
  fake.scenario(`(args, h) => h.fail(429, 'TWG_RATE_LIMITED', 'x (retry-after=20)')`);
  await assert.rejects(reader.identity(), failure('identity', 'throttled', 20));
  await assert.rejects(reader.search(board()), failure('search', 'throttled', 20));
  assert.equal(peer.requests.length, 0);
});

test('U09.2 a caller that gives up stops the page without ending the shared confirmation for the next caller', async (t) => {
  const { peer, reader } = await setup(t);
  peer.setIssues(186, [restIssue(1)]);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  peer.answer('/rest/api/3/filter/777', (res) => void held.then(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"777"}')));
  const controller = new AbortController();
  const gone = reader.search(board(), controller.signal);
  const next = reader.search(board());
  await new Promise((r) => setTimeout(r, 80));
  controller.abort();
  await assert.rejects(gone, aborted);
  release();
  assert.equal((await next).items.length, 1);
  assert.equal(peer.requests.filter((r) => r.path === '/rest/api/3/filter/777').length, 1, 'one shared read served both');
});

// ---------------------------------------------------------------------------------------------- availability

test('U09.3 no credentials, or an ID not in JIRA_VERIFIED_BOARDS: a board search is board_unavailable with zero requests and zero children', async (t) => {
  const cases: Array<[string, Record<string, string>]> = [
    ['not verified', { JIRA_VERIFIED_BOARDS: '' }],
    ['another board verified', { JIRA_VERIFIED_BOARDS: '268' }],
  ];
  for (const [name, env] of cases) {
    const { peer, reader, fake } = await setup(t, env);
    await assert.rejects(reader.search(board()), failure('search', 'board_unavailable'), name);
    assert.equal(peer.requests.length, 0, name);
    assert.equal(fake.calls().length, 0, name);
  }
  // No credentials at all: the verified list alone never enables a board.
  const fake = await fakeTwg(t, withBoards([]));
  const peer = await restPeer(t);
  const reader = createTwgReader({ ...parseConfig({ HOME: '/h', TWG_PATH: fake.path, JIRA_VERIFIED_BOARDS: '186' }) }, { restOrigin: peer.origin });
  await assert.rejects(reader.search(board()), failure('search', 'board_unavailable'));
  assert.deepEqual([peer.requests.length, fake.calls().length], [0, 0]);
});

test('U09.3 a board search never falls back to the project-wide search', async (t) => {
  const { peer, reader, fake } = await setup(t, { JIRA_VERIFIED_BOARDS: '' });
  peer.setIssues(186, [restIssue(1)]);
  await assert.rejects(reader.search(board()), (err) => err instanceof Failure && err.code === 'board_unavailable');
  assert.equal(fake.calls().filter((c) => c.args[1] === 'workitem').length, 0, 'no twg search was made for it');
});

test('U09.3 project-wide unassigned is still a project search, read through twg and labelled as no board', async (t) => {
  const { peer, reader, fake } = await setup(t, { JIRA_VERIFIED_BOARDS: '' }, {}, withBoards([], `h.emit(h.page([h.issue(1), h.issue(2)], false))`));
  const query: IssueQuery = { scope: { kind: 'all' }, relationship: 'unassigned', sort: 'created', hideFinished: true };
  const page = await reader.search(query);
  assert.deepEqual(keys(page.items), ['UMP-1', 'UMP-2']);
  const [call] = fake.calls().filter((c) => c.args[1] === 'workitem');
  assert.equal(call.args.find((a) => a.startsWith('--jql=')), `--jql=assignee IS EMPTY AND ${HIDE} ORDER BY created DESC, key DESC`);
  assert.equal(peer.requests.length, 0, 'no REST request');
});

// --------------------------------------------------------------------------------------------- the board list

const BOARDS = [
  { id: 186, name: 'UMP Kanban', type: 'kanban', key: 'UMP' },
  { id: 268, name: 'UMP Scrum', type: 'scrum', key: 'UMP' },
  { id: 301, name: 'Personal board', type: 'scrum' },
];

test('U09.4 boards: with credentials, only a verified ID is available; the type never decides; the others say why', async (t) => {
  const { reader, fake } = await setup(t, { JIRA_VERIFIED_BOARDS: '268' }, {}, withBoards(BOARDS));
  const boards = await reader.boards();
  assert.deepEqual(
    boards.map((b) => [b.id, b.name, b.type, b.projectKey, b.available, b.reason]),
    [
      [186, 'UMP Kanban', 'kanban', 'UMP', false, 'not_verified'],
      [268, 'UMP Scrum', 'scrum', 'UMP', true, undefined],
      [301, 'Personal board', 'scrum', undefined, false, 'not_verified'],
    ],
  );
  assert.deepEqual(fake.calls().map((c) => c.args.slice(0, 3)), [['jira', 'board', 'query']]);
});

test('U09.4 boards: without credentials every board is unavailable for that reason, even one named in JIRA_VERIFIED_BOARDS', async (t) => {
  const fake = await fakeTwg(t, withBoards(BOARDS));
  const reader = createTwgReader(parseConfig({ HOME: '/h', TWG_PATH: fake.path, JIRA_VERIFIED_BOARDS: '186' }));
  const boards = await reader.boards();
  assert.deepEqual(boards.map((b) => [b.id, b.available, b.reason]), [[186, false, 'no_credentials'], [268, false, 'no_credentials'], [301, false, 'no_credentials']]);
});

test('U09.4 boards: every page is read, and the paging arguments are the ones twg takes', async (t) => {
  const many = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `Board ${i + 1}`, type: i % 2 ? 'kanban' : 'scrum' }));
  const { reader, fake } = await setup(t, {}, {}, withBoards(many));
  const boards = await reader.boards();
  assert.equal(boards.length, 120);
  assert.deepEqual(boards.map((b) => b.id), many.map((b) => b.id));
  const reads = fake.calls().map((c) => c.args);
  assert.deepEqual(reads.map((a) => a.find((x) => x.startsWith('--start-at'))), ['--start-at=0', '--start-at=50', '--start-at=100']);
  assert.ok(reads.every((a) => a.includes('--max-results=50') && a.slice(0, 3).join(' ') === 'jira board query'));
});

test('U09.4 boards: a page that does not decode, repeats an ID or does not advance is malformed, never a partial list', async (t) => {
  const bad: string[] = [
    `(args, h) => h.emit({ ...h.boards([{ id: 1, name: 'A', type: 'scrum' }], args), data: { boards: [{ id: 1, name: 'A', type: 'scrum' }, { id: 1, name: 'B', type: 'scrum' }], total: 2, startAt: 0, maxResults: 50, isLast: true } })`,
    `(args, h) => h.emit({ ...h.boards([], args), data: { boards: [], total: 9, startAt: 0, maxResults: 50, isLast: false } })`,
    `(args, h) => h.emit({ ...h.boards([], args), data: { boards: [{ id: 'x', name: 'A', type: 'scrum' }], total: 1, startAt: 0, maxResults: 50, isLast: true } })`,
    `(args, h) => h.emit({ ...h.boards([], args), data: { boards: [{ id: 5, name: '', type: 'scrum' }], total: 1, startAt: 0, maxResults: 50, isLast: true } })`,
    `(args, h) => h.emit({ ...h.boards([], args), data: { boards: [{ id: 5, name: 'A', type: 'Scrum Board!' }], total: 1, startAt: 0, maxResults: 50, isLast: true } })`,
    `(args, h) => h.emit({ ...h.boards([{ id: 5, name: 'A', type: 'scrum' }], args), data: { boards: [{ id: 5, name: 'A', type: 'scrum' }], total: 1, startAt: 3, maxResults: 50, isLast: true } })`,
    `(args, h) => h.emit({ ...h.boards([], args), command: 'jira.space.query' })`,
    `(args, h) => h.emit({ ...h.boards([], args), request: { site: 'other.example.net' } })`,
  ];
  for (const scenario of bad) {
    const { reader } = await setup(t, {}, {}, `(args, h) => args[1] === 'board' ? (${scenario})(args, h) : h.emit(h.me('acct-fictional-1'))`);
    await assert.rejects(reader.boards(), failure('boards', 'malformed'), scenario.slice(0, 90));
  }
});

test('U09.4 boards: a twg failure names the boards operation', async (t) => {
  const { reader } = await setup(t, {}, {}, `(args, h) => h.fail(401, 'AUTH_REQUIRED', 'x')`);
  await assert.rejects(reader.boards(), failure('boards', 'signed_out'));
});

// ------------------------------------------------------------------------------------------------ secrets

test('U09.6 neither the email, the token nor the header reaches a twg child, a Failure or a printed config', async (t) => {
  const { peer, reader, fake } = await setup(t, {}, {}, withBoards(BOARDS));
  peer.setIssues(186, [restIssue(1)]);
  await reader.boards();
  await reader.identity();
  await reader.search(board());
  const sent = JSON.stringify(fake.calls());
  for (const secret of [EMAIL, TOKEN, BASIC, Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')]) assert.ok(!sent.includes(secret), 'a twg child saw a secret');
  for (const call of fake.calls()) assert.deepEqual(Object.keys(call.env).filter((k) => k.startsWith('JIRA_')), [], 'no JIRA_ variable in a child');

  const config = parseConfig({ HOME: '/h', JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN });
  const shown = `${JSON.stringify(config)} ${String(config)} ${JSON.stringify(config.credentials)}`;
  for (const secret of [EMAIL, TOKEN, 'owner']) assert.ok(!shown.includes(secret), 'the config shows a secret');

  peer.answer(ISSUE_LIST, peer.json(403, { message: `no access for ${EMAIL}` }));
  const err = await reader.search(board()).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof Failure);
  const text = `${err.message} ${JSON.stringify(err)} ${err.stack}`;
  for (const secret of [EMAIL, TOKEN, BASIC]) assert.ok(!text.includes(secret), 'a failure carries a secret');
});

test('U09.6 a Jira error body, a cursor and a summary never become part of a failure', async (t) => {
  const { peer, reader } = await setup(t);
  peer.answer(ISSUE_LIST, peer.json(500, { errorMessages: ['SENTINEL-BODY-TEXT UMP-1 summary'] }));
  const err = await reader.search(board()).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof Failure);
  assert.ok(!JSON.stringify(err).includes('SENTINEL-BODY-TEXT') && !err.message.includes('SENTINEL-BODY-TEXT'));
});
