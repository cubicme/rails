import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assignment, AttemptReport, CostLine, ModelPrice, Runner, RunnerRequest, TokenUsage } from '../../shared/broker';
import {
  FakeUsageReader,
  FixedClock,
  MemoryAssignmentStore,
  SequenceIds,
  TEST_NOW,
  exhaustedWindow,
  fallbackConfig,
  testConfig,
} from '../testing/fakes';
import type { BrokerConfig } from '../config.types';
import { createBroker } from './broker';
import { InvalidRequest } from './ports';

function setup(config = testConfig(), store = new MemoryAssignmentStore()) {
  const usage = new FakeUsageReader();
  const clock = new FixedClock();
  const broker = createBroker({ config, usage, assignments: store, clock, ids: new SequenceIds() });
  return { config, usage, store, clock, broker };
}

function runnerOf(assignment: Assignment): Runner {
  assert.equal(assignment.kind, 'runner', assignment.kind === 'none' ? assignment.reason : '');
  return (assignment as { kind: 'runner'; runner: Runner }).runner;
}

/** Lets queued promise callbacks run until `ready` holds. */
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ready(), 'the condition never held');
}

const SESSION_OUT = exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' });

test("a work step on the personal account gets that login's env, the driver's templates and the model flags", async () => {
  const { config, usage, broker } = setup();
  usage.exhaust('claude-work', SESSION_OUT);

  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus', effort: 'high' }));

  assert.deepEqual(runner, {
    assignmentId: 'a-1',
    key: 'run-1/0',
    harness: 'claude',
    kind: 'claude',
    account: 'claude-personal',
    model: 'opus',
    harnessModel: 'claude-opus-5-5',
    effort: 'high',
    driver: 'batch',
    env: { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' },
    command: {
      run: config.harnesses.claude.drivers.batch?.command,
      resume: config.harnesses.claude.drivers.batch?.resume,
    },
    modelArgs: "--model 'claude-opus-5-5' --effort high",
    reason:
      'work accounts exhausted; using personal account claude-personal ' +
      '(claude-work: Session is exhausted until 2026-11-02T14:00:00.000Z)',
    assignedAt: TEST_NOW,
  });
});

test('a step that needs the Artifact tool gets the interactive templates of claude', async () => {
  const { config, broker } = setup();

  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'fable', needs: ['interactive'] }));

  assert.equal(runner.driver, 'interactive');
  assert.deepEqual(runner.command, {
    run: config.harnesses.claude.drivers.interactive?.command,
    resume: config.harnesses.claude.drivers.interactive?.resume,
  });
  assert.equal(runner.modelArgs, "--model 'fable'");
  assert.equal('effort' in runner, false);
});

test('a codex step gets codex flags and an empty env', async () => {
  const { broker } = setup();

  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'gpt-6-astra', effort: 'xhigh' }));

  assert.equal(runner.account, 'chatgpt');
  assert.deepEqual(runner.env, {});
  assert.equal(runner.modelArgs, `-m 'gpt-6-astra' -c 'model_reasoning_effort="xhigh"'`);
});

test('the same key asked twice returns the same runner, even after the account became exhausted in between', async () => {
  const { usage, store, clock, broker } = setup();
  const request: RunnerRequest = { key: 'run-1/0', model: 'opus' };

  const first = await broker.requestRunner(request);
  usage.exhaust('claude-work', SESSION_OUT);
  clock.advance(60_000);
  const again = await broker.requestRunner(request);

  assert.equal(runnerOf(first).account, 'claude-work');
  assert.deepEqual(again, first);
  assert.equal(usage.reads, 1);
  assert.equal(store.records.length, 1);
});

test('a replayed key returns its stored assignment even after its model left the catalog', async () => {
  const { store, broker } = setup();
  const request: RunnerRequest = { key: 'run-1/0', model: 'gpt-6-luna', effort: 'high', pin: { harness: 'codex', account: 'chatgpt' } };
  const first = await broker.requestRunner(request);

  // A restart with a broker.json that no longer has the model (nor its harness entry), on the same store.
  const changed = testConfig();
  changed.models = changed.models.filter((m) => m.id !== 'gpt-6-luna');
  delete changed.harnesses.codex.models['gpt-6-luna'];
  const usage = new FakeUsageReader();
  const restarted = createBroker({ config: changed, usage, assignments: store, clock: new FixedClock(), ids: new SequenceIds() });

  assert.deepEqual(await restarted.requestRunner(request), first);
  assert.equal(usage.reads, 0);
  assert.equal(store.records.length, 1);
  // A new key with that model is refused as it should be.
  await assert.rejects(
    restarted.requestRunner({ ...request, key: 'run-2/0' }),
    (err: unknown) => err instanceof InvalidRequest && err.problems.includes('unknown model "gpt-6-luna"'),
  );
});

test('a none answer is kept too, and the same key gets it again', async () => {
  const { usage, store, broker } = setup();
  usage.set('chatgpt', { unavailableModels: ['gpt-6-astra'] });

  const first = await broker.requestRunner({ key: 'run-1/0', model: 'gpt-6-astra' });
  usage.set('chatgpt');
  const again = await broker.requestRunner({ key: 'run-1/0', model: 'gpt-6-astra' });

  assert.equal(first.kind, 'none');
  assert.deepEqual(again, first);
  assert.deepEqual(store.records, [
    { assignment: first, key: 'run-1/0', request: { key: 'run-1/0', model: 'gpt-6-astra' }, requestedAt: TEST_NOW },
  ]);
});

test('usage that cannot be read counts as available, and the availability lists the error', async () => {
  const { usage, broker } = setup();
  usage.set('claude-work', { error: 'keychain read timed out' });

  const availability = await broker.availability();
  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus' }));

  assert.equal(availability.find((a) => a.accountId === 'claude-work')?.error, 'keychain read timed out');
  assert.equal(runner.account, 'claude-work');
});

test('the availability is read again only when asked to refresh', async () => {
  const { usage, broker } = setup();

  await broker.availability();
  await broker.availability({ refresh: true });

  assert.deepEqual(usage.refreshes, [false, true]);
});

test('two requests in flight for the last available account are decided one after the other', async () => {
  const { usage, store, broker } = setup();
  usage.hold = true;

  const first = broker.requestRunner({ key: 'run-1/0', model: 'opus' });
  const second = broker.requestRunner({ key: 'run-2/0', model: 'opus' });

  // The first is deciding; the second waits for it and has not read the usage yet.
  await until(() => usage.waiting === 1);
  assert.equal(usage.reads, 1);
  usage.release();
  assert.equal(runnerOf(await first).account, 'claude-work');

  // The first step used up the work account. The second, decided only now, sees that.
  usage.exhaust('claude-work', SESSION_OUT);
  await until(() => usage.waiting === 1);
  assert.equal(usage.reads, 2);
  usage.release();
  const secondRunner = runnerOf(await second);
  assert.equal(secondRunner.account, 'claude-personal');
  assert.match(secondRunner.reason, /^work accounts exhausted/);

  assert.deepEqual(
    store.records.map((r) => [r.key, runnerOf(r.assignment).assignmentId]),
    [
      ['run-1/0', 'a-1'],
      ['run-2/0', 'a-2'],
    ],
  );
});

test('the same key asked twice at once is decided once', async () => {
  const { usage, store, broker } = setup();
  usage.hold = true;

  const first = broker.requestRunner({ key: 'run-1/0', model: 'opus' });
  const second = broker.requestRunner({ key: 'run-1/0', model: 'opus' });
  await until(() => usage.waiting === 1);
  usage.release();

  assert.deepEqual(await second, await first);
  assert.equal(usage.reads, 1);
  assert.equal(store.records.length, 1);
});

test('a failed request does not stop the ones queued after it', async () => {
  const { usage, store, broker } = setup();
  const add = store.add.bind(store);
  let failures = 1;
  store.add = async (record) => {
    if (failures-- > 0) throw new Error('disk full');
    return add(record);
  };

  const first = broker.requestRunner({ key: 'run-1/0', model: 'opus' });
  const second = broker.requestRunner({ key: 'run-2/0', model: 'opus' });

  await assert.rejects(first, /disk full/);
  assert.equal(runnerOf(await second).key, 'run-2/0');
  assert.equal(usage.reads, 2);
  assert.deepEqual(store.records.map((r) => r.key), ['run-2/0']);
});

test('runner(id) gives the runner of an assignment, and nothing for an unknown id or a none answer', async () => {
  const { usage, broker } = setup();
  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus' }));
  usage.set('chatgpt', { unavailableModels: ['gpt-6-luna'] });
  await broker.requestRunner({ key: 'run-2/0', model: 'gpt-6-luna' });

  assert.deepEqual(await broker.runner(runner.assignmentId), runner);
  assert.equal(await broker.runner('a-404'), undefined);
});

test('a report with tokens is kept with its assignment and listed; a repeat replaces it', async () => {
  const { broker } = setup();
  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus' }));
  await broker.requestRunner({ key: 'run-1/1', model: 'gpt-6-luna' });
  const failed: AttemptReport = {
    status: 'failed',
    exitCode: 1,
    failure: { kind: 'capacity', message: 'usage limit reached' },
    tokens: { input: 1200, output: 30 },
    finishedAt: '2026-11-02T09:05:00.000Z',
  };
  const succeeded: AttemptReport = {
    status: 'succeeded',
    exitCode: 0,
    tokens: { input: 5400, output: 900, cached: 4000 },
    finishedAt: '2026-11-02T09:20:00.000Z',
  };

  assert.equal(await broker.report(runner.assignmentId, failed), true);
  assert.deepEqual((await broker.assignments(10)).find((r) => r.key === 'run-1/0')?.report, failed);

  assert.equal(await broker.report(runner.assignmentId, succeeded), true);
  const listed = await broker.assignments(10);
  assert.deepEqual(listed.map((r) => r.key), ['run-1/1', 'run-1/0']);
  assert.deepEqual(listed[1].report, succeeded);
  assert.equal(listed[0].report, undefined);
  assert.deepEqual(listed[1].assignment, { kind: 'runner', runner });

  assert.equal(await broker.report('a-404', succeeded), false);
  assert.deepEqual((await broker.assignments(1)).map((r) => r.key), ['run-1/1']);
});

test('invalid requests are refused with every problem at once (InvalidRequest)', async () => {
  const { usage, store, broker } = setup();
  const bad = {
    key: '  ',
    model: 'gpt-7',
    effort: 'ultra',
    personal: 'yes',
    needs: ['interactive', 'teleport', 'skill:', 'skill:advanced-team-skills'],
    pin: { harness: 'pi', account: 'nobody' },
  } as unknown as RunnerRequest;

  await assert.rejects(broker.requestRunner(bad), (err: unknown) => {
    assert.ok(err instanceof InvalidRequest);
    assert.deepEqual(err.problems, [
      'key must be a non-blank string',
      'unknown model "gpt-7"',
      'effort must be one of low, medium, high, xhigh, max',
      'personal must be true or false',
      'unknown need "teleport"; a need is interactive, resume or skill:<name>',
      'unknown need "skill:"; a need is interactive, resume or skill:<name>',
      'unknown pinned harness "pi"',
      'unknown pinned account "nobody"',
    ]);
    return true;
  });

  await assert.rejects(
    broker.requestRunner({ key: 'run-1/0', model: 'gpt-6-luna', effort: 'max' }),
    (err: unknown) => err instanceof InvalidRequest && err.problems.join() === 'no harness accepts effort max for gpt-6-luna',
  );
  await assert.rejects(
    broker.requestRunner({ key: 'run-1/0', model: 'opus', needs: 'interactive', pin: 'claude' } as unknown as RunnerRequest),
    (err: unknown) =>
      err instanceof InvalidRequest &&
      err.problems.join('|') === 'needs must be a list|pin must be { harness, account }',
  );
  await assert.rejects(
    broker.requestRunner(null as unknown as RunnerRequest),
    (err: unknown) => err instanceof InvalidRequest && err.problems.join() === 'the request must be an object',
  );

  assert.equal(usage.reads, 0);
  assert.equal(store.records.length, 0);
});

test('a valid need that no harness has is not a bad request: it is answered none', async () => {
  const { broker } = setup();

  const assignment = await broker.requestRunner({ key: 'run-1/0', model: 'opus', needs: ['skill:advanced-team-skills'] });

  assert.equal(assignment.kind, 'none');
});

test('the request is kept as asked, with only the fields the contract knows', async () => {
  const { store, broker } = setup();
  const request = {
    key: 'run-1/0',
    model: 'opus',
    effort: 'low',
    personal: false,
    needs: ['resume'],
    pin: { harness: 'claude', account: 'claude-work', extra: 1 },
    junk: 'dropped',
  } as unknown as RunnerRequest;

  await broker.requestRunner(request);

  assert.deepEqual(store.records[0].request, {
    key: 'run-1/0',
    model: 'opus',
    effort: 'low',
    personal: false,
    needs: ['resume'],
    pin: { harness: 'claude', account: 'claude-work' },
  });
});

test('blocked accounts are kept with only their account and until, the time in UTC, and an account that left broker.json is fine', async () => {
  const { store, broker } = setup();
  const request = {
    key: 'run-1/0',
    model: 'opus',
    blocked: [
      { account: 'claude-work', until: '2026-11-02T13:45:00+04:00', why: 'session limit' },
      { account: 'claude-retired', until: '2026-11-02T10:00:00Z' },
    ],
  } as unknown as RunnerRequest;

  await broker.requestRunner(request);

  assert.deepEqual(store.records[0].request, {
    key: 'run-1/0',
    model: 'opus',
    blocked: [
      { account: 'claude-work', until: '2026-11-02T09:45:00.000Z' },
      { account: 'claude-retired', until: '2026-11-02T10:00:00.000Z' },
    ],
  });
});

test('malformed blocked accounts, a repeated one and blocked accounts with a pin are refused with every problem at once', async () => {
  const { usage, store, broker } = setup();
  const refused = async (blocked: unknown, extra: Partial<RunnerRequest> = {}) => {
    let problems: string[] = [];
    await assert.rejects(broker.requestRunner({ key: 'run-1/0', model: 'opus', ...extra, blocked } as RunnerRequest), (err: unknown) => {
      assert.ok(err instanceof InvalidRequest);
      problems = err.problems;
      return true;
    });
    return problems;
  };

  assert.deepEqual(await refused('claude-work'), ['blocked must be a list of { account, until }']);
  assert.deepEqual(
    await refused([
      'claude-work',
      { account: ' ', until: '2026-11-02T10:00:00.000Z' },
      { account: 'claude-work', until: 'tomorrow' },
      { account: 'claude-personal', until: '2026-11-02T10:00:00' },
      { account: 'chatgpt', until: '2026-02-30T10:00:00Z' },
      { account: 'claude-work', until: '2026-11-02T11:00:00.000Z' },
    ]),
    [
      'blocked[0] must be { account, until }',
      'blocked[1].account must be a non-blank account id',
      'blocked[2].until must be an ISO date and time, such as 2026-11-02T09:30:00.000Z',
      'blocked[3].until must be an ISO date and time, such as 2026-11-02T09:30:00.000Z',
      'blocked[4].until must be an ISO date and time, such as 2026-11-02T09:30:00.000Z',
      'blocked lists account "claude-work" more than once',
    ],
  );
  assert.deepEqual(
    await refused([{ account: 'claude-personal', until: '2026-11-02T10:00:00.000Z' }], { pin: { harness: 'claude', account: 'claude-work' } }),
    ['blocked accounts cannot go with a pin: a pinned attempt keeps its account'],
  );

  assert.equal(usage.reads, 0);
  assert.equal(store.records.length, 0);
});

test('a fallback runner is built from the model that runs: its harness templates, login env, flags and id, decided on one usage read', async () => {
  const { config, usage, store, broker } = setup(fallbackConfig());
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);

  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus', effort: 'xhigh' }));

  assert.deepEqual(
    [runner.harness, runner.kind, runner.account, runner.model, runner.harnessModel, runner.effort, runner.driver],
    ['codex', 'codex', 'chatgpt', 'gpt-6-astra', 'gpt-6-astra', 'xhigh', 'batch'],
  );
  assert.deepEqual(runner.command, { run: config.harnesses.codex.drivers.batch?.command, resume: config.harnesses.codex.drivers.batch?.resume });
  assert.deepEqual(runner.env, {});
  assert.equal(runner.modelArgs, `-m 'gpt-6-astra' -c 'model_reasoning_effort="xhigh"'`);
  assert.match(runner.reason, /^fallback to gpt-6-astra: .*; no account can run opus now/);
  assert.equal(usage.reads, 1);
  assert.equal(store.records[0].request.model, 'opus');
});

test('the fallback is one step: a model whose fallback has its own fallback never goes on to the third', async () => {
  const config = fallbackConfig();
  config.models.find((m) => m.id === 'gpt-6-astra')!.fallback = 'gpt-6-luna';
  const { usage, broker } = setup(config);
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT).set('chatgpt', { unavailableModels: ['gpt-6-astra'] });

  const opus = await broker.requestRunner({ key: 'run-1/0', model: 'opus' });

  assert.equal(opus.kind, 'none');
  assert.doesNotMatch(opus.kind === 'none' ? opus.reason : '', /gpt-6-luna/);
  assert.equal(runnerOf(await broker.requestRunner({ key: 'run-2/0', model: 'gpt-6-luna' })).model, 'gpt-6-luna');
});

test('with fallbacks both ways and every login out, the answer is none after one try of each model', async () => {
  const { usage, broker } = setup(fallbackConfig());
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT).exhaust('chatgpt', SESSION_OUT);

  const none = await broker.requestRunner({ key: 'run-1/0', model: 'opus' });

  assert.equal(none.kind, 'none');
  const reason = none.kind === 'none' ? none.reason : '';
  assert.equal(reason.match(/fallback to/g)?.length, 1);
  assert.equal(none.kind === 'none' && none.retryAt, '2026-11-02T14:00:00.000Z');
});

test('a broker.json without fallbacks keeps the old answer: none when the logins of the model are out', async () => {
  const { usage, broker } = setup(testConfig());
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);

  const none = await broker.requestRunner({ key: 'run-1/0', model: 'opus' });

  assert.equal(none.kind, 'none');
  assert.doesNotMatch(none.kind === 'none' ? none.reason : '', /fallback/);
});

test('a request the requested model cannot take is refused, even when its fallback could take it', async () => {
  const { usage, broker } = setup(fallbackConfig());

  await assert.rejects(
    broker.requestRunner({ key: 'run-1/0', model: 'gpt-6-astra', effort: 'max' }),
    (err: unknown) => err instanceof InvalidRequest && err.problems.join() === 'no harness accepts effort max for gpt-6-astra',
  );
  assert.equal(usage.reads, 0);
});

test('neither a changed catalog copy nor a fallback field in the request changes the fallback the broker uses', async () => {
  const { usage, broker } = setup(fallbackConfig());
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);
  const copy = broker.catalog() as unknown as { models: Record<string, unknown>[] };
  for (const model of copy.models) model.fallback = 'gpt-6-luna';
  copy.models.reverse();

  const runner = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus', fallback: 'gpt-6-luna' } as RunnerRequest));

  assert.equal(runner.model, 'gpt-6-astra');
  assert.ok(!JSON.stringify(broker.catalog()).includes('fallback'));
});

test('a restart with another fallback changes new keys only, and a stored refusal replays after the reset while a new key runs', async () => {
  const store = new MemoryAssignmentStore();
  const before = setup(testConfig(), store);
  before.usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);
  const refused = await before.broker.requestRunner({ key: 'run-1/0', model: 'opus' });
  assert.equal(refused.kind, 'none');

  const after = setup(fallbackConfig(), store);
  after.clock.set('2026-11-02T14:00:00.000Z');
  after.usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);

  assert.deepEqual(await after.broker.requestRunner({ key: 'run-1/0', model: 'opus' }), refused);
  assert.equal(after.usage.reads, 0);
  assert.equal(runnerOf(await after.broker.requestRunner({ key: 'run-1/1', model: 'opus' })).model, 'gpt-6-astra');
  after.usage.set('claude-work').set('claude-personal');
  assert.equal(runnerOf(await after.broker.requestRunner({ key: 'run-1/2', model: 'opus' })).model, 'opus');
  assert.deepEqual(await after.broker.requestRunner({ key: 'run-1/0', model: 'opus' }), refused);
});

test('blocked accounts count for their own request only, and a new broker on an empty store honors them as sent', async () => {
  const blocked = [{ account: 'claude-work', until: '2026-11-02T10:00:00.000Z' }];
  const { broker } = setup();

  const withBlock = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus', blocked }));
  const without = runnerOf(await broker.requestRunner({ key: 'run-2/0', model: 'opus' }));
  const fresh = runnerOf(await setup().broker.requestRunner({ key: 'run-1/0', model: 'opus', blocked }));

  assert.equal(withBlock.account, 'claude-personal');
  assert.equal(without.account, 'claude-work');
  assert.equal(fresh.account, 'claude-personal');
});

test('the catalog from the service never contains command templates, env values, emails or tokens', () => {
  const { config, broker } = setup();

  const text = JSON.stringify(broker.catalog());

  assert.ok(!text.includes(String(config.harnesses.claude.drivers.batch?.command)));
  assert.ok(!text.includes('/Users/test/.claude-personal'));
  assert.deepEqual(broker.catalog().accounts.map((a) => a.id), ['claude-work', 'claude-personal', 'chatgpt']);
});

// ---------------------------------------------------------------------------
// Costs: succeeded reports in a range, per account and per model, at today's prices
// ---------------------------------------------------------------------------

const FABLE_PRICE: ModelPrice = { input: 10, cached: 0.25, cacheWrite: 20, output: 50 };
const OPUS_PRICE: ModelPrice = { input: 4, cached: 0.2, cacheWrite: 8, output: 20 };
const ASTRA_PRICE: ModelPrice = { input: 10, cached: 1, cacheWrite: 0, output: 50 };

/** testConfig with fable, opus and gpt-6-astra priced; gpt-6-luna has no price. */
function pricedConfig(): BrokerConfig {
  const config = testConfig();
  const prices: Record<string, ModelPrice> = { fable: FABLE_PRICE, opus: OPUS_PRICE, 'gpt-6-astra': ASTRA_PRICE };
  for (const model of config.models) if (prices[model.id]) model.price = prices[model.id];
  return config;
}

/** A broker on `config` and `store`, and `attempt`, which asks for a runner and reports on it. */
function costSetup(config = pricedConfig(), store = new MemoryAssignmentStore()) {
  const { broker } = setup(config, store);
  let keys = 0;
  async function attempt(request: Omit<RunnerRequest, 'key'>, report: Partial<AttemptReport> = {}): Promise<Runner> {
    const runner = runnerOf(await broker.requestRunner({ key: `run-${++keys}/0`, ...request }));
    await broker.report(runner.assignmentId, { status: 'succeeded', finishedAt: '2026-11-02T09:30:00.000Z', ...report });
    return runner;
  }
  return { broker, attempt };
}

const DAY = { since: '2026-11-02T00:00:00.000Z', until: '2026-11-03T00:00:00.000Z' };

/** The lines with usd rounded to a millionth of a dollar, so float sums compare. */
function rounded(lines: CostLine[]): CostLine[] {
  return lines.map((l) => (l.usd === undefined ? l : { ...l, usd: Math.round(l.usd * 1e6) / 1e6 }));
}

// $2.00 fresh input + $0.15 cache reads + $4.00 cache writes + $5.00 output at the Fable price.
const FABLE_RUN: TokenUsage = { input: 1_000_000, output: 100_000, cached: 600_000, cacheWrite: 200_000 };
// $1.00 fresh input + $0.50 output at the Fable price.
const FABLE_SMALL: TokenUsage = { input: 100_000, output: 10_000 };
// $0.40 fresh input + $0.08 cache reads + $1.00 output at the Opus price.
const OPUS_RUN: TokenUsage = { input: 500_000, output: 50_000, cached: 400_000 };
// $5.00 fresh input + $1.50 cache reads + $0.50 output at the Astra price; Codex reports no cache writes.
const ASTRA_RUN: TokenUsage = { input: 2_000_000, output: 10_000, cached: 1_500_000, cacheWrite: 0 };

test('costs sums the succeeded reports that finished in the range, per account and per model, at the list price', async () => {
  const { broker, attempt } = costSetup();
  await attempt({ model: 'fable' }, { tokens: FABLE_RUN, finishedAt: '2026-11-02T00:00:00.000Z' });
  await attempt({ model: 'fable', personal: true }, { tokens: FABLE_SMALL });
  await attempt({ model: 'opus', personal: true }, { tokens: OPUS_RUN });
  await attempt({ model: 'gpt-6-astra' }, { tokens: ASTRA_RUN, finishedAt: '2026-11-02T23:59:59.999Z' });

  const report = await broker.costs(DAY);

  assert.equal(report.since, DAY.since);
  assert.equal(report.until, DAY.until);
  assert.deepEqual(rounded(report.accounts), [
    { id: 'claude-work', label: 'Claude (work)', attempts: 1, tokens: FABLE_RUN, usd: 11.15 },
    {
      id: 'claude-personal',
      label: 'Claude (personal)',
      attempts: 2,
      tokens: { input: 600_000, output: 60_000, cached: 400_000 },
      usd: 2.98,
    },
    { id: 'chatgpt', label: 'ChatGPT', attempts: 1, tokens: ASTRA_RUN, usd: 7 },
  ]);
  assert.deepEqual(rounded(report.models), [
    {
      id: 'fable',
      label: 'Fable',
      attempts: 2,
      tokens: { input: 1_100_000, output: 110_000, cached: 600_000, cacheWrite: 200_000 },
      usd: 12.65,
    },
    { id: 'opus', label: 'Opus', attempts: 1, tokens: OPUS_RUN, usd: 1.48 },
    { id: 'gpt-6-astra', label: 'GPT-6 Astra', attempts: 1, tokens: ASTRA_RUN, usd: 7 },
  ]);
});

test('failed and cancelled attempts, reports outside the range and runners without a report never count', async () => {
  const { broker, attempt } = costSetup();
  await attempt({ model: 'opus' }, { tokens: OPUS_RUN });
  await attempt({ model: 'opus' }, { status: 'failed', tokens: FABLE_RUN, failure: { kind: 'capacity', message: 'limit' } });
  await attempt({ model: 'opus' }, { status: 'cancelled', tokens: FABLE_RUN });
  await attempt({ model: 'opus' }, { tokens: FABLE_RUN, finishedAt: '2026-11-01T23:59:59.999Z' });
  await attempt({ model: 'opus' }, { tokens: FABLE_RUN, finishedAt: DAY.until });
  // A succeeded attempt whose tokens could not be read adds nothing: there is nothing to price.
  await attempt({ model: 'opus' });
  runnerOf(await broker.requestRunner({ key: 'no-report/0', model: 'opus' }));

  const report = await broker.costs(DAY);

  assert.deepEqual(rounded(report.accounts), [{ id: 'claude-work', label: 'Claude (work)', attempts: 1, tokens: OPUS_RUN, usd: 1.48 }]);
  assert.deepEqual(rounded(report.models), [{ id: 'opus', label: 'Opus', attempts: 1, tokens: OPUS_RUN, usd: 1.48 }]);
  // The report that finished at `until` belongs to the next range; a range with no report has no lines.
  const next = await broker.costs({ since: DAY.until, until: '2026-11-04T00:00:00.000Z' });
  assert.deepEqual(rounded(next.models), [{ id: 'opus', label: 'Opus', attempts: 1, tokens: FABLE_RUN, usd: 4.52 }]);
  assert.deepEqual(await broker.costs({ since: '2026-11-05T00:00:00.000Z', until: '2026-11-06T00:00:00.000Z' }), {
    since: '2026-11-05T00:00:00.000Z',
    until: '2026-11-06T00:00:00.000Z',
    accounts: [],
    models: [],
  });
});

test('a report sent again replaces the first: it counts once, and a success turned failure or cancel counts no more', async () => {
  const { broker, attempt } = costSetup();
  const first = await attempt({ model: 'opus' }, { tokens: OPUS_RUN });
  const second = await attempt({ model: 'opus' }, { tokens: OPUS_RUN });
  await broker.report(first.assignmentId, { status: 'succeeded', tokens: OPUS_RUN, finishedAt: '2026-11-02T09:31:00.000Z' });
  assert.deepEqual(rounded((await broker.costs(DAY)).models), [
    { id: 'opus', label: 'Opus', attempts: 2, tokens: { input: 1_000_000, output: 100_000, cached: 800_000 }, usd: 2.96 },
  ]);

  await broker.report(first.assignmentId, { status: 'failed', tokens: OPUS_RUN, finishedAt: '2026-11-02T09:40:00.000Z' });
  await broker.report(second.assignmentId, { status: 'cancelled', tokens: OPUS_RUN, finishedAt: '2026-11-02T09:40:00.000Z' });

  assert.deepEqual(await broker.costs(DAY), { ...DAY, accounts: [], models: [] });
});

test('a fallback attempt is priced at the model that ran, and an attempt that hit a usage limit never counts', async () => {
  const config = pricedConfig();
  for (const model of config.models) if (model.id === 'opus') model.fallback = 'gpt-6-astra';
  const store = new MemoryAssignmentStore();
  const { usage, broker } = setup(config, store);
  usage.exhaust('claude-work', SESSION_OUT).exhaust('claude-personal', SESSION_OUT);

  const ran = runnerOf(await broker.requestRunner({ key: 'run-1/0', model: 'opus' }));
  await broker.report(ran.assignmentId, { status: 'succeeded', tokens: ASTRA_RUN, finishedAt: '2026-11-02T09:30:00.000Z' });
  usage.set('claude-work');
  const limited = runnerOf(await broker.requestRunner({ key: 'run-2/0', model: 'opus' }));
  await broker.report(limited.assignmentId, {
    status: 'failed',
    failure: { kind: 'usage_limit', message: 'session limit' },
    tokens: OPUS_RUN,
    finishedAt: '2026-11-02T09:40:00.000Z',
  });

  const report = await broker.costs(DAY);

  assert.equal(limited.model, 'opus');
  assert.deepEqual(rounded(report.models), [{ id: 'gpt-6-astra', label: 'GPT-6 Astra', attempts: 1, tokens: ASTRA_RUN, usd: 7 }]);
  assert.deepEqual(rounded(report.accounts), [{ id: 'chatgpt', label: 'ChatGPT', attempts: 1, tokens: ASTRA_RUN, usd: 7 }]);
});

test('a line with a model that has no price keeps its tokens and has no usd', async () => {
  const { broker, attempt } = costSetup();
  const luna: TokenUsage = { input: 30_000, output: 2_000, cached: 10_000, cacheWrite: 0 };
  await attempt({ model: 'gpt-6-astra' }, { tokens: ASTRA_RUN });
  await attempt({ model: 'gpt-6-luna' }, { tokens: luna });

  const report = await broker.costs(DAY);

  assert.deepEqual(report.accounts, [
    { id: 'chatgpt', label: 'ChatGPT', attempts: 2, tokens: { input: 2_030_000, output: 12_000, cached: 1_510_000, cacheWrite: 0 } },
  ]);
  assert.deepEqual(rounded(report.models), [
    { id: 'gpt-6-astra', label: 'GPT-6 Astra', attempts: 1, tokens: ASTRA_RUN, usd: 7 },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', attempts: 1, tokens: luna },
  ]);
});

test("changing a price in broker.json and restarting changes the usd of reports made before", async () => {
  const store = new MemoryAssignmentStore();
  await costSetup(pricedConfig(), store).attempt({ model: 'fable' }, { tokens: FABLE_SMALL });

  const doubled = pricedConfig();
  doubled.models[0].price = { input: 20, cached: 0.5, cacheWrite: 40, output: 100 };
  const unpriced = pricedConfig();
  delete unpriced.models[0].price;

  const usdOf = async (config: BrokerConfig) => (await costSetup(config, store).broker.costs(DAY)).models[0].usd;
  assert.equal(await usdOf(pricedConfig()), 1.5);
  assert.equal(await usdOf(doubled), 3);
  assert.equal(await usdOf(unpriced), undefined);
});

test('a report on a model or an account that left broker.json still counts, under its id and without a price', async () => {
  const store = new MemoryAssignmentStore();
  const before = costSetup(pricedConfig(), store);
  await before.attempt({ model: 'fable' }, { tokens: FABLE_SMALL });
  await before.attempt({ model: 'opus' }, { tokens: OPUS_RUN });
  await before.attempt({ model: 'gpt-6-astra' }, { tokens: ASTRA_RUN });

  const changed = pricedConfig();
  changed.models = changed.models.filter((m) => m.id === 'opus');
  delete changed.harnesses.claude.models.fable;
  delete changed.harnesses.codex;
  changed.accounts = changed.accounts.filter((a) => a.id !== 'chatgpt');

  const report = await costSetup(changed, store).broker.costs(DAY);

  assert.deepEqual(rounded(report.accounts), [
    { id: 'claude-work', label: 'Claude (work)', attempts: 2, tokens: { input: 600_000, output: 60_000, cached: 400_000 } },
    { id: 'chatgpt', label: 'chatgpt', attempts: 1, tokens: ASTRA_RUN },
  ]);
  assert.deepEqual(rounded(report.models), [
    { id: 'opus', label: 'Opus', attempts: 1, tokens: OPUS_RUN, usd: 1.48 },
    { id: 'fable', label: 'fable', attempts: 1, tokens: FABLE_SMALL },
    { id: 'gpt-6-astra', label: 'gpt-6-astra', attempts: 1, tokens: ASTRA_RUN },
  ]);
});
