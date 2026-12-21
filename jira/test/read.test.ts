import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { Failure, requireAccount, type AccountId, type AccountTag, type FailureCode } from '../src/domain';
import { parseConfig } from '../src/server/config';
import { accountTag } from '../src/server/account';
import { createTwgReader } from '../src/server/twg';
import { aborted, failure } from './expect';
import { calledTimes, fakeTwg, gone, signedIn, SITE, world } from './fakeTwg';
import { ALL_CREATED, reader, UMP_CREATED } from './queries';

const JQL = 'project = "UMP" AND creator = currentUser() AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC';
const COMMON = [`--site=${SITE}`, '--output=json', '--output-summary=none'];

/** Run each scenario body through one fake and expect its search to fail with the given code. */
async function searchFails(t: TestContext, cases: [string, FailureCode, number?][]) {
  const fake = await fakeTwg(t, `() => {}`);
  for (const [body, code, delaySeconds] of cases) {
    fake.scenario(`(args, h) => ${body}`);
    await assert.rejects(reader(fake).search(ALL_CREATED), failure('search', code, delaySeconds), body);
  }
}

test('U01.3 identity, projects and search run fixed argv with the explicit site, and a next page adds only the cursor', async (t) => {
  const fake = await fakeTwg(t, world(`h.emit(h.page([h.issue(1)], h.arg(args, '--after') ? false : 'Q3Vyc29yLTI='))`));
  const r = reader(fake, { pageSize: 25 });
  await r.identity();
  const first = await r.search(UMP_CREATED);
  await first.next!();
  const SEARCH = ['jira', 'workitem', 'query', ...COMMON, `--jql=${JQL}`, '--fields=summary,status,resolution,created,updated', '--limit=25'];
  const calls = fake.calls().map((c) => c.args);
  const bySearch = calls.filter((args) => args[1] === 'workitem');
  assert.deepEqual(bySearch, [SEARCH, [...SEARCH, '--after=Q3Vyc29yLTI=']]);
  assert.deepEqual(calls.find((args) => args[0] === 'user'), ['user', 'get', ...COMMON]);
  assert.deepEqual(calls.filter((args) => args[1] === 'space'), [
    ['jira', 'space', 'query', ...COMMON, '--limit=50', '--start-at=0', '--action=browse', '--sort-by=key'],
  ], 'the project list is read once and the second page reuses it');
});

test('U01.3 the child gets no shell and only the login environment', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.page([], false))`, 'fake $(touch pwned) dir');
  const r = reader(fake, {}, { TWG_TOKEN: 'SENTINEL-TOKEN', JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'SENTINEL-REST', PATH: '/custom/bin' });
  await r.search(ALL_CREATED);
  const [call] = fake.calls();
  assert.equal(
    call.args.find((a) => a.startsWith('--jql=')),
    '--jql=creator = currentUser() AND statusCategory != Done AND resolution IS EMPTY ORDER BY created DESC, key DESC',
    'the query stays one argument',
  );
  assert.equal(existsSync(path.join(path.dirname(fake.dir), 'pwned')), false, 'no shell expanded the path');
  const env = Object.fromEntries(Object.entries(call.env).filter(([k]) => k !== '__CF_USER_TEXT_ENCODING'));
  assert.deepEqual(env, { HOME: '/home/fictional', PATH: '/usr/bin:/bin' });
});

test('U01.3 a page decodes into tickets, normalized instants and the next cursor', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => h.emit(h.page([h.issue(7, { created: '2026-03-04T05:06:07.890-0500', updated: '2026-03-05T00:00:00.000+0000', status: { name: 'Ready for QA', statusCategory: { key: 'indeterminate' } } })], 'TmV4dA=='))`,
  );
  const page = await reader(fake).search(ALL_CREATED);
  assert.deepEqual(page.items, [
    {
      site: SITE,
      id: '10007',
      key: 'UMP-7',
      summary: 'Fictional ticket 7',
      status: 'Ready for QA',
      created: '2026-03-04T10:06:07.890Z',
      updated: '2026-03-05T00:00:00.000Z',
    },
  ]);
  assert.equal(typeof page.next, 'function');
});

test('U01.3 the last page has no continuation, with or without pageInfo', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.page([h.issue(1)], h.arg(args, '--after') ? undefined : 'eA=='))`);
  const first = await reader(fake).search(ALL_CREATED);
  assert.equal(typeof first.next, 'function');
  assert.equal((await first.next!()).next, undefined, 'no pageInfo');
  fake.scenario(`(args, h) => h.emit(h.page([h.issue(1)], false))`);
  assert.equal((await reader(fake).search(ALL_CREATED)).next, undefined, 'hasNextPage false');
});

test('U01.3 stderr output never blocks or reaches the result', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => { process.stderr.write('SENTINEL-STDERR '.repeat(400000)); h.emit(h.page([h.issue(1)], false)); }`);
  const page = await reader(fake).search(ALL_CREATED);
  assert.equal(page.items.length, 1);
});

test('U01.3 missing executable is cli_missing: unresolved on PATH, absent path, or no PATH', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.me('a'))`);
  const unresolved = createTwgReader(parseConfig({ HOME: '/h' }));
  await assert.rejects(unresolved.identity(), failure('identity', 'cli_missing'));
  const emptyPath = createTwgReader(parseConfig({ HOME: '/h', PATH: '/nowhere' }));
  await assert.rejects(emptyPath.search(ALL_CREATED), failure('search', 'cli_missing'));
  const deleted = createTwgReader(parseConfig({ HOME: '/h', TWG_PATH: path.join(fake.dir, 'no-such-twg') }));
  await assert.rejects(deleted.identity(), failure('identity', 'cli_missing'));
});

test('U01.3 sign-in, permission, throttle and malformed JSON are told apart', async (t) => {
  await searchFails(t, [
    [`h.fail(401, 'AUTH_REQUIRED', 'authentication required. SENTINEL-401', 77)`, 'signed_out'],
    [`h.fail(undefined, 'REAUTH_REQUIRED', 'SENTINEL', 1)`, 'signed_out'],
    [`h.fail(403, 'TWG_TOOL_EXECUTION_FAILED', 'You do not have permission SENTINEL-403')`, 'forbidden'],
    [`h.fail(403, 'TWG_INSUFFICIENT_SCOPES', 'scopes SENTINEL')`, 'forbidden'],
    [`h.fail(429, 'TWG_RATE_LIMITED', 'Jira REST API returned 429 (reason=x, retry-after=30) SENTINEL-429')`, 'throttled', 30],
    [`h.fail(429, 'TWG_RATE_LIMITED', 'Too many requests SENTINEL')`, 'throttled'],
    [`h.fail(429, 'TWG_RATE_LIMITED', 'Jira REST API returned 429 (retry-after=86400) SENTINEL')`, 'throttled'],
    [`h.fail(undefined, 'TWG_TOOL_EXECUTION_FAILED', 'Unable to connect. Is the computer able to access the url? SENTINEL')`, 'offline'],
    [`h.fail(undefined, 'TWG_NETWORK_ERROR', 'getaddrinfo ENOTFOUND SENTINEL')`, 'offline'],
    [`h.fail(undefined, 'TWG_REQUEST_TIMEOUT', 'aborted SENTINEL')`, 'timeout'],
    [`h.fail(400, 'TWG_TOOL_EXECUTION_FAILED', 'The provided next page token is invalid or expired. SENTINEL')`, 'failed'],
    [`h.emit('not json SENTINEL', 1)`, 'failed'],
    [`h.emit('{"apiVersion":"v2","data":{"issues":[SENTINEL', 0)`, 'malformed'],
  ]);
});

test('U01.3 sentinels in stdout, stderr and messages never reach the error or the console', async (t) => {
  const sentinel = 'SENTINEL-REDACT-7f3a';
  const fake = await fakeTwg(
    t,
    `(args, h) => { process.stderr.write('${sentinel} stderr'); h.fail(403, 'TWG_TOOL_EXECUTION_FAILED', '${sentinel} message', 1); }`,
  );
  const written: string[] = [];
  for (const stream of [process.stdout, process.stderr]) t.mock.method(stream, 'write', (chunk: unknown) => written.push(String(chunk)) > 0);
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => void written.push(args.map(String).join(' ')));
  }
  let caught: unknown;
  try {
    await reader(fake).search(ALL_CREATED);
  } catch (err) {
    caught = err;
  } finally {
    t.mock.restoreAll();
  }
  assert.ok(caught instanceof Failure);
  for (const text of [String(caught), caught.stack ?? '', inspect(caught), JSON.stringify(caught), written.join('')]) {
    assert.ok(!text.includes(sentinel), `no sentinel in ${text.slice(0, 80)}`);
  }
});

test('H02.S a new reader replays nothing an earlier one started', async (t) => {
  const fake = await fakeTwg(t, signedIn(`h.hang()`));
  const controller = new AbortController();
  const first = reader(fake).search(ALL_CREATED, controller.signal);
  await calledTimes(fake, 1);
  controller.abort();
  await assert.rejects(first, aborted);
  await reader(fake).identity();
  await delay(200);
  assert.deepEqual(
    fake.calls().map((c) => c.args[0]),
    ['jira', 'user'],
  );
});

test('H02.C abort kills that read and drops its output', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => { setTimeout(() => h.emit(h.page([h.issue(1)], false)), 400); h.hang(); }`);
  const controller = new AbortController();
  const read = reader(fake).search(ALL_CREATED, controller.signal);
  const [call] = await calledTimes(fake, 1);
  controller.abort();
  await assert.rejects(read, aborted);
  assert.ok(await gone(call.pid), 'the child exited');
});

test('H02.C an already aborted signal starts no child', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.me('a'))`);
  await assert.rejects(reader(fake).identity(AbortSignal.abort()), aborted);
  assert.equal(fake.calls().length, 0);
});

test('H02.W each child has its own signal and buffers', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => {
      const jql = h.arg(args, '--jql');
      if (jql.startsWith('creator')) return process.stdout.write('{"partial":'), h.hang();
      const assigned = jql.startsWith('assignee = ');
      setTimeout(() => h.emit(h.page([h.issue(assigned ? 2 : 3)], false)), assigned ? 150 : 400);
    }`,
  );
  const r = reader(fake);
  const controller = new AbortController();
  const a = r.search({ ...ALL_CREATED, relationship: 'creator' }, controller.signal);
  const b = r.search({ ...ALL_CREATED, relationship: 'assignee' });
  const c = r.search({ ...ALL_CREATED, relationship: 'unassigned' });
  assert.deepEqual((await b).items.map((i) => i.key), ['UMP-2'], 'b reads only its own output while a holds partial output');
  controller.abort();
  await assert.rejects(a, aborted);
  assert.deepEqual((await c).items.map((i) => i.key), ['UMP-3'], 'aborting a leaves c running');
});

test('H02.R output that arrives after cancellation is ignored', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => { process.on('SIGTERM', () => {}); setTimeout(() => h.emit(h.page([h.issue(1)], false)), 300); }`);
  const controller = new AbortController();
  let settled = 0;
  const read = reader(fake).search(ALL_CREATED, controller.signal).finally(() => settled++);
  const [call] = await calledTimes(fake, 1);
  controller.abort();
  await assert.rejects(read, aborted);
  assert.ok(await gone(call.pid), 'the child wrote its page and exited');
  await delay(0);
  assert.equal(settled, 1);
});

test('H02.F the deadline kills a hung child as timeout', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.hang()`);
  await assert.rejects(reader(fake, { timeoutMs: 300 }).search(ALL_CREATED), failure('search', 'timeout'));
  const [call] = fake.calls();
  assert.ok(await gone(call.pid), 'the child exited');
});

test('H02.F a child that ignores SIGTERM is killed after the grace period', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => { process.on('SIGTERM', () => {}); h.hang(); }`);
  await assert.rejects(reader(fake, { timeoutMs: 200 }).identity(), failure('identity', 'timeout'));
  const [call] = fake.calls();
  assert.ok(await gone(call.pid, 5000), 'SIGKILL followed');
});

test('H02.F output over the bound kills the child as malformed', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => { process.stdout.write('['.repeat(200000)); h.hang(); }`);
  await assert.rejects(reader(fake, { maxStdoutBytes: 50_000, timeoutMs: 5000 }).search(ALL_CREATED), failure('search', 'malformed'));
  const [call] = fake.calls();
  assert.ok(await gone(call.pid), 'the child exited');
});

test('H02.F a nonzero exit is a failure even when stdout holds a valid page', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.page([h.issue(1)], false), 1)`);
  await assert.rejects(reader(fake).search(ALL_CREATED), failure('search', 'failed'));
});

test('H03.S identity is read from twg on every call, never cached', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.me('acct-fictional-1'))`);
  const r = reader(fake);
  const first = await r.identity();
  fake.scenario(`(args, h) => h.emit(h.me('acct-fictional-2'))`);
  const second = await r.identity();
  assert.deepEqual([first.accountId, second.accountId], ['acct-fictional-1', 'acct-fictional-2']);
  assert.notEqual(first.tag, second.tag);
  assert.equal(fake.calls().length, 2);
});

test('H03.W site and account together make the tag', () => {
  const a = accountTag(SITE, 'acct-1' as AccountId);
  assert.equal(a, accountTag(SITE, 'acct-1' as AccountId));
  assert.notEqual(a, accountTag(SITE, 'acct-2' as AccountId));
  assert.notEqual(a, accountTag('other.atlassian.net' as typeof SITE, 'acct-1' as AccountId));
  assert.doesNotMatch(a, /acct-1/);
});

test('H03.R a fresh identity of another account fails against the expected tag', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.me('acct-fictional-1'))`);
  const r = reader(fake);
  const { tag } = await r.identity();
  assert.equal(requireAccount(await r.identity(), tag).tag, tag);
  fake.scenario(`(args, h) => h.emit(h.me('acct-fictional-2'))`);
  const changed = await r.identity();
  assert.throws(() => requireAccount(changed, tag), failure('identity', 'account_changed'));
  assert.throws(() => requireAccount(changed, 'not-a-tag' as AccountTag), failure('identity', 'account_changed'));
});

test('H03.F a missing account ID or a wrong site fails before use', async (t) => {
  const fake = await fakeTwg(t, `() => {}`);
  for (const body of [
    `h.emit({ ...h.me('x'), data: { name: 'No ID' } })`,
    `h.emit({ ...h.me('x'), data: { accountId: '' } })`,
    `h.emit({ ...h.me('x'), data: { accountId: 'has space' } })`,
  ]) {
    fake.scenario(`(args, h) => ${body}`);
    await assert.rejects(reader(fake).identity(), failure('identity', 'malformed'), body);
  }
  await searchFails(t, [
    [`h.emit(h.page([h.issue(1)], false, 'other.atlassian.net'))`, 'malformed'],
    [`h.emit(h.page([h.issue(1, { url: 'https://other.atlassian.net/browse/UMP-1' })], false))`, 'malformed'],
    [`h.emit(h.page([], false, 'other.atlassian.net'))`, 'malformed'],
  ]);
});

test('H04.C one invalid issue rejects the whole page', async (t) => {
  const bad = [
    `{ created: 'yesterday' }`,
    `{ updated: undefined }`,
    `{ id: 'abc' }`,
    `{ key: 'ump-1' }`,
    `{ summary: 42 }`,
    `{ status: { name: 'Open' } }`,
    `{ resolution: 'Done' }`,
    `{ url: 'https://ajdigital.atlassian.net/browse/UMP-999' }`,
  ];
  await searchFails(t, bad.map((over) => [`h.emit(h.page([h.issue(1), h.issue(2, ${over})], false))`, 'malformed']));
});

test('H04.C a continuation that is promised but missing or unsafe rejects the page', async (t) => {
  const infos = [`{ hasNextPage: true }`, `{ hasNextPage: true, nextCursor: '' }`, `{ hasNextPage: true, nextCursor: 'a b' }`, `{ hasNextPage: 'yes' }`];
  await searchFails(t, infos.map((info) => [`h.emit({ ...h.page([h.issue(1)]), pageInfo: ${info} })`, 'malformed']));
});

test('H04.W success and failure stay with their own request', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => h.arg(args, '--jql').startsWith('creator') ? setTimeout(() => h.fail(403, 'X', 'denied'), 100) : setTimeout(() => h.emit(h.page([h.issue(3)], false)), 150)`,
  );
  const r = reader(fake);
  const [a, b] = await Promise.allSettled([r.search({ ...ALL_CREATED, relationship: 'creator' }), r.search({ ...ALL_CREATED, relationship: 'assignee' })]);
  assert.equal(a.status, 'rejected');
  failure('search', 'forbidden')((a as PromiseRejectedResult).reason);
  assert.deepEqual(b.status === 'fulfilled' && b.value.items.map((i) => i.key), ['UMP-3']);
});

test('H04.L an envelope from another format is rejected at the decoder', async (t) => {
  await searchFails(t, [
    [`h.emit({ issues: [h.issue(1)] })`, 'malformed'],
    [`h.emit({ ...h.page([h.issue(1)], false), apiVersion: 'v3' })`, 'malformed'],
    [`h.emit({ ...h.page([h.issue(1)], false), command: 'jira.workitem.search' })`, 'malformed'],
    [`h.emit({ ...h.page([h.issue(1)], false), data: { items: [] } })`, 'malformed'],
    [`h.emit([])`, 'malformed'],
  ]);
  const identity = await fakeTwg(t, `(args, h) => h.emit({ ...h.me('a'), command: 'user.search' })`);
  await assert.rejects(reader(identity).identity(), failure('identity', 'malformed'));
});

test('H04.R each response is checked on its own, so a later bad page fails after a good one', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => h.arg(args, '--after') ? h.emit(h.page([h.issue(3, { url: 'https://evil.example.test/browse/UMP-3' })], false)) : h.emit(h.page([h.issue(1)], 'Mg=='))`,
  );
  const first = await reader(fake).search(ALL_CREATED);
  assert.equal(first.items.length, 1);
  await assert.rejects(first.next!(), failure('search', 'malformed'));
});

test('H04.F a throttle returns only a safe bounded delay', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.fail(429, 'TWG_RATE_LIMITED', 'Jira REST API returned 429 (retry-after=12)')`);
  await assert.rejects(reader(fake).identity(), (err: unknown) => {
    assert.ok(err instanceof Failure);
    assert.deepEqual({ ...err, message: err.message }, { operation: 'identity', code: 'throttled', retryAfterSeconds: 12, name: 'Failure', message: 'identity throttled' });
    return true;
  });
});

test('U01.3 the page size comes from JIRA_PAGE_SIZE unless a reader option overrides it', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.page([h.issue(1)], false))`);
  await reader(fake, undefined, { JIRA_PAGE_SIZE: '2' }).search(ALL_CREATED);
  await reader(fake, { pageSize: 7 }, { JIRA_PAGE_SIZE: '2' }).search(ALL_CREATED);
  await reader(fake).search(ALL_CREATED);
  assert.deepEqual(
    fake.calls().map((c) => c.args.find((a) => a.startsWith('--limit='))),
    ['--limit=2', '--limit=7', '--limit=50'],
  );
});
