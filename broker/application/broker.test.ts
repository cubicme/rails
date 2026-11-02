import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assignment, AttemptReport, Runner, RunnerRequest } from '../../shared/broker';
import {
  FakeUsageReader,
  FixedClock,
  MemoryAssignmentStore,
  SequenceIds,
  TEST_NOW,
  exhaustedWindow,
  testConfig,
} from '../testing/fakes';
import { createBroker } from './broker';
import { InvalidRequest } from './ports';

function setup() {
  const config = testConfig();
  const usage = new FakeUsageReader();
  const store = new MemoryAssignmentStore();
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

test('the catalog from the service never contains command templates, env values, emails or tokens', () => {
  const { config, broker } = setup();

  const text = JSON.stringify(broker.catalog());

  assert.ok(!text.includes(String(config.harnesses.claude.drivers.batch?.command)));
  assert.ok(!text.includes('/Users/test/.claude-personal'));
  assert.deepEqual(broker.catalog().accounts.map((a) => a.id), ['claude-work', 'claude-personal', 'chatgpt']);
});
