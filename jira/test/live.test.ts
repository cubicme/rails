// The live check runs here as a real process against a fake twg and a loopback Rails peer, so its
// comparisons, exit code and printed output are what is under test.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { fakeTwg, world, type FakeTwg } from './fakeTwg';
import { railsPeer } from './railsPeer';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Page one holds issues 1 and 2 and a cursor; page two (after Mg==) holds 3 and 4 and another cursor. */
const TWO_PAGES = world(`h.arg(args, '--after') === 'Mg==' ? h.emit(h.page([h.issue(3), h.issue(4)], 'NA==')) : h.emit(h.page([h.issue(1), h.issue(2)], 'Mg=='))`);

/** Every fictional value the fake can return. None may be printed. */
const PRIVATE = ['acct-fictional', 'person@example.test', 'Fictional', 'UMP-', '1000', 'Mg==', 'NA==', 'SENTINEL', 'ctx-secret', 'wf-secret'];

interface Run {
  code: number;
  lines: Record<string, unknown>[];
  out: string;
}

/** Run the check against the fake. Without `rails`, a peer answers one context and two workflows. */
async function runCheck(t: TestContext, fake: FakeTwg, rails?: string): Promise<Run> {
  const api = rails ?? `${(await railsPeer(t, { contexts: [{ id: 'ctx-secret' }], workflows: [{ id: 'wf-secret' }, { id: 'wf-secret-2' }] })).url}/api`;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'checks/live.ts'],
      { cwd: ROOT, env: { HOME: '/home/fictional', PATH: process.env.PATH, TWG_PATH: fake.path, RAILS_API_URL: api } },
      (err, stdout, stderr) => {
        const out = stdout + stderr;
        const lines = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
        resolve({ code: err ? (err.code as number) : 0, lines, out });
      },
    );
  });
}

const line = (run: Run, check: string) => run.lines.find((l) => l.check === check);
const assertNothingPrivate = (run: Run) => {
  for (const value of PRIVATE) assert.ok(!run.out.includes(value), `output leaks ${value}`);
};

test('U01.1 a full sample passes every check and prints outcomes only', async (t) => {
  const fake = await fakeTwg(t, TWO_PAGES);
  const run = await runCheck(t, fake);
  assert.equal(run.code, 0, run.out);
  assert.deepEqual(run.lines, [
    { check: 'identity', outcome: 'pass', site: 'ajdigital.atlassian.net' },
    { check: 'pages', outcome: 'pass', pages: 2, sizes: '2,2', distinct: 4, ordered: true, inScope: true },
    { check: 'creator', outcome: 'pass', rows: 4, sameAccount: true, unfinished: true },
    { check: 'scope', outcome: 'pass' },
    { check: 'contexts', outcome: 'pass', count: 1 },
    { check: 'workflows', outcome: 'pass', count: 2 },
  ]);
  assertNothingPrivate(run);
  const queries = fake.calls().filter((c) => c.args[1] === 'workitem');
  assert.deepEqual(
    queries.map((c) => [c.args.find((a) => a.startsWith('--limit=')), c.args.find((a) => a.startsWith('--after='))]),
    [['--limit=2', undefined], ['--limit=2', '--after=Mg=='], ['--limit=2', undefined], ['--limit=2', '--after=Mg==']],
    'page two is read through the cursor page one returned',
  );
});

test('U01.2 the check sends GETs only to Rails, and a failing list is named', async (t) => {
  const fake = await fakeTwg(t, TWO_PAGES);
  const peer = await railsPeer(t, { contexts: [], workflows: (res) => res.writeHead(503).end() });
  const run = await runCheck(t, fake, `${peer.url}/api`);
  assert.equal(run.code, 1);
  assert.deepEqual(line(run, 'contexts'), { check: 'contexts', outcome: 'pass', count: 0 });
  assert.deepEqual(line(run, 'workflows'), { check: 'workflows', outcome: 'blocked', code: 'failed' });
  assert.deepEqual(new Set(peer.requests.map((r) => r.method)), new Set(['GET']));
});

test('H03.C a failed identity read stops every Jira search', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => args[0] === 'user' ? h.fail(401, 'AUTH_REQUIRED', 'SENTINEL', 77) : h.emit(h.page([h.issue(1)], false))`);
  const run = await runCheck(t, fake);
  assert.equal(run.code, 1);
  assert.deepEqual(line(run, 'identity'), { check: 'identity', outcome: 'blocked', code: 'signed_out' });
  assert.deepEqual(line(run, 'pages'), { check: 'pages', outcome: 'blocked', code: 'no_identity' });
  assert.deepEqual(line(run, 'scope'), { check: 'scope', outcome: 'blocked', code: 'no_identity' });
  assert.deepEqual(fake.calls().map((c) => c.args[0]), ['user']);
  assertNothingPrivate(run);
});

test('U01.2 a site that shows the unknown project as visible fails the scope check', async (t) => {
  const fake = await fakeTwg(t, world(`h.emit(h.page([h.issue(1), h.issue(2)], false))`, ['UMP', 'ZZQXNOPROJECT']));
  const run = await runCheck(t, fake);
  assert.deepEqual(line(run, 'scope'), { check: 'scope', outcome: 'fail', rows: 2 });
  assert.equal(run.code, 1);
});

test('H38.S each run takes a fresh sample', async (t) => {
  const fake = await fakeTwg(t, TWO_PAGES);
  const first = await runCheck(t, fake);
  fake.scenario(world(`h.emit(h.page([h.issue(1)], false))`));
  const second = await runCheck(t, fake);
  assert.equal(line(first, 'pages')?.outcome, 'pass');
  assert.deepEqual(line(second, 'pages'), { check: 'pages', outcome: 'short', pages: 1, sizes: '1', distinct: 1, ordered: true, inScope: true });
  assert.equal(second.code, 1, 'a short sample is not a pass');
});

test('H38.C a sample whose second page fails cannot pass', async (t) => {
  const fake = await fakeTwg(
    t,
    world(`h.arg(args, '--after') ? h.fail(403, 'X', 'SENTINEL-403') : h.emit(h.page([h.issue(1), h.issue(2)], 'Mg=='))`),
  );
  const run = await runCheck(t, fake);
  assert.equal(run.code, 1);
  assert.deepEqual(line(run, 'pages'), { check: 'pages', outcome: 'blocked', code: 'forbidden' });
  assert.deepEqual(line(run, 'creator'), { check: 'creator', outcome: 'blocked', code: 'forbidden' });
  assertNothingPrivate(run);
});

test('H38.W rows from another account or site do not pass', async (t) => {
  const otherCreator = await fakeTwg(
    t,
    world(`h.emit(h.page([h.issue(1), h.issue(2, { creator: { accountId: 'acct-fictional-2' } })], false))`),
  );
  const run = await runCheck(t, otherCreator);
  assert.deepEqual(line(run, 'creator'), { check: 'creator', outcome: 'fail', rows: 2, sameAccount: false, unfinished: true });

  const otherSite = await fakeTwg(
    t,
    world(`h.emit(h.page([h.issue(1, { url: 'https://other.atlassian.net/browse/UMP-1' })], false))`),
  );
  const siteRun = await runCheck(t, otherSite);
  assert.deepEqual(line(siteRun, 'pages'), { check: 'pages', outcome: 'blocked', code: 'malformed' });
  assert.equal(siteRun.code, 1);
});

test('H38.R a repeated row, wrong order, a finished row or a moving result is reported, not passed', async (t) => {
  const repeat = await fakeTwg(
    t,
    world(`h.arg(args, '--after') ? h.emit(h.page([h.issue(2), h.issue(3)], false)) : h.emit(h.page([h.issue(1), h.issue(2)], 'Mg=='))`),
  );
  assert.deepEqual(line(await runCheck(t, repeat), 'pages'), { check: 'pages', outcome: 'fail', pages: 2, sizes: '2,2', distinct: 3, ordered: true, inScope: true });

  const unordered = await fakeTwg(
    t,
    world(`h.arg(args, '--after') ? h.emit(h.page([h.issue(1), h.issue(2)], false)) : h.emit(h.page([h.issue(3), h.issue(4)], 'Mg=='))`),
  );
  assert.deepEqual(line(await runCheck(t, unordered), 'pages'), { check: 'pages', outcome: 'fail', pages: 2, sizes: '2,2', distinct: 4, ordered: false, inScope: true });

  const finished = await fakeTwg(
    t,
    world(`h.emit(h.page([h.issue(1), h.issue(2, { resolution: { name: 'Done' } })], false))`),
  );
  assert.deepEqual(line(await runCheck(t, finished), 'creator'), { check: 'creator', outcome: 'fail', rows: 2, sameAccount: true, unfinished: false });

  const moving = await fakeTwg(
    t,
    world(`h.emit(h.page((h.arg(args, '--fields') || '').includes('creator') ? [h.issue(5), h.issue(6)] : [h.issue(1), h.issue(2)], false))`),
  );
  const drift = await runCheck(t, moving);
  assert.equal(line(drift, 'creator')?.outcome, 'drift');
  assert.equal(drift.code, 1);
});

test('H38.F a failed read prints a safe code and nothing private', async (t) => {
  const fake = await fakeTwg(
    t,
    `(args, h) => { process.stderr.write('SENTINEL-STDERR'); return args[0] === 'user' ? h.emit(h.me('acct-fictional-1')) : h.fail(429, 'TWG_RATE_LIMITED', 'SENTINEL (retry-after=9)'); }`,
  );
  const run = await runCheck(t, fake);
  assert.equal(run.code, 1);
  assert.deepEqual(line(run, 'pages'), { check: 'pages', outcome: 'blocked', code: 'throttled', retryAfterSeconds: 9 });
  assertNothingPrivate(run);
});

test('an invalid setting names the variable and stops before any read', async (t) => {
  const fake = await fakeTwg(t, TWO_PAGES);
  const run = await runCheck(t, fake, 'http://SENTINEL.example.test/api');
  assert.equal(run.code, 1);
  assert.deepEqual(run.lines, [{ check: 'config', outcome: 'blocked', variable: 'RAILS_API_URL' }]);
  assert.equal(fake.calls().length, 0);
  assertNothingPrivate(run);
});
