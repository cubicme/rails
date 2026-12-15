import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { createBrokerClient } from '../../server/brokerClient';
import type { AssignmentRecord, AttemptReport, Runner } from '../../shared/broker';
import { createBroker } from '../application/broker';
import type { AssignmentStore } from '../application/ports';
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
import { createAssignmentStore } from './assignments';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function runnerRecord(key: string, assignmentId: string): AssignmentRecord {
  const runner: Runner = {
    assignmentId,
    key,
    harness: 'claude',
    kind: 'claude',
    account: 'claude-work',
    model: 'opus',
    harnessModel: 'claude-opus-5-5',
    effort: 'high',
    driver: 'batch',
    env: { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' },
    command: {
      run: 'claude -p {model_args} < "{prompt_file}" | tee "{log_file}"',
      resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}" | tee "{log_file}"',
    },
    modelArgs: "--model 'claude-opus-5-5' --effort high",
    reason: 'claude on claude-work: the first that fits',
    assignedAt: TEST_NOW,
  };
  return {
    assignment: { kind: 'runner', runner },
    key,
    request: { key, model: 'opus', effort: 'high', needs: ['resume'] },
    requestedAt: TEST_NOW,
  };
}

function noneRecord(key: string): AssignmentRecord {
  return {
    assignment: { kind: 'none', reason: 'claude-personal: Session exhausted', retryAt: '2026-11-02T14:00:00.000Z' },
    key,
    request: { key, model: 'fable', personal: true },
    requestedAt: TEST_NOW,
  };
}

const SUCCEEDED: AttemptReport = {
  status: 'succeeded',
  exitCode: 0,
  tokens: { input: 1200, output: 340, cached: 800 },
  finishedAt: '2026-11-02T09:30:00.000Z',
};

const FAILED: AttemptReport = {
  status: 'failed',
  exitCode: 1,
  failure: { kind: 'capacity', message: 'usage limit reached' },
  finishedAt: '2026-11-02T09:40:00.000Z',
};

// ---------------------------------------------------------------------------
// The behaviour every AssignmentStore has; run against each implementation
// ---------------------------------------------------------------------------

function behavesLikeAnAssignmentStore(name: string, make: () => AssignmentStore): void {
  describe(`${name} assignment store`, () => {
    test('an unknown key or id finds nothing', async () => {
      const store = make();
      assert.equal(await store.byKey('run-1/0'), undefined);
      assert.equal(await store.byId('a-1'), undefined);
      assert.deepEqual(await store.list(50), []);
    });

    test('a runner is found by its key and by its id, as it was added', async () => {
      const store = make();
      const record = runnerRecord('run-1/0', 'a-1');
      await store.add(record);
      assert.deepEqual(await store.byKey('run-1/0'), record);
      assert.deepEqual(await store.byId('a-1'), record);
    });

    test('a none answer is found by its key; it has no id', async () => {
      const store = make();
      const record = noneRecord('run-1/0');
      await store.add(record);
      assert.deepEqual(await store.byKey('run-1/0'), record);
      assert.equal(await store.byId('run-1/0'), undefined);
    });

    test('many none answers are kept: only a runner has an id', async () => {
      const store = make();
      await store.add(noneRecord('run-1/0'));
      await store.add(noneRecord('run-2/0'));
      await store.add(noneRecord('run-3/0'));
      assert.deepEqual(
        (await store.list(50)).map((r) => r.key),
        ['run-3/0', 'run-2/0', 'run-1/0'],
      );
    });

    test('refuses a key that is already stored, and keeps the first record', async () => {
      const store = make();
      const first = runnerRecord('run-1/0', 'a-1');
      await store.add(first);
      await assert.rejects(store.add(runnerRecord('run-1/0', 'a-2')), /key run-1\/0 is already stored/);
      await assert.rejects(store.add(noneRecord('run-1/0')), /key run-1\/0 is already stored/);
      assert.deepEqual(await store.byKey('run-1/0'), first);
      assert.equal(await store.byId('a-2'), undefined);
      assert.equal((await store.list(50)).length, 1);
    });

    test('refuses an assignment id that is already stored under another key', async () => {
      const store = make();
      const first = runnerRecord('run-1/0', 'a-1');
      await store.add(first);
      await assert.rejects(store.add(runnerRecord('run-2/0', 'a-1')), /id a-1 is already stored/);
      assert.equal(await store.byKey('run-2/0'), undefined);
      assert.deepEqual(await store.byId('a-1'), first);
    });

    test('what goes in and what comes out are copies', async () => {
      const store = make();
      const record = runnerRecord('run-1/0', 'a-1');
      await store.add(record);
      (record.request as { model: string }).model = 'changed after add';

      const found = await store.byId('a-1');
      assert.ok(found);
      assert.equal(found.request.model, 'opus');
      found.request.model = 'changed after read';
      assert.equal((await store.byKey('run-1/0'))?.request.model, 'opus');
      const [listed] = await store.list(1);
      listed.key = 'changed after list';
      assert.equal((await store.list(1))[0].key, 'run-1/0');
    });

    test('a report is kept with its assignment; a repeat replaces it', async () => {
      const store = make();
      await store.add(runnerRecord('run-1/0', 'a-1'));
      await store.add(runnerRecord('run-2/0', 'a-2'));

      assert.equal(await store.setReport('a-1', SUCCEEDED), true);
      assert.deepEqual((await store.byId('a-1'))?.report, SUCCEEDED);
      assert.deepEqual((await store.byKey('run-1/0'))?.report, SUCCEEDED);
      assert.equal((await store.byId('a-2'))?.report, undefined);

      assert.equal(await store.setReport('a-1', FAILED), true);
      assert.deepEqual(await store.byId('a-1'), { ...runnerRecord('run-1/0', 'a-1'), report: FAILED });
      assert.deepEqual(
        (await store.list(50)).map((r) => [r.key, r.report?.status]),
        [
          ['run-2/0', undefined],
          ['run-1/0', 'failed'],
        ],
      );
    });

    test('a report for an unknown assignment is refused with false', async () => {
      const store = make();
      await store.add(noneRecord('run-1/0'));
      assert.equal(await store.setReport('a-1', SUCCEEDED), false);
      // A none answer has no id, so its key does not reach it either.
      assert.equal(await store.setReport('run-1/0', SUCCEEDED), false);
      assert.equal((await store.byKey('run-1/0'))?.report, undefined);
    });

    test('lists newest first, up to the limit', async () => {
      const store = make();
      await store.add(runnerRecord('run-1/0', 'a-1'));
      await store.add(noneRecord('run-1/1'));
      await store.add(runnerRecord('run-2/0', 'a-2'));
      // A report changes a record, not its place in the list.
      await store.setReport('a-1', SUCCEEDED);

      assert.deepEqual(
        (await store.list(50)).map((r) => r.key),
        ['run-2/0', 'run-1/1', 'run-1/0'],
      );
      assert.deepEqual(
        (await store.list(2)).map((r) => r.key),
        ['run-2/0', 'run-1/1'],
      );
      assert.deepEqual((await store.list(3))[2], { ...runnerRecord('run-1/0', 'a-1'), report: SUCCEEDED });
    });

    test('a limit of zero or less lists nothing', async () => {
      const store = make();
      await store.add(runnerRecord('run-1/0', 'a-1'));
      assert.deepEqual(await store.list(0), []);
      assert.deepEqual(await store.list(-1), []);
    });

    test('reportedBetween finds the reports that finished in [since, until), whatever their status', async () => {
      const store = make();
      /** Adds runner run-<n>/0 (id a-<n>) and reports on it. */
      const reported = async (n: number, report: AttemptReport) => {
        await store.add(runnerRecord(`run-${n}/0`, `a-${n}`));
        await store.setReport(`a-${n}`, report);
      };
      await reported(1, { ...SUCCEEDED, finishedAt: '2026-11-02T09:00:00.000Z' });
      await reported(2, { ...FAILED, finishedAt: '2026-11-02T09:59:59.999Z' });
      await reported(3, { ...SUCCEEDED, finishedAt: '2026-11-02T10:00:00.000Z' });
      await reported(4, { ...SUCCEEDED, finishedAt: '2026-11-02T08:59:59.999Z' });
      await store.add(runnerRecord('run-5/0', 'a-5'));
      await store.add(noneRecord('run-6/0'));

      const found = await store.reportedBetween('2026-11-02T09:00:00.000Z', '2026-11-02T10:00:00.000Z');

      assert.deepEqual(found.map((r) => r.key).sort(), ['run-1/0', 'run-2/0']);
      assert.deepEqual(found.find((r) => r.key === 'run-2/0'), {
        ...runnerRecord('run-2/0', 'a-2'),
        report: { ...FAILED, finishedAt: '2026-11-02T09:59:59.999Z' },
      });
      assert.deepEqual(await store.reportedBetween('2026-11-02T10:00:00.000Z', '2026-11-02T10:00:00.000Z'), []);
    });
  });
}

behavesLikeAnAssignmentStore('memory', () => new MemoryAssignmentStore());
behavesLikeAnAssignmentStore('sqlite', () => createAssignmentStore(':memory:'));

// ---------------------------------------------------------------------------
// The sqlite file
// ---------------------------------------------------------------------------

describe('sqlite assignment store on a file', () => {
  test('creates the directory and the table, and a store opened later reads the records back', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rails-broker-store-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'data', 'broker', 'broker.sqlite');

    const first = createAssignmentStore(file);
    await first.add(runnerRecord('run-1/0', 'a-1'));
    await first.add(noneRecord('run-1/1'));
    await first.setReport('a-1', SUCCEEDED);

    const again = createAssignmentStore(file);
    assert.deepEqual(await again.list(50), [
      noneRecord('run-1/1'),
      { ...runnerRecord('run-1/0', 'a-1'), report: SUCCEEDED },
    ]);
    await assert.rejects(again.add(noneRecord('run-1/0')), /already stored/);
  });

  test('keeps one row per assignment: key, id (null for none), time and the record as JSON', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rails-broker-store-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'broker.sqlite');

    const store = createAssignmentStore(file);
    await store.add(runnerRecord('run-1/0', 'a-1'));
    await store.add(noneRecord('run-1/1'));
    await store.setReport('a-1', FAILED);

    const db = new DatabaseSync(file, { readOnly: true });
    t.after(() => db.close());
    const columns = db.prepare('PRAGMA table_info(assignments)').all().map((c) => c.name);
    assert.deepEqual(columns, ['rowid', 'key', 'assignment_id', 'requested_at', 'record']);

    const rows = db.prepare('SELECT rowid, key, assignment_id, requested_at, record FROM assignments ORDER BY rowid').all();
    assert.deepEqual(
      rows.map((r) => [r.rowid, r.key, r.assignment_id, r.requested_at]),
      [
        [1, 'run-1/0', 'a-1', TEST_NOW],
        [2, 'run-1/1', null, TEST_NOW],
      ],
    );
    assert.deepEqual(JSON.parse(String(rows[0].record)), { ...runnerRecord('run-1/0', 'a-1'), report: FAILED });
    assert.deepEqual(JSON.parse(String(rows[1].record)), noneRecord('run-1/1'));
  });
});

describe('report times stored before they were kept in UTC', () => {
  test('are rewritten in UTC when the store opens, so a range finds them where they belong', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rails-broker-store-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'broker.sqlite');
    // The store keeps what it is given; before wave 9.2 the HTTP layer passed a client's offset through.
    const old = createAssignmentStore(file);
    await old.add(runnerRecord('run-1/0', 'a-1'));
    await old.add(runnerRecord('run-2/0', 'a-2'));
    await old.add(noneRecord('run-3/0'));
    await old.setReport('a-1', { ...SUCCEEDED, finishedAt: '2026-11-03T01:00:00+04:00' }); // 21:00 UTC on Nov 2
    await old.setReport('a-2', SUCCEEDED);

    const store = createAssignmentStore(file);

    assert.deepEqual(await store.byId('a-1'), {
      ...runnerRecord('run-1/0', 'a-1'),
      report: { ...SUCCEEDED, finishedAt: '2026-11-02T21:00:00.000Z' },
    });
    assert.deepEqual(await store.byId('a-2'), { ...runnerRecord('run-2/0', 'a-2'), report: SUCCEEDED });
    assert.deepEqual(await store.byKey('run-3/0'), noneRecord('run-3/0'));
    assert.deepEqual(
      (await store.reportedBetween('2026-11-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z')).map((r) => r.key).sort(),
      ['run-1/0', 'run-2/0'],
    );
  });
});

// ---------------------------------------------------------------------------
// Through the service: what the store keeps is what a restarted broker answers with
// ---------------------------------------------------------------------------

describe('the broker on a sqlite file', () => {
  test('a replayed key survives a broker restart', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rails-broker-replay-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'broker', 'broker.sqlite');
    const request = { key: 'run-1/0', model: 'opus', effort: 'high' } as const;

    const usage = new FakeUsageReader();
    const before = createBroker({
      config: testConfig(),
      usage,
      assignments: createAssignmentStore(file),
      clock: new FixedClock(),
      ids: new SequenceIds('a-'),
    });
    const first = await before.requestRunner(request);
    assert.equal(first.kind, 'runner');
    assert.equal(usage.reads, 1);

    // The restart: a new store on the same file and a new broker. The store has no close(), so the
    // first one is simply dropped. Should the new broker decide again, it would answer differently:
    // its ids start with b- and the account the first answer used is out now.
    const usageAfter = new FakeUsageReader().exhaust('claude-work', exhaustedWindow());
    const after = createBroker({
      config: testConfig(),
      usage: usageAfter,
      assignments: createAssignmentStore(file),
      clock: new FixedClock('2026-11-02T12:00:00.000Z'),
      ids: new SequenceIds('b-'),
    });
    const replayed = await after.requestRunner(request);

    assert.deepEqual(replayed, first);
    assert.equal(replayed.kind === 'runner' && replayed.runner.assignmentId, 'a-1');
    assert.equal(usageAfter.reads, 0);
    assert.deepEqual(await after.runner('a-1'), first.kind === 'runner' ? first.runner : undefined);
    assert.equal((await after.assignments(50)).length, 1);
  });

  test('a timed refusal and the blocked accounts it was asked with survive a restart, and the key replays it after the opening', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rails-broker-refusal-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'broker.sqlite');
    const request = {
      key: 'run-1/0',
      model: 'opus',
      personal: true,
      blocked: [{ account: 'claude-personal', until: '2026-11-02T13:30:00+01:00' }],
    };

    const before = createBroker({
      config: fallbackConfig(),
      usage: new FakeUsageReader().exhaust('chatgpt', exhaustedWindow({ resetsAt: '2026-11-02T15:00:00.000Z' })),
      assignments: createAssignmentStore(file),
      clock: new FixedClock(),
      ids: new SequenceIds('a-'),
    });
    const refused = await before.requestRunner(request);
    assert.equal(refused.kind === 'none' && refused.retryAt, '2026-11-02T12:30:00.000Z');

    const usageAfter = new FakeUsageReader();
    const after = createBroker({
      config: fallbackConfig(),
      usage: usageAfter,
      assignments: createAssignmentStore(file),
      clock: new FixedClock('2026-11-02T16:00:00.000Z'),
      ids: new SequenceIds('b-'),
    });
    assert.deepEqual(await after.requestRunner(request), refused);
    assert.equal(usageAfter.reads, 0);
    const [record] = await after.assignments(50);
    assert.deepEqual(record.request.blocked, [{ account: 'claude-personal', until: '2026-11-02T12:30:00.000Z' }]);
    assert.match(refused.kind === 'none' ? refused.reason : '', /fallback to gpt-6-astra/);
  });
});

const STORES: [string, () => AssignmentStore][] = [['memory', () => new MemoryAssignmentStore()], ['sqlite', () => createAssignmentStore(':memory:')]];
for (const [name, open] of STORES) {
  test(`R25-F6, ${name} store: a refusal stored with the provider's spelling of its reset time is replayed in UTC, and the server accepts it`, async () => {
    const reason = 'no account can run opus on pinned account claude-work now';
    const request = { key: 'run-1/3', model: 'opus', pin: { harness: 'claude', account: 'claude-work' } };
    const store = open();
    await store.add({ key: request.key, request, requestedAt: TEST_NOW, assignment: { kind: 'none', reason, retryAt: '2026-11-02T10:10:00.246246+00:00' } });
    const broker = createBroker({ config: testConfig(), usage: new FakeUsageReader(), assignments: store, clock: new FixedClock(), ids: new SequenceIds() });
    const client = createBrokerClient('http://broker.test', { fetch: (async () => Response.json(await broker.requestRunner(request))) as typeof fetch });

    assert.deepEqual(await client.requestRunner(request), { kind: 'none', reason, retryAt: '2026-11-02T10:10:00.246Z' });
  });
}
