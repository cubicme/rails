// The dashboard's HTTP API over real sockets (unit 3). The reader is the in-memory fake, the view store
// is the real one on a temporary folder, and the Rails lists come from a loopback peer.

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FailureCode, IssueQuery } from '../src/domain';
import { getRailsList } from '../src/server/rails';
import { ViewError } from '../src/server/viewStore';
import { DEFAULT_VIEWS, type View } from '../src/views';
import { startApp, type Answer, type Harness } from './appHarness';
import { OTHER } from './fakeReader';
import { closedPort } from './railsPeer';

const [UMP_CREATED, ALL_CREATED] = DEFAULT_VIEWS.map((v) => v.query);

const keys = (answer: Answer): string[] => answer.json.items.map((i: { key: string }) => i.key);

/** Ask for the first page of a query, then follow `next` until it is absent. Returns the keys of every page. */
async function readAll(h: Harness, query: IssueQuery): Promise<string[][]> {
  const pages: string[][] = [];
  let answer = await h.post('issues', { query });
  for (let guard = 0; guard < 20; guard++) {
    assert.equal(answer.status, 200, answer.text);
    pages.push(keys(answer));
    if (answer.json.next === undefined) return pages;
    answer = await h.post('issues/more', { next: answer.json.next });
  }
  throw new Error('the list did not end');
}

const session = async (h: Harness) => {
  const answer = await h.get('session');
  assert.equal(answer.status, 200, answer.text);
  return answer.json as { site: string; account: string; railsWebUrl: string; views: View[]; selectedId: string };
};

// ---------------------------------------------------------------------------------------------- acceptance 1

test('U03.1 session returns the three default views in order, the first selected, and the account tag', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  assert.deepEqual(s.views.map((v) => v.name), ['Created by me · UMP', 'Created by me · All', 'Assigned to me · UMP + AJNOW']);
  assert.equal(s.selectedId, s.views[0].id);
  assert.equal(s.site, 'ajdigital.atlassian.net');
  assert.equal(s.railsWebUrl, 'http://localhost:5173');
  assert.equal(s.account, h.tag());
  assert.deepEqual(Object.keys(s).sort(), ['account', 'railsWebUrl', 'selectedId', 'site', 'views']);
});

test('U03.1 each default view lists the rows the dataset implies, in order, page by page, without duplicates', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  // Written by hand from the table in fakeReader.ts. Done and resolved issues are hidden; created views sort
  // by creation date and the assignment view by update date, newest first.
  const expected = [
    [['UMP-6', 'UMP-2'], ['UMP-1']],
    [['OTHER-1', 'AJNOW-1'], ['UMP-6', 'UMP-2'], ['UMP-1']],
    [['UMP-5', 'AJNOW-1'], ['UMP-2']],
  ];
  for (const [i, view] of s.views.entries()) assert.deepEqual(await readAll(h, view.query), expected[i], view.name);
  const flat = (await readAll(h, ALL_CREATED)).flat();
  assert.equal(new Set(flat).size, flat.length, 'no duplicates across pages');
});

test('U03.1 the controls change the answer: visibility, sort and relationship', async (t) => {
  const h = await startApp(t);
  assert.deepEqual((await readAll(h, { ...UMP_CREATED, hideFinished: false })).flat(), ['UMP-6', 'UMP-4', 'UMP-3', 'UMP-2', 'UMP-1']);
  assert.deepEqual((await readAll(h, { ...UMP_CREATED, sort: 'updated' })).flat(), ['UMP-6', 'UMP-1', 'UMP-2']);
  // A projects scope with the relationship unassigned returns rows.
  assert.deepEqual((await readAll(h, { ...UMP_CREATED, relationship: 'unassigned' })).flat(), ['UMP-6', 'UMP-1']);
});

test('U03.1 an issue answer holds the rows and an opaque token, not the reader\'s cursor', async (t) => {
  const h = await startApp(t);
  const first = await h.post('issues', { query: ALL_CREATED });
  assert.deepEqual(Object.keys(first.json).sort(), ['items', 'next']);
  assert.match(first.json.next, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(Object.keys(first.json.items[0]).sort(), ['created', 'id', 'key', 'site', 'status', 'summary', 'updated']);
  const last = await readAll(h, { ...ALL_CREATED, scope: { kind: 'projects', keys: ['AJNOW' as never] } });
  assert.deepEqual(last.flat(), ['AJNOW-1'], 'AJNOW-2 and AJNOW-3 were created by another account');
});

test('U03.1 projects lists the visible projects', async (t) => {
  const h = await startApp(t);
  const answer = await h.get('projects');
  assert.deepEqual(answer.json, [
    { key: 'AJNOW', name: 'AJNOW project' },
    { key: 'OTHER', name: 'OTHER project' },
    { key: 'UMP', name: 'UMP project' },
  ]);
});

// ---------------------------------------------------------------------------------------------- acceptance 2

const STATUS: [FailureCode, number][] = [
  ['signed_out', 401],
  ['forbidden', 403],
  ['scope_unavailable', 404],
  ['board_unavailable', 404],
  ['account_changed', 409],
  ['account_mismatch', 409],
  ['throttled', 429],
  ['malformed', 502],
  ['failed', 502],
  ['offline', 503],
  ['cli_missing', 503],
  ['timeout', 504],
];

test('U03.2 a reader failure of each code gives its status and code and never an empty list', async (t) => {
  for (const [code, status] of STATUS) {
    const h = await startApp(t);
    h.fake.fail('search', code);
    const first = await h.post('issues', { query: UMP_CREATED });
    assert.deepEqual([first.status, first.json.error, first.json.items], [status, code, undefined], `issues ${code}`);

    const page = await h.post('issues', { query: ALL_CREATED });
    h.fake.fail('next', code);
    const more = await h.post('issues/more', { next: page.json.next });
    assert.deepEqual([more.status, more.json.error, more.json.items], [status, code, undefined], `more ${code}`);

    h.fake.fail('identity', code);
    const ses = await h.get('session');
    assert.deepEqual([ses.status, ses.json.error, ses.json.views], [status, code, undefined], `session ${code}`);

    h.fake.fail('projects', code);
    const projects = await h.get('projects');
    assert.deepEqual([projects.status, projects.json.error], [status, code], `projects ${code}`);
  }
});

test('U03.2 a throttled answer carries the delay in the body and in retry-after', async (t) => {
  const h = await startApp(t);
  h.fake.fail('search', 'throttled', 17);
  const answer = await h.post('issues', { query: ALL_CREATED });
  assert.deepEqual([answer.status, answer.json], [429, { error: 'throttled', retryAfterSeconds: 17 }]);
  assert.equal(answer.headers['retry-after'], '17');
});

test('U03.2 an error that is not a Failure is a 500 with no text, here and in the log', async (t) => {
  const h = await startApp(t);
  h.fake.crash('search', new TypeError('SENTINEL-INTERNAL-TEXT /secret/path'));
  const answer = await h.post('issues', { query: ALL_CREATED });
  assert.deepEqual([answer.status, answer.json], [500, { error: 'internal' }]);
  assert.ok(!JSON.stringify(h.logs).includes('SENTINEL'));
});

test('U03.2 the Rails lists are trimmed, and a failed list names its own failure', async (t) => {
  const h = await startApp(t);
  const contexts = await h.get('contexts');
  assert.deepEqual(contexts.json, [
    { id: 'c1', name: 'Context one', cwd: '/work/one' },
    { id: 'c2', name: 'Personal', cwd: '/work/two', personal: true },
  ]);
  const workflows = await h.get('workflows');
  assert.deepEqual(workflows.json, [{ id: 'w1', name: 'Workflow one' }, { id: 'w2', name: 'Workflow two' }]);
  assert.ok(!contexts.text.includes('PRIVATE') && !workflows.text.includes('PRIVATE'));

  const closed = await closedPort();
  const down = await startApp(t, { rails: { list: (name, signal) => getRailsList(`${closed}/api`, name, { signal }), start: async () => ({ kind: 'offline' }) } });
  for (const list of ['contexts', 'workflows']) {
    const answer = await down.get(list);
    assert.deepEqual([answer.status, answer.json], [503, { error: 'offline' }], list);
  }
});

test('U03.2 a Rails list that is not a list of rows with the needed fields is malformed, never a short list', async (t) => {
  const bad = (rows: unknown[]) => ({ list: async () => rows, start: async () => ({ kind: 'offline' as const }) });
  for (const rows of [[{ id: 'c1' }], [{ id: 1, name: 'x', cwd: '/x' }], [null], ['text'], [{ id: 'c1', name: 'x' }]]) {
    const h = await startApp(t, { rails: bad(rows) });
    const answer = await h.get('contexts');
    assert.deepEqual([answer.status, answer.json], [502, { error: 'malformed' }], JSON.stringify(rows));
  }
});

// ---------------------------------------------------------------------------------------------- acceptance 3

test('U03.3 a token is reusable after a failed more, and an unknown or malformed token is refused', async (t) => {
  const h = await startApp(t);
  const first = await h.post('issues', { query: ALL_CREATED });
  const token = first.json.next;
  h.fake.fail('next', 'offline');
  assert.equal((await h.post('issues/more', { next: token })).status, 503);
  const retry = await h.post('issues/more', { next: token });
  assert.deepEqual([retry.status, keys(retry)], [200, ['UMP-6', 'UMP-2']]);
  assert.equal((await h.post('issues/more', { next: token })).status, 200, 'the token stays valid for another ask');

  const unknown = await h.post('issues/more', { next: 'AAAAAAAAAAAAAAAAAAAAAA' });
  assert.deepEqual([unknown.status, unknown.json], [410, { error: 'list_expired' }]);
  const calls = h.fake.count('next');
  for (const bad of ['x', '', 'has space token 123456', 7, null]) assert.equal((await h.post('issues/more', { next: bad })).status, 400, String(bad));
  assert.equal(h.fake.count('next'), calls);
});

test('U03.3 only the newest 256 tokens are kept', async (t) => {
  const h = await startApp(t);
  const tokens: string[] = [];
  for (let i = 0; i < 257; i++) tokens.push((await h.post('issues', { query: ALL_CREATED })).json.next);
  assert.equal((await h.post('issues/more', { next: tokens[0] })).status, 410, 'the oldest was dropped');
  assert.equal((await h.post('issues/more', { next: tokens[1] })).status, 200);
  assert.equal((await h.post('issues/more', { next: tokens[256] })).status, 200);
});

// ---------------------------------------------------------------------------------------------- acceptance 4

test('U03.4 a body with query text or an unknown field is a 400 and the reader is not called', async (t) => {
  const h = await startApp(t);
  const bodies: unknown[] = [
    { query: ALL_CREATED, jql: 'project = UMP' },
    { query: { ...ALL_CREATED, jql: 'project = UMP' } },
    { query: { ...ALL_CREATED, scope: { kind: 'projects', keys: ['UMP'], jql: 'x' } } },
    { query: { ...ALL_CREATED, text: 'x' } },
    { jql: 'project = UMP' },
    { query: 'project = UMP' },
    {},
    [],
    'not json',
    '',
    { query: { ...ALL_CREATED, relationship: 'reporter' } },
    { query: { ...ALL_CREATED, sort: 'priority' } },
    { query: { ...ALL_CREATED, hideFinished: 'yes' } },
    { query: { ...ALL_CREATED, scope: { kind: 'projects', keys: ['ump'] } } },
    { query: { ...ALL_CREATED, scope: { kind: 'projects', keys: [] } } },
    { query: { ...ALL_CREATED, scope: { kind: 'board', boardId: 186, boardName: 'B' } } },
  ];
  for (const body of bodies) {
    const answer = await h.post('issues', body);
    assert.deepEqual([answer.status, answer.json?.error], [400, 'invalid'], JSON.stringify(body));
  }
  assert.equal(h.fake.count('search'), 0);
  assert.equal((await h.post('issues/more', { next: 'AAAAAAAAAAAAAAAAAAAAAA', jql: 'x' })).status, 400);
});

test('U03.4 a valid board scope is 404 board_unavailable without a read, and a saved board view is kept', async (t) => {
  const h = await startApp(t);
  const board: IssueQuery = { scope: { kind: 'board', boardId: 186, boardName: 'Synthetic board' }, relationship: 'unassigned', sort: 'created', hideFinished: true };
  const direct = await h.post('issues', { query: board });
  assert.deepEqual([direct.status, direct.json], [404, { error: 'board_unavailable' }]);

  const s = await session(h);
  const saved = await h.post('views', { account: s.account, view: { name: 'Board view', query: board } });
  assert.equal(saved.status, 200, saved.text);
  const reloaded = await session(h);
  const view = reloaded.views.find((v) => v.name === 'Board view');
  assert.deepEqual(view?.query, board, 'the view is stored');
  const fromView = await h.post('issues', { query: view?.query });
  assert.deepEqual([fromView.status, fromView.json], [404, { error: 'board_unavailable' }]);
  assert.equal(h.fake.count('search'), 0, 'the reader was never asked');
});

test('U03.4 a project the account cannot see is scope_unavailable, not an empty list', async (t) => {
  const h = await startApp(t);
  const answer = await h.post('issues', { query: { ...UMP_CREATED, scope: { kind: 'projects', keys: ['SECRET'] } } });
  assert.deepEqual([answer.status, answer.json], [404, { error: 'scope_unavailable' }]);
});

// ---------------------------------------------------------------------------------------------- acceptance 5

const viewsFile = (h: Harness, tag: string) => path.join(h.dataDir, 'views', `${tag}.json`);

test('U03.5 views can be created, renamed, selected and removed, and each answer is the whole stored file', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const query = { ...ALL_CREATED, sort: 'updated' as const };

  const created = await h.post('views', { account: s.account, view: { name: '  Mine  ', query } });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(Object.keys(created.json).sort(), ['selectedId', 'version', 'views']);
  assert.equal(created.json.views.length, 4);
  const mine = created.json.views[3];
  assert.deepEqual([mine.name, mine.query], ['Mine', query]);
  assert.equal(created.json.selectedId, s.selectedId, 'creating does not move the selection');

  const renamed = await h.put(`views/${mine.id}`, { account: s.account, view: { name: 'Renamed', query: UMP_CREATED } });
  assert.deepEqual([renamed.json.views[3].name, renamed.json.views[3].query, renamed.json.views[3].id], ['Renamed', UMP_CREATED, mine.id]);

  const selected = await h.put('selection', { account: s.account, id: mine.id });
  assert.equal(selected.json.selectedId, mine.id);

  const removed = await h.del(`views/${mine.id}`, { account: s.account });
  assert.equal(removed.json.views.length, 3);
  assert.equal(removed.json.selectedId, s.views[0].id, 'removing the selected view selects the first');

  assert.deepEqual(JSON.parse(await readFile(viewsFile(h, s.account), 'utf8')), removed.json, 'the answer is the file');
  assert.deepEqual((await session(h)).views, removed.json.views);
});

test('U03.5 a write with a stale account is 409 account_changed and the file does not change', async (t) => {
  const h = await startApp(t);
  const old = await session(h);
  const before = await readFile(viewsFile(h, old.account), 'utf8');

  h.fake.login(OTHER);
  const fresh = await session(h);
  assert.notEqual(fresh.account, old.account);

  const writes = [
    () => h.post('views', { account: old.account, view: { name: 'X', query: ALL_CREATED } }),
    () => h.put(`views/${old.views[0].id}`, { account: old.account, view: { name: 'X', query: ALL_CREATED } }),
    () => h.del(`views/${old.views[0].id}`, { account: old.account }),
    () => h.put('selection', { account: old.account, id: old.views[1].id }),
  ];
  for (const write of writes) {
    const answer = await write();
    assert.deepEqual([answer.status, answer.json], [409, { error: 'account_changed' }]);
  }
  assert.equal(await readFile(viewsFile(h, old.account), 'utf8'), before, 'the old account file is byte for byte the same');
  // The new account has its own file and its own defaults, and accepts its own writes.
  assert.equal((await h.post('views', { account: fresh.account, view: { name: 'New login', query: ALL_CREATED } })).status, 200);
  assert.equal(await readFile(viewsFile(h, old.account), 'utf8'), before);
});

test('U03.5 the account of the last session is trusted for five minutes, then read again', async (t) => {
  let clock = 1_000_000;
  const h = await startApp(t, { now: () => clock });
  const old = await session(h);
  const body = { account: old.account, view: { name: 'X', query: ALL_CREATED } };

  const reads = h.fake.count('identity');
  clock += 4 * 60_000;
  assert.equal((await h.post('views', body)).status, 200, 'inside the window the cached account is used');
  assert.equal(h.fake.count('identity'), reads, 'and no identity was read');

  h.fake.login(OTHER);
  clock += 2 * 60_000;
  const late = await h.post('views', body);
  assert.deepEqual([late.status, late.json], [409, { error: 'account_changed' }]);
  assert.equal(h.fake.count('identity'), reads + 1);
});

test('U03.5 a write needs a well-formed account, and no field outside the contract', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const view = { name: 'X', query: ALL_CREATED };
  const cases: [string, unknown][] = [
    ['no account', { view }],
    ['short account', { account: 'abc', view }],
    ['account not a string', { account: 7, view }],
    ['extra field', { account: s.account, view, jql: 'x' }],
    ['query text instead of a view', { account: s.account, view: { name: 'X', query: 'project = UMP' } }],
    ['a client-made id', { account: s.account, view: { id: 'mine', name: 'X', query: ALL_CREATED } }],
    ['an empty name', { account: s.account, view: { name: ' ', query: ALL_CREATED } }],
    ['not an object', []],
  ];
  for (const [label, body] of cases) {
    const answer = await h.post('views', body);
    assert.deepEqual([answer.status, answer.json?.error], [400, 'invalid'], label);
  }
  assert.equal((await session(h)).views.length, 3, 'nothing was stored');
});

test('U03.5 view errors have their own answers', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const view = { name: 'X', query: ALL_CREATED };

  assert.deepEqual((await h.put('views/nothing', { account: s.account, view })).json, { error: 'view_not_found' });
  assert.equal((await h.put('views/nothing', { account: s.account, view })).status, 404);
  assert.equal((await h.del('views/nothing', { account: s.account })).status, 404);
  assert.deepEqual((await h.put('selection', { account: s.account, id: 'nothing' })).status, 404);
  assert.equal((await h.put('selection', { account: s.account, id: 7 })).status, 400);
  const broken = await h.send({ method: 'PUT', path: '/jira/api/views/%E0%A4%A', body: { account: s.account, view } });
  assert.deepEqual([broken.status, broken.json], [404, { error: 'not_found' }], 'a broken escape is no route');

  await h.del(`views/${s.views[0].id}`, { account: s.account });
  await h.del(`views/${s.views[1].id}`, { account: s.account });
  const last = await h.del(`views/${s.views[2].id}`, { account: s.account });
  assert.deepEqual([last.status, last.json], [409, { error: 'last_view' }]);
  assert.equal((await session(h)).views.length, 1, 'one view is always left');
});

test('U03.5 the 101st view is 409 too_many', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  for (let i = 3; i < 100; i++) assert.equal((await h.post('views', { account: s.account, view: { name: `v${i}`, query: ALL_CREATED } })).status, 200, `view ${i}`);
  const over = await h.post('views', { account: s.account, view: { name: 'over', query: ALL_CREATED } });
  assert.deepEqual([over.status, over.json], [409, { error: 'too_many' }]);
  assert.equal((await session(h)).views.length, 100);
});

test('U03.5 a store failure is a 500 storage_failed with no path or text, and a failed first read never returns defaults', async (t) => {
  const failing = (error: unknown) => {
    const reject = async () => {
      throw error;
    };
    return { read: reject, create: reject, update: reject, remove: reject, select: reject };
  };
  for (const error of [new Error('EACCES: permission denied, open /SENTINEL/secret/path'), new ViewError('invalid_tag')]) {
    const h = await startApp(t, { views: failing(error) });
    const tag = h.tag();
    const answers = [
      await h.get('session'),
      await h.post('views', { account: tag, view: { name: 'X', query: ALL_CREATED } }),
      await h.put('views/a', { account: tag, view: { name: 'X', query: ALL_CREATED } }),
      await h.del('views/a', { account: tag }),
      await h.put('selection', { account: tag, id: 'a' }),
    ];
    for (const answer of answers) assert.deepEqual([answer.status, answer.json], [500, { error: 'storage_failed' }]);
    assert.ok(!JSON.stringify([h.answers, h.logs]).includes('SENTINEL'));
  }

  // The real store in a folder it cannot create: the first read fails and the session does not invent defaults.
  const root = await mkdtemp(path.join(os.tmpdir(), 'jira-app-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'blocker');
  await writeFile(file, 'a file, not a folder');
  const h = await startApp(t, { dataDir: path.join(file, 'data') });
  const answer = await h.get('session');
  assert.deepEqual([answer.status, answer.json], [500, { error: 'storage_failed' }]);
});

// ---------------------------------------------------------------------------------------------- acceptance 6

test('U03.6 a Host outside the dashboard and the Rails web host is 403, for the API and for the tab', async (t) => {
  const h = await startApp(t, { ui: (_req, res) => res.writeHead(200).end('tab') });
  for (const host of ['evil.example', 'evil.example:80', '127.0.0.1:1', 'localhost', '127.0.0.1.evil.example']) {
    const api = await h.get('session', { host });
    assert.deepEqual([api.status, api.json?.error], [403, 'forbidden_host'], `api ${host}`);
    const tab = await h.send({ method: 'GET', path: '/jira/', headers: { host } });
    assert.deepEqual([tab.status, tab.text.includes('tab')], [403, false], `tab ${host}`);
  }
  assert.equal(h.fake.count('identity'), 0);
  for (const host of [`127.0.0.1:${h.port}`, `localhost:${h.port}`, `LOCALHOST:${h.port}`, 'localhost:5173']) assert.equal((await h.get('session', { host })).status, 200, host);
  assert.equal((await h.send({ method: 'GET', path: '/jira/', headers: { host: `127.0.0.1:${h.port}` } })).text, 'tab');
});

test('U03.6 an Origin outside the dashboard and the Rails web origin is 403 and nothing is read or changed', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const reads = h.fake.calls.length;
  for (const origin of ['http://evil.example', 'null', 'https://localhost:5173', `http://127.0.0.1:${h.port + 1}`, 'http://localhost:5174']) {
    const get = await h.get('session', { origin });
    assert.deepEqual([get.status, get.json.error], [403, 'forbidden_origin'], origin);
    const post = await h.post('issues', { query: ALL_CREATED }, { origin });
    assert.equal(post.status, 403, origin);
    const write = await h.post('views', { account: s.account, view: { name: 'X', query: ALL_CREATED } }, { origin });
    assert.equal(write.status, 403, origin);
  }
  assert.equal(h.fake.calls.length, reads);
  assert.equal((await session(h)).views.length, 3);
  for (const origin of [`http://127.0.0.1:${h.port}`, `http://localhost:${h.port}`, 'http://localhost:5173']) assert.equal((await h.get('session', { origin })).status, 200, origin);
});

test('U03.6 a write without a JSON content type is 415, and the reader is not called', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const reads = h.fake.calls.length;
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp', 'multipart/form-data', null]) {
    const headers = { 'content-type': type };
    const answers = [
      await h.post('issues', { query: ALL_CREATED }, headers),
      await h.post('views', { account: s.account, view: { name: 'X', query: ALL_CREATED } }, headers),
      await h.put('selection', { account: s.account, id: s.views[1].id }, headers),
      await h.del(`views/${s.views[0].id}`, { account: s.account }, headers),
    ];
    for (const answer of answers) assert.deepEqual([answer.status, answer.json.error], [415, 'unsupported_media_type'], String(type));
  }
  assert.equal(h.fake.calls.length, reads);
  assert.equal((await h.post('issues', { query: ALL_CREATED }, { 'content-type': 'Application/JSON; charset=utf-8' })).status, 200);
});

test('U03.6 unknown paths and wrong methods are refused, and no answer has a CORS header', async (t) => {
  const h = await startApp(t);
  assert.equal((await h.get('nothing')).status, 404);
  assert.equal((await h.get('views/a/b')).status, 404);
  assert.equal((await h.send({ method: 'GET', path: '/jira/api' })).status, 404, 'the ui handler is absent here');
  assert.equal((await h.get('issues')).status, 405);
  assert.equal((await h.put('session', {})).status, 405);
  assert.equal((await h.post('views/a', {})).status, 405);
  assert.equal((await h.send({ method: 'OPTIONS', path: '/jira/api/issues', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' } })).status, 405, 'no preflight is ever answered');
  assert.equal((await h.send({ method: 'OPTIONS', path: '/jira/api/issues', headers: { origin: 'http://evil.example' } })).status, 403);
  await h.get('session', { origin: 'http://evil.example' });
  await h.post('issues', {}, { 'content-type': 'text/plain' });
  await h.get('session', { origin: 'http://localhost:5173' });
  assert.ok(h.answers.length >= 10);
  for (const answer of h.answers) {
    assert.deepEqual(Object.keys(answer.headers).filter((name) => name.startsWith('access-control-')), [], 'no CORS header');
    assert.equal(answer.headers['cache-control'], 'no-store');
  }
});

test('U03.6 a body over 256 KiB is 413 and is not read', async (t) => {
  const h = await startApp(t);
  const answer = await h.post('issues', `{"query":${JSON.stringify('x'.repeat(300 * 1024))}}`);
  assert.deepEqual([answer.status, answer.json], [413, { error: 'too_large' }]);
  assert.equal(h.fake.count('search'), 0);
});

// ---------------------------------------------------------------------------------------------- acceptance 7

test('U03.7 closing a request aborts the reader\'s signal, for the first page and for more', async (t) => {
  for (const op of ['search', 'next'] as const) {
    const h = await startApp(t);
    const token = (await h.post('issues', { query: ALL_CREATED })).json.next;
    const never = new Promise<void>(() => undefined);
    h.fake.hold(op, never);
    const before = h.fake.count(op);
    const body = JSON.stringify(op === 'search' ? { query: UMP_CREATED } : { next: token });
    const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: `/jira/api/${op === 'search' ? 'issues' : 'issues/more'}`, headers: { 'content-type': 'application/json' }, agent: false });
    req.on('error', () => undefined);
    req.end(body);
    for (let i = 0; i < 200 && h.fake.count(op) === before; i++) await delay(10);
    const call = h.fake.calls.filter((c) => c.op === op).at(-1);
    assert.equal(h.fake.count(op), before + 1, 'the reader was called');
    assert.equal(call?.signal?.aborted, false, 'running while the client waits');
    req.destroy();
    for (let i = 0; i < 200 && !call?.signal?.aborted; i++) await delay(10);
    assert.equal(call?.signal?.aborted, true, `${op} signal aborted`);
    for (let i = 0; i < 200 && !h.logs.some((l) => l.status === 499); i++) await delay(10);
    assert.ok(h.logs.some((l) => l.status === 499), 'the closed request is logged as 499');
  }
});

// ---------------------------------------------------------------------------------------------- acceptance 8

test('U03.8 the log holds no summary, note, token, account, view name or query text', async (t) => {
  const h = await startApp(t);
  const s = await session(h);
  const board: IssueQuery = { scope: { kind: 'board', boardId: 4242, boardName: 'SENTINEL-BOARD-NAME' }, relationship: 'unassigned', sort: 'created', hideFinished: true };
  const first = await h.post('issues', { query: ALL_CREATED });
  await h.post('issues/more', { next: first.json.next });
  await h.post('issues/more', { next: 'SENTINELSENTINELSENTINEL' });
  await h.post('issues', { query: board });
  await h.post('issues', { query: ALL_CREATED, jql: 'SENTINEL-QUERY-TEXT = 1' });
  await h.post('views', { account: s.account, view: { name: 'SENTINEL-VIEW-NAME', query: board } });
  await h.put('views/SENTINEL-VIEW-ID', { account: s.account, view: { name: 'x', query: board } });
  await h.get('contexts');
  await h.get('workflows');
  h.fake.crash('search', new Error('SENTINEL-ERROR-TEXT'));
  await h.post('issues', { query: ALL_CREATED });
  await h.get('session', { host: 'SENTINEL-HOST.example' });
  await h.get('session', { origin: 'http://SENTINEL-ORIGIN.example' });

  assert.ok(h.logs.length >= 12);
  const line = JSON.stringify(h.logs);
  for (const secret of ['SENTINEL', 'Synthetic summary', first.json.next, s.account, 'acct-me', 'acct-other', 'PRIVATE', 'UMP-', 'Mine']) {
    assert.ok(!line.includes(secret), `the log does not hold ${secret}`);
  }
  for (const entry of h.logs) {
    assert.ok(Object.keys(entry).every((k) => ['method', 'route', 'status', 'ms', 'code'].includes(k)), JSON.stringify(entry));
    assert.ok(!entry.route.includes('SENTINEL'), 'a route is a pattern');
  }
  assert.ok(h.logs.some((l) => l.route === 'PUT views/:id' && l.status === 404 && l.code === 'view_not_found'));
});

// --------------------------------------------------------------------------------------------- acceptance 10

test('U03.10 a token made before the session account changes is 410 and the reader is not called', async (t) => {
  const h = await startApp(t);
  await session(h);
  const stale = (await h.post('issues', { query: ALL_CREATED })).json.next;
  const control = (await h.post('issues', { query: ALL_CREATED })).json.next;

  // Control: the same account again keeps every token.
  await session(h);
  assert.equal((await h.post('issues/more', { next: control })).status, 200, 'same account: the token works');

  h.fake.login(OTHER);
  const reads = h.fake.count('next');
  await session(h);
  for (const token of [stale, control]) {
    const answer = await h.post('issues/more', { next: token });
    assert.deepEqual([answer.status, answer.json], [410, { error: 'list_expired' }]);
  }
  assert.equal(h.fake.count('next'), reads, 'the reader was not called');
  // A list read under the new account has working tokens. (Three rows for that account: two pages.)
  const fresh = await h.post('issues', { query: { ...ALL_CREATED, hideFinished: false } });
  assert.deepEqual(keys(fresh), ['AJNOW-3', 'AJNOW-2']);
  assert.equal((await h.post('issues/more', { next: fresh.json.next })).status, 200);
});

test('U03.10 a read that was running when the account changed is 409, not rows with a token', async (t) => {
  for (const op of ['search', 'next'] as const) {
    const h = await startApp(t);
    await session(h);
    const token = (await h.post('issues', { query: ALL_CREATED })).json.next;
    let release!: () => void;
    h.fake.hold(op, new Promise<void>((resolve) => (release = resolve)));
    const running = op === 'search' ? h.post('issues', { query: ALL_CREATED }) : h.post('issues/more', { next: token });
    for (let i = 0; i < 200 && h.fake.count(op) < (op === 'search' ? 2 : 1); i++) await delay(10);

    h.fake.login(OTHER);
    await session(h);
    release();
    const answer = await running;
    assert.deepEqual([answer.status, answer.json], [409, { error: 'account_changed' }], op);
  }
});

test('U03.10 two concurrent sessions of one account do not drop each other\'s tokens', async (t) => {
  const h = await startApp(t);
  await session(h);
  const token = (await h.post('issues', { query: ALL_CREATED })).json.next;
  await Promise.all([session(h), session(h), session(h)]);
  assert.equal((await h.post('issues/more', { next: token })).status, 200);
});

// ------------------------------------------------------------------------------------------------ guards for failures

test('U03.2 a failure answer holds the code only, never the operation or the message', async (t) => {
  const h = await startApp(t);
  h.fake.fail('search', 'forbidden');
  const answer = await h.post('issues', { query: UMP_CREATED });
  assert.deepEqual(Object.keys(answer.json), ['error']);
  assert.ok(!answer.text.includes('search'), 'the operation is not part of the answer');
  assert.ok(answer.headers['content-type']?.startsWith('application/json'));
  assert.equal(answer.headers['x-content-type-options'], 'nosniff');
});
