// The flow check run as a real process (unit 5): a real dashboard child, a fake twg and an in-memory Rails.
// What is under test is the check itself: its guard, its comparisons, its output and its cleanup.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { fakeRails, type FakeRails, type FakeRailsOptions } from './fakeRails';
import { fakeTwg, signedIn, world, type FakeTwg } from './fakeTwg';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRIVATE = ['acct-fictional', 'person@example.test', 'Fictional', 'UMP-', 'browse/', 'Flow check note', 'Mg==', 'x'.repeat(40)];

/** Page one holds issues 1 and 2 and a cursor; the page after it holds 3 and 4. Every read sees the same pages. */
const STEADY = world(`h.arg(args, '--after') === 'Mg==' ? h.emit(h.page([h.issue(3), h.issue(4)], false)) : h.emit(h.page([h.issue(1), h.issue(2)], 'Mg=='))`);

/** Each pair of reads sees other issues than the pair before: Jira that keeps changing. */
const CHANGING = `(args, h) => {
  if (args[0] === 'user') return h.emit(h.me('acct-fictional-1'));
  if (args[1] === 'space') return h.emit(h.spaces(['AJNOW', 'OTHER', 'UMP'], args));
  const fs = require('node:fs'), path = require('node:path');
  const reads = fs.readFileSync(path.join(__dirname, 'calls.jsonl'), 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.args[1] === 'workitem');
  const k = reads.length - 1, second = k % 2 === 1, base = Math.floor(k / 2) * 10 + (second ? 2 : 0);
  h.emit(h.page([h.issue(base + 1), h.issue(base + 2)], second ? false : 'Mg=='));
}`;

interface Run {
  code: number;
  lines: Record<string, any>[];
  out: string;
}

async function runFlow(twg: FakeTwg, api: string): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'checks/flow.ts'],
      { cwd: ROOT, timeout: 150_000, env: { HOME: '/home/fictional', PATH: process.env.PATH, TWG_PATH: twg.path, FLOW_RAILS_API_URL: api } },
      (err, stdout, stderr) => {
        const lines = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
        resolve({ code: err ? (err.code as number) : 0, lines, out: stdout + stderr });
      },
    );
  });
}

const outcomes = (run: Run) => Object.fromEntries(run.lines.map((l) => [l.check, l.outcome]));
const posts = (rails: FakeRails) => rails.requests.filter((r) => r.method !== 'GET');
const noLeaks = (run: Run) => PRIVATE.forEach((value) => assert.ok(!run.out.includes(value), `the output holds ${JSON.stringify(value)}`));

async function setup(t: TestContext, scenario: string, rails: FakeRailsOptions = {}) {
  return { twg: await fakeTwg(t, scenario), rails: await fakeRails(t, rails) };
}

const leftovers = async () => (await readdir(os.tmpdir())).filter((name) => name.startsWith('jira-flow-'));

test('U05.3 a steady Jira and a healthy Rails pass every check, with two runs and nothing private printed', { timeout: 170_000 }, async (t) => {
  const before = await leftovers();
  const { twg, rails } = await setup(t, STEADY);
  const run = await runFlow(twg, rails.api);
  assert.equal(run.code, 0, run.out);
  assert.deepEqual(outcomes(run), { guard: 'pass', setup: 'pass', session: 'pass', pages: 'pass', compare: 'pass', lists: 'pass', launch_plain: 'pass', launch_note: 'pass', repeat: 'pass', persistence: 'pass' });
  assert.equal(rails.runs.length, 2);
  // Rails was written only to create the pair and start the two runs.
  assert.deepEqual(posts(rails).map((r) => `${r.method} ${r.url}`), ['POST /api/contexts', 'POST /api/workflows', 'POST /api/runs', 'POST /api/runs']);
  assert.deepEqual(rails.runs.map((r) => r.request), ['https://ajdigital.atlassian.net/browse/UMP-1', 'https://ajdigital.atlassian.net/browse/UMP-1\n\nFlow check note.']);
  assert.deepEqual(posts(rails).slice(2).map((r) => Object.keys(r.body as object).sort().join()), ['contextId,request,workflowId', 'contextId,request,workflowId']);
  noLeaks(run);
  assert.deepEqual(await leftovers(), before, 'the temporary data folder was removed');
});

test('U05.3 a run stored without the workflow defaults, or with another request text, fails its own fact', { timeout: 170_000 }, async (t) => {
  const { twg, rails } = await setup(t, STEADY, { dropVariables: true, mangleRequest: true });
  const run = await runFlow(twg, rails.api);
  assert.equal(run.code, 1, run.out);
  for (const check of ['launch_plain', 'launch_note']) {
    const line = run.lines.find((l) => l.check === check);
    assert.deepEqual([line?.outcome, line?.variables, line?.requestExact, line?.choices, line?.done, line?.link], ['fail', false, false, true, true, true], check);
  }
});

test('U05.1 a Rails that already has a run is refused before any write', { timeout: 60_000 }, async (t) => {
  const { twg, rails } = await setup(t, STEADY, { seedRuns: [{ id: 'old-run' }] });
  const run = await runFlow(twg, rails.api);
  assert.equal(run.code, 1);
  assert.deepEqual(run.lines[0], { check: 'guard', outcome: 'fail', reason: 'has_runs' });
  assert.ok(run.lines.slice(1).every((l) => l.outcome === 'skipped'));
  assert.deepEqual(posts(rails), []);
  assert.deepEqual(twg.calls(), [], 'Jira was not read either');
});

test('U05.1 port 3001 is refused without a single request', { timeout: 60_000 }, async (t) => {
  const twg = await fakeTwg(t, STEADY);
  const run = await runFlow(twg, 'http://127.0.0.1:3001/api');
  assert.equal(run.code, 1);
  assert.deepEqual(run.lines[0], { check: 'guard', outcome: 'fail', reason: 'real_rails_port' });
  assert.deepEqual(twg.calls(), []);
});

test('U05.5 a signed-out Jira blocks the session and no run is started', { timeout: 120_000 }, async (t) => {
  const { twg, rails } = await setup(t, `(args, h) => h.fail(401, 'AUTH_REQUIRED', 'SENTINEL', 77)`);
  const run = await runFlow(twg, rails.api);
  assert.equal(run.code, 1);
  assert.deepEqual(run.lines.find((l) => l.check === 'session'), { check: 'session', outcome: 'blocked', code: 'signed_out' });
  assert.ok(!posts(rails).some((r) => r.url === '/api/runs'));
  assert.ok(!run.out.includes('SENTINEL'));
});

test('U05.2 a Jira that changes between the reads is drift, not a failure, after one repeat', { timeout: 170_000 }, async (t) => {
  const { twg, rails } = await setup(t, CHANGING);
  const run = await runFlow(twg, rails.api);
  assert.deepEqual(run.lines.find((l) => l.check === 'compare'), { check: 'compare', outcome: 'drift', verdict: 'drift', repeated: true });
  assert.equal(run.code, 2, 'nothing failed, but a check did not pass: the exit is 2, not 1');
  assert.ok(Object.entries(outcomes(run)).every(([check, outcome]) => check === 'compare' ? outcome === 'drift' : outcome === 'pass'), run.out);
});

test('U05.5 a Rails that cannot be reached blocks the guard', { timeout: 60_000 }, async (t) => {
  const twg = await fakeTwg(t, signedIn('0'));
  const run = await runFlow(twg, 'http://127.0.0.1:9/api');
  assert.equal(run.code, 1);
  assert.deepEqual(run.lines[0], { check: 'guard', outcome: 'blocked', reason: 'unreachable' });
});
