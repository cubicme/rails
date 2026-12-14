import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { AccountAvailability, Assignment, AssignmentRecord, AttemptReport, CostReport, Runner } from '../../shared/broker';
import { createBroker } from '../application/broker';
import type { BrokerService } from '../application/ports';
import { buildCatalog } from '../domain/catalog';
import {
  FakeUsageReader,
  FixedClock,
  MemoryAssignmentStore,
  SequenceIds,
  TEST_NOW,
  availabilityOf,
  exhaustedWindow,
  testConfig,
} from '../testing/fakes';
import { brokerErrorHandler, createBrokerRouter } from './http';

// ---------------------------------------------------------------------------
// Harness: the real router on a real server (port 0), the real service on fakes
// ---------------------------------------------------------------------------

interface Reply<T = any> {
  status: number;
  /** Parsed JSON body, when the response is JSON. */
  body: T;
  text: string;
  type: string;
}

async function setup(t: TestContext, overrides: Partial<BrokerService> = {}) {
  const config = testConfig();
  const usage = new FakeUsageReader();
  const store = new MemoryAssignmentStore();
  const broker = createBroker({ config, usage, assignments: store, clock: new FixedClock(), ids: new SequenceIds() });
  /** The limit of every /assignments call, as the service got it. */
  const limits: number[] = [];
  /** The range of every /costs call, as the service got it. */
  const ranges: { since: string; until: string }[] = [];
  const service: BrokerService = {
    ...broker,
    assignments: (limit) => {
      limits.push(limit);
      return broker.assignments(limit);
    },
    costs: (range) => {
      ranges.push(range);
      return broker.costs(range);
    },
    ...overrides,
  };

  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use('/broker', createBrokerRouter(service));
  app.use(brokerErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/broker`;

  async function call<T = any>(method: string, path: string, body?: unknown, rawBody?: string): Promise<Reply<T>> {
    const res = await fetch(base + path, {
      method,
      headers: body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';
    const parsed = text && type.startsWith('application/json') ? JSON.parse(text) : undefined;
    return { status: res.status, body: parsed, text, type };
  }

  return { config, usage, store, limits, ranges, call };
}

function assertError(reply: Reply, status: number, pattern?: RegExp): void {
  assert.equal(reply.status, status, `expected ${status}, got ${reply.status}: ${reply.text}`);
  assert.equal(typeof reply.body?.error, 'string', reply.text);
  if (pattern) assert.match(reply.body.error, pattern);
}

/** A 400 with `{ error, problems }`; returns the problems. */
function assertProblems(reply: Reply, label = ''): string[] {
  assertError(reply, 400);
  const problems: unknown = reply.body.problems;
  assert.ok(Array.isArray(problems) && problems.length > 0, `${label}: expected problems, got ${reply.text}`);
  assert.ok(problems.every((p) => typeof p === 'string' && p.trim() !== ''), label);
  return problems as string[];
}

/** Every object key anywhere in a JSON value. */
function keysIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysIn(item, found);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysIn(inner, found);
    }
  }
  return found;
}

/** Every string anywhere in a JSON value. */
function stringsIn(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, found);
  else if (typeof value === 'object' && value !== null) for (const inner of Object.values(value)) stringsIn(inner, found);
  return found;
}

const RUNNER_KEYS = [
  'assignmentId',
  'key',
  'harness',
  'kind',
  'account',
  'model',
  'harnessModel',
  'driver',
  'env',
  'command',
  'modelArgs',
  'reason',
  'assignedAt',
];

const SESSION_OUT = exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' });

const REPORT: AttemptReport = {
  status: 'succeeded',
  exitCode: 0,
  tokens: { input: 1200, output: 340, cached: 800, cacheWrite: 300 },
  finishedAt: '2026-11-02T09:30:00.000Z',
};

// ---------------------------------------------------------------------------
// GET /health, GET /catalog
// ---------------------------------------------------------------------------

test('GET /health answers { ok: true }', async (t) => {
  const { call } = await setup(t);
  const reply = await call('GET', '/health');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { ok: true });
});

test('GET /catalog returns the catalog, with no command, env or usage anywhere in it', async (t) => {
  const { config, call } = await setup(t);
  const reply = await call('GET', '/catalog');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, buildCatalog(testConfig()));

  const keys = keysIn(reply.body);
  for (const secret of ['command', 'resume', 'env', 'usage', 'configDir', 'authFile']) {
    assert.equal(keys.has(secret), false, `the catalog has a ${secret} key`);
  }
  // Nor any value of them: the login's directory, the auth file, a command template.
  const strings = stringsIn(reply.body);
  const personal = config.accounts.find((a) => a.id === 'claude-personal')!;
  for (const value of [personal.env.CLAUDE_CONFIG_DIR, '/Users/test/.codex/auth.json', '{prompt_file}']) {
    assert.ok(!strings.some((s) => s.includes(value)), `the catalog carries ${value}`);
  }
});

// ---------------------------------------------------------------------------
// GET /availability
// ---------------------------------------------------------------------------

test('GET /availability returns every account from the cache; ?refresh=1 reads every account again', async (t) => {
  const { usage, call } = await setup(t);
  usage.exhaust('claude-work', SESSION_OUT);
  usage.set('claude-personal', { error: 'keychain read timed out' });

  const reply = await call<AccountAvailability[]>('GET', '/availability');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, [
    availabilityOf('claude-work', { windows: [SESSION_OUT] }),
    availabilityOf('claude-personal', { error: 'keychain read timed out' }),
    availabilityOf('chatgpt'),
  ]);

  assert.equal((await call('GET', '/availability?refresh=1')).status, 200);
  assert.equal((await call('GET', '/availability?refresh=0')).status, 200);
  assert.deepEqual(usage.refreshes, [false, true, false]);
});

test('GET /availability with a refresh other than 1 or 0 is 400', async (t) => {
  const { usage, call } = await setup(t);
  for (const query of ['refresh=yes', 'refresh=true', 'refresh=', 'refresh=1&refresh=1']) {
    assertError(await call('GET', `/availability?${query}`), 400, /refresh must be 1 or 0/);
  }
  assert.equal(usage.reads, 0);
});

test('GET /availability sends only the contract fields, whatever a usage source added', async (t) => {
  const { usage, call } = await setup(t);
  const window = { ...SESSION_OUT, scopeModel: 'Fable', raw: { utilization: 100 } };
  usage.accounts.set('chatgpt', {
    ...availabilityOf('chatgpt', { windows: [window], unavailableModels: ['gpt-6-astra'] }),
    email: 'someone@example.com',
    account_id: 'acct-123',
  } as AccountAvailability);

  const reply = await call<AccountAvailability[]>('GET', '/availability');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body[2], {
    accountId: 'chatgpt',
    fetchedAt: TEST_NOW,
    windows: [{ ...SESSION_OUT, scopeModel: 'Fable' }],
    unavailableModels: ['gpt-6-astra'],
  });
  assert.ok(!reply.text.includes('someone@example.com'));
  assert.ok(!reply.text.includes('acct-123'));
});

// ---------------------------------------------------------------------------
// POST /runners, GET /runners/:assignmentId
// ---------------------------------------------------------------------------

test('POST /runners returns a runner; the same key returns the same answer', async (t) => {
  const { usage, call } = await setup(t);
  const reply = await call<Assignment>('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.kind, 'runner');
  const runner = (reply.body as { runner: Runner }).runner;
  assert.deepEqual(Object.keys(reply.body).sort(), ['kind', 'runner']);
  assert.deepEqual(Object.keys(runner).sort(), [...RUNNER_KEYS].sort());
  assert.equal(runner.assignmentId, 'a-1');
  assert.equal(runner.key, 'run-1/0');
  assert.equal(runner.harness, 'claude');
  assert.equal(runner.account, 'claude-work');
  assert.equal(runner.model, 'opus');
  assert.equal(runner.driver, 'batch');
  assert.equal(runner.assignedAt, TEST_NOW);

  // Even after the account is out, the key gets the answer it got before.
  usage.exhaust('claude-work', SESSION_OUT);
  const again = await call<Assignment>('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, reply.body);
});

test('GET /runners/:assignmentId returns the runner; an unknown id is 404', async (t) => {
  const { call } = await setup(t);
  const posted = await call('POST', '/runners', { key: 'run-1/0', model: 'gpt-6-astra', effort: 'high' });
  const reply = await call<Runner>('GET', '/runners/a-1');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, posted.body.runner);
  assert.equal(reply.body.account, 'chatgpt');
  assert.equal(reply.body.effort, 'high');

  assertError(await call('GET', '/runners/a-2'), 404, /a-2 not found/);
  assert.equal((await call('GET', '/runners/a-2')).body.problems, undefined);
});

test('POST /runners with a request the broker cannot act on is 400 with every problem', async (t) => {
  const { store, call } = await setup(t);
  const problems = assertProblems(
    await call('POST', '/runners', { key: 'run-1/0', model: 'nope', personal: 'yes', needs: ['wings'] }),
  );
  assert.ok(problems.some((p) => /unknown model "nope"/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /personal must be true or false/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /unknown need "wings"/.test(p)), problems.join('\n'));

  const effort = assertProblems(await call('POST', '/runners', { key: 'run-1/0', model: 'gpt-6-luna', effort: 'max' }));
  assert.ok(effort.some((p) => /no harness accepts effort max for gpt-6-luna/.test(p)), effort.join('\n'));

  // No body at all: the request has neither key nor model.
  const empty = assertProblems(await call('POST', '/runners'));
  assert.ok(empty.some((p) => /key/.test(p)) && empty.some((p) => /model/.test(p)), empty.join('\n'));

  assert.equal(store.records.length, 0);
});

test('POST /runners keeps blocked accounts as the contract has them, and a malformed block is 400', async (t) => {
  const { store, call } = await setup(t);
  const blocked = [{ account: 'claude-work', until: '2026-11-02T13:45:00+04:00', note: 'dropped' }];

  const reply = await call<Assignment>('POST', '/runners', { key: 'run-1/0', model: 'opus', blocked });
  assert.equal(reply.status, 200, reply.text);
  assert.equal((reply.body as { runner: Runner }).runner.account, 'claude-personal');
  const listed = await call<AssignmentRecord[]>('GET', '/assignments');
  assert.deepEqual(listed.body[0].request.blocked, [{ account: 'claude-work', until: '2026-11-02T09:45:00.000Z' }]);

  const bad = assertProblems(await call('POST', '/runners', { key: 'run-2/0', model: 'opus', blocked: [{ account: 'claude-work', until: 'soon' }] }));
  assert.ok(bad.some((p) => /blocked\[0\]\.until must be an ISO date and time/.test(p)), bad.join('\n'));
  assert.equal(store.records.length, 1);
});

test('POST /runners needs a JSON object body', async (t) => {
  const { store, call } = await setup(t);
  const list = await call('POST', '/runners', [{ key: 'run-1/0', model: 'opus' }]);
  assertError(list, 400, /JSON object/);
  assert.equal(list.body.problems, undefined);
  assertError(await call('POST', '/runners', undefined, '"run-1/0"'), 400);
  assertError(await call('POST', '/runners', undefined, '{"key": "run-1/0",'), 400);
  assert.equal(store.records.length, 0);
});

test('a body that is not valid JSON, or is too large, gets a fixed message that never echoes the body', async (t) => {
  const { store, call } = await setup(t);
  // The parser's own message would quote this ("... "token": sk-ant-oat"... is not valid JSON").
  const broken = await call('POST', '/runners', undefined, '{"key": "run-1/0", "token": sk-ant-oat01-SECRET}');
  assert.equal(broken.status, 400, broken.text);
  assert.deepEqual(broken.body, { error: 'the request body is not valid JSON' });
  assert.ok(!broken.text.includes('sk-ant'), broken.text);

  const report = await call('POST', '/runners/a-1/report', undefined, '{"status": sk-ant-oat01-SECRET}');
  assert.equal(report.status, 400, report.text);
  assert.deepEqual(report.body, { error: 'the request body is not valid JSON' });
  assert.ok(!report.text.includes('sk-ant'), report.text);

  const big = await call('POST', '/runners', { key: 'run-1/0', model: 'opus', token: 'sk-ant-oat01-SECRET', pad: 'x'.repeat(300 * 1024) });
  assert.equal(big.status, 413, big.text);
  assert.deepEqual(big.body, { error: 'the request body is too large' });
  assert.ok(!big.text.includes('sk-ant'), big.text);

  assert.equal(store.records.length, 0);
});

test('a none answer comes back as { kind: none, reason, retryAt }, and GET /runners has nothing for it', async (t) => {
  const { usage, call } = await setup(t);
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);

  const reply = await call<Assignment>('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.kind, 'none');
  assert.deepEqual(Object.keys(reply.body).sort(), ['kind', 'reason', 'retryAt']);
  const none = reply.body as Extract<Assignment, { kind: 'none' }>;
  assert.match(none.reason, /claude-work/);
  assert.equal(none.retryAt, '2026-11-02T14:00:00.000Z');

  // A none answer has no assignment id: neither its key nor the next id finds a runner.
  assertError(await call('GET', `/runners/${encodeURIComponent('run-1/0')}`), 404);
  assertError(await call('GET', '/runners/a-1'), 404);

  // It is kept, and the same key gets it again.
  assert.deepEqual((await call('POST', '/runners', { key: 'run-1/0', model: 'opus' })).body, reply.body);
  const listed = await call<AssignmentRecord[]>('GET', '/assignments');
  assert.deepEqual(listed.body.map((r) => r.assignment), [reply.body]);
});

// ---------------------------------------------------------------------------
// POST /runners/:assignmentId/report
// ---------------------------------------------------------------------------

test('POST /runners/:assignmentId/report keeps the report (204), its time in UTC; a repeat replaces it', async (t) => {
  const { call } = await setup(t);
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });

  const reply = await call('POST', '/runners/a-1/report', REPORT);
  assert.equal(reply.status, 204, reply.text);
  assert.equal(reply.text, '');
  assert.deepEqual((await call<AssignmentRecord[]>('GET', '/assignments')).body[0].report, REPORT);

  const failed: AttemptReport = {
    status: 'failed',
    exitCode: 1,
    failure: { kind: 'capacity', message: 'usage limit reached' },
    finishedAt: '2026-11-02T13:45:00+04:00',
  };
  assert.equal((await call('POST', '/runners/a-1/report', failed)).status, 204);
  // The same instant in toISOString form, so the store can compare times as text.
  assert.deepEqual((await call<AssignmentRecord[]>('GET', '/assignments')).body[0].report, {
    ...failed,
    finishedAt: '2026-11-02T09:45:00.000Z',
  });
});

test('POST /runners/:assignmentId/report keeps only the contract fields of a report', async (t) => {
  const { call } = await setup(t);
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });

  const reply = await call('POST', '/runners/a-1/report', {
    ...REPORT,
    failure: { kind: 'other', message: 'tests failed', stack: 'at line 3' },
    tokens: { ...REPORT.tokens, reasoning: 99 },
    note: 'not in the contract',
  });
  assert.equal(reply.status, 204, reply.text);
  assert.deepEqual((await call<AssignmentRecord[]>('GET', '/assignments')).body[0].report, {
    ...REPORT,
    failure: { kind: 'other', message: 'tests failed' },
  });
});

test('POST /runners/:assignmentId/report keeps a usage_limit failure with its message only, per assignment, and leaves each runner as it was', async (t) => {
  const { call } = await setup(t);
  const first = (await call('POST', '/runners', { key: 'run-1/0', model: 'opus' })).body.runner as Runner;
  const second = (await call('POST', '/runners', { key: 'run-2/0', model: 'gpt-6-astra' })).body.runner as Runner;
  const limit = (message: string) => ({
    status: 'failed',
    exitCode: 1,
    failure: { kind: 'usage_limit', message, resetAt: '2026-11-02T14:00:00.000Z' },
    finishedAt: '2026-11-02T09:30:00.000Z',
  });

  assert.equal((await call('POST', `/runners/${first.assignmentId}/report`, limit('session limit'))).status, 204);
  assert.equal((await call('POST', `/runners/${second.assignmentId}/report`, limit('weekly limit'))).status, 204);

  const records = (await call<AssignmentRecord[]>('GET', '/assignments')).body;
  assert.deepEqual(
    records.map((r) => [r.key, r.report?.failure]),
    [
      ['run-2/0', { kind: 'usage_limit', message: 'weekly limit' }],
      ['run-1/0', { kind: 'usage_limit', message: 'session limit' }],
    ],
  );
  assert.deepEqual((await call('GET', `/runners/${first.assignmentId}`)).body, first);
  assert.deepEqual((await call('GET', `/runners/${second.assignmentId}`)).body, second);
});

test('POST /runners/:assignmentId/report for an unknown assignment is 404', async (t) => {
  const { usage, call } = await setup(t);
  assertError(await call('POST', '/runners/a-9/report', REPORT), 404, /a-9 not found/);

  // A none answer cannot take a report: it has no id.
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  assertError(await call('POST', `/runners/${encodeURIComponent('run-1/0')}/report`, REPORT), 404);
  assert.equal((await call<AssignmentRecord[]>('GET', '/assignments')).body[0].report, undefined);
});

test('POST /runners/:assignmentId/report with a malformed report is 400 with the problems', async (t) => {
  const { call } = await setup(t);
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });

  const cases: [string, unknown, RegExp][] = [
    ['no status', { finishedAt: REPORT.finishedAt }, /status must be one of succeeded, failed, cancelled/],
    ['unknown status', { ...REPORT, status: 'done' }, /status must be one of/],
    ['fractional exit code', { ...REPORT, exitCode: 1.5 }, /exitCode must be an integer/],
    ['exit code as text', { ...REPORT, exitCode: '0' }, /exitCode must be an integer/],
    ['failure not an object', { ...REPORT, failure: 'boom' }, /failure must be \{ kind, message \}/],
    ['unknown failure kind', { ...REPORT, failure: { kind: 'quota', message: 'x' } }, /failure.kind must be one of capacity, usage_limit, auth, other/],
    ['failure without message', { ...REPORT, failure: { kind: 'auth' } }, /failure.message must be a string/],
    ['tokens not an object', { ...REPORT, tokens: 12 }, /tokens must be \{ input, output, cached\?, cacheWrite\? \}/],
    ['negative input tokens', { ...REPORT, tokens: { input: -1, output: 0 } }, /tokens.input must be a number >= 0/],
    ['missing output tokens', { ...REPORT, tokens: { input: 1 } }, /tokens.output must be a number >= 0/],
    ['cached tokens as text', { ...REPORT, tokens: { input: 1, output: 1, cached: '1' } }, /tokens.cached must be a number >= 0/],
    ['negative cache writes', { ...REPORT, tokens: { input: 1, output: 1, cacheWrite: -1 } }, /tokens.cacheWrite must be a number >= 0/],
    ['no finishedAt', { status: 'succeeded' }, /finishedAt must be an ISO date and time/],
    ['finishedAt not a date', { ...REPORT, finishedAt: 'yesterday' }, /finishedAt must be an ISO date and time/],
    ['finishedAt without a time', { ...REPORT, finishedAt: '2026-11-02' }, /finishedAt must be an ISO date and time/],
    ['finishedAt out of range', { ...REPORT, finishedAt: '2026-13-45T25:00:00Z' }, /finishedAt must be an ISO date and time/],
    ['finishedAt on a day the month lacks', { ...REPORT, finishedAt: '2026-02-30T09:00:00Z' }, /finishedAt must be an ISO date and time/],
  ];
  for (const [label, body, pattern] of cases) {
    const problems = assertProblems(await call('POST', '/runners/a-1/report', body), label);
    assert.ok(problems.some((p) => pattern.test(p)), `${label}: ${problems.join('; ')}`);
  }

  // Every problem at once.
  const all = assertProblems(
    await call('POST', '/runners/a-1/report', { status: 'x', exitCode: 'x', failure: [], tokens: [], finishedAt: 1 }),
  );
  assert.equal(all.length, 5, all.join('\n'));

  const list = await call('POST', '/runners/a-1/report', [REPORT]);
  assertError(list, 400, /JSON object/);
  assert.equal(list.body.problems, undefined);

  assert.equal((await call<AssignmentRecord[]>('GET', '/assignments')).body[0].report, undefined);
});

// ---------------------------------------------------------------------------
// GET /assignments
// ---------------------------------------------------------------------------

test('GET /assignments lists newest first, 50 by default, fewer with ?limit', async (t) => {
  const { usage, limits, call } = await setup(t);
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);
  await call('POST', '/runners', { key: 'run-1/1', model: 'fable', personal: true });
  await call('POST', '/runners', { key: 'run-2/0', model: 'gpt-6-astra' });

  const reply = await call<AssignmentRecord[]>('GET', '/assignments');
  assert.equal(reply.status, 200);
  assert.deepEqual(
    reply.body.map((r) => [r.key, r.assignment.kind]),
    [
      ['run-2/0', 'runner'],
      ['run-1/1', 'none'],
      ['run-1/0', 'runner'],
    ],
  );
  assert.deepEqual(reply.body[1].request, { key: 'run-1/1', model: 'fable', personal: true });
  assert.equal(reply.body[1].requestedAt, TEST_NOW);

  const two = await call<AssignmentRecord[]>('GET', '/assignments?limit=2');
  assert.deepEqual(two.body.map((r) => r.key), ['run-2/0', 'run-1/1']);
  assert.equal((await call('GET', '/assignments?limit=500')).status, 200);
  assert.deepEqual(limits, [50, 2, 500]);
});

test('GET /assignments with a limit outside 1..500 or not an integer is 400', async (t) => {
  const { limits, call } = await setup(t);
  for (const limit of ['0', '501', '-1', '1.5', 'ten', '', '1e2', '2&limit=3']) {
    assertError(await call('GET', `/assignments?limit=${limit}`), 400, /limit must be an integer from 1 to 500/);
  }
  assert.deepEqual(limits, []);
});

// ---------------------------------------------------------------------------
// GET /costs
// ---------------------------------------------------------------------------

const DAY = { since: '2026-11-02T00:00:00.000Z', until: '2026-11-03T00:00:00.000Z' };

test('GET /costs sums the succeeded reports in [since, until) per account and per model', async (t) => {
  const { call, ranges } = await setup(t);
  const tokens = REPORT.tokens;
  await call('POST', '/runners', { key: 'run-1/0', model: 'opus' });
  await call('POST', '/runners/a-1/report', REPORT);
  await call('POST', '/runners', { key: 'run-1/1', model: 'opus' });
  await call('POST', '/runners/a-2/report', { ...REPORT, status: 'failed' });

  const reply = await call<CostReport>('GET', `/costs?since=${DAY.since}&until=${DAY.until}`);

  assert.equal(reply.status, 200, reply.text);
  // testConfig prices no model, so no line has usd.
  assert.deepEqual(reply.body, {
    ...DAY,
    accounts: [{ id: 'claude-work', label: 'Claude (work)', attempts: 1, tokens }],
    models: [{ id: 'opus', label: 'Opus', attempts: 1, tokens }],
  });
  assert.deepEqual(ranges, [DAY]);
});

test('GET /costs without until runs to now; a time with an offset is read as the same instant', async (t) => {
  const { call, ranges } = await setup(t);
  const before = Date.now();

  const reply = await call<CostReport>('GET', `/costs?since=${encodeURIComponent('2026-11-02T04:00:00+04:00')}`);

  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.since, DAY.since);
  const until = Date.parse(reply.body.until);
  assert.ok(until >= before && until <= Date.now(), reply.body.until);
  assert.equal(reply.body.until, new Date(until).toISOString());
  assert.deepEqual(ranges, [{ since: DAY.since, until: reply.body.until }]);
});

test('GET /costs with a bad range is 400 with the problems, and the service is not asked', async (t) => {
  const { call, ranges } = await setup(t);
  const cases: [string, string, RegExp][] = [
    ['no since', `/costs?until=${DAY.until}`, /since is missing/],
    ['since not a time', '/costs?since=yesterday', /since must be an ISO date and time, such as 2026-11-02T09:30:00.000Z/],
    ['since without a time', '/costs?since=2026-11-02', /since must be an ISO date and time/],
    ['since twice', `/costs?since=${DAY.since}&since=${DAY.since}`, /since must be an ISO date and time/],
    ['until not a time', `/costs?since=${DAY.since}&until=2026-13-45T25:00:00Z`, /until must be an ISO date and time/],
    ['since on a day the month lacks', '/costs?since=2026-02-30T00:00:00Z', /since must be an ISO date and time/],
    ['until on a day the month lacks', `/costs?since=${DAY.since}&until=2026-11-31T00:00:00Z`, /until must be an ISO date and time/],
    ['since equal to until', `/costs?since=${DAY.since}&until=${DAY.since}`, /since must be before until/],
    ['since after until', `/costs?since=${DAY.until}&until=${DAY.since}`, /since must be before until/],
    ['since in the future, until now', '/costs?since=2999-01-01T00:00:00.000Z', /since must be before until/],
  ];
  for (const [label, path, pattern] of cases) {
    const reply = await call('GET', path);
    const problems = assertProblems(reply, label);
    assert.ok(problems.some((p) => pattern.test(p)), `${label}: ${problems.join('; ')}`);
    assert.match(reply.body.error, /^Invalid cost range: /, label);
  }

  const both = assertProblems(await call('GET', '/costs?since=x&until=y'));
  assert.equal(both.length, 2, both.join('\n'));
  assert.deepEqual(ranges, []);
});

test('GET /costs takes a leap day: it is a real day', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('GET', '/costs?since=2028-02-29T00:00:00Z&until=2028-03-01T00:00:00Z')).status, 200);
});

// ---------------------------------------------------------------------------
// Anything else
// ---------------------------------------------------------------------------

test('an unknown route is 404 with an error', async (t) => {
  const { call } = await setup(t);
  assertError(await call('GET', '/agents'), 404, /No route for GET \/broker\/agents/);
  assertError(await call('DELETE', '/runners/a-1'), 404);
});

test('an unexpected failure is 500 with an error, and is logged', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { call } = await setup(t, {
    assignments: async () => {
      throw new Error('database is locked');
    },
  });
  const reply = await call('GET', '/assignments');
  assertError(reply, 500, /database is locked/);
  assert.equal(reply.body.problems, undefined);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /\[broker\] GET \/broker\/assignments failed/);
});
