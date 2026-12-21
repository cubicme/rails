import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { BrokerService } from '../broker/application/ports';
import { createAssignmentStore } from '../broker/infra/assignments';
import { createBrokerRouter } from '../broker/infra/http';
import type { AttemptReport } from '../shared/broker';
import { createBrokerClient } from './brokerClient';
import { createReports } from './reports';
import { FakeBrokerClient } from './testing/fakes';

const report = (status: AttemptReport['status']): AttemptReport => ({ status, finishedAt: '2026-01-01T00:00:00.000Z' });

/** Rails's client against the broker's own routes and storage, with two runners assigned. */
async function realBroker(t: TestContext, options: { holdFirst: Promise<void>; timeoutMs?: number }) {
  const records = createAssignmentStore(':memory:');
  const answers = new FakeBrokerClient();
  const app = express();
  app.use(express.json());
  app.use('/broker', createBrokerRouter({
    catalog: () => answers.catalogValue,
    assignments: (limit) => records.list(limit),
    report: (id, given) => records.setReport(id, given),
  } satisfies Partial<BrokerService> as Partial<BrokerService> as BrokerService));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ids: string[] = [];
  for (const key of ['r/0', 'r/1']) {
    const request = { key, model: 'opus' };
    const assignment = await answers.requestRunner(request);
    assert.ok(assignment.kind === 'runner');
    ids.push(assignment.runner.assignmentId);
    await records.add({ key, request, assignment, requestedAt: '2026-01-01T00:00:00.000Z' });
  }
  let posts = 0;
  const logged: string[] = [];
  const client = createBrokerClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}/broker`, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    log: (line) => logged.push(line),
    fetch: async (url, init) => {
      if (posts++ === 0) await options.holdFirst;
      return fetch(url, init);
    },
  });
  const stored = async (id: string) => (await records.byId(id))?.report?.status;
  async function settles(id: string, status: AttemptReport['status']): Promise<void> {
    for (let i = 0; i < 400 && (await stored(id)) !== status; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await stored(id), status);
  }
  return { reports: createReports(client), ids, stored, settles, logged, posts: () => posts };
}

test('the broker ends up with the report that was decided last, however slow an earlier one was; another assignment does not wait', async (t) => {
  let deliver!: () => void;
  const h = await realBroker(t, { holdFirst: new Promise((resolve) => { deliver = resolve; }) });
  const [one, other] = h.ids;
  h.reports.send(one, report('cancelled'), 'report 1');
  h.reports.send(one, report('succeeded'), 'report 2');
  h.reports.send(other, report('failed'), 'report 3');
  await h.settles(other, 'failed');
  assert.equal(await h.stored(one), undefined, 'the later report waits for the earlier one');
  deliver();
  await h.settles(one, 'succeeded');
  assert.deepEqual([h.posts(), h.logged], [3, []]);
});

test('reports for one assignment stay in order when a third comes while the second is under way', async () => {
  const sent: string[] = [];
  const answers: (() => void)[] = [];
  const reports = createReports({ report: (_id, { status }) => { sent.push(status); return new Promise((resolve) => answers.push(resolve)); } });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  reports.send('a', report('cancelled'), 'report 1');
  reports.send('a', report('failed'), 'report 2');
  answers[0]();
  await turn();
  reports.send('a', report('succeeded'), 'report 3');
  await turn();
  assert.deepEqual(sent, ['cancelled', 'failed']);
  answers[1]();
  await turn();
  assert.deepEqual(sent, ['cancelled', 'failed', 'succeeded']);
});

test('a report takes its place among its assignment\'s when it is sent, and goes out in the same instant its departure lets it go', async () => {
  const sent: string[] = [];
  const answers: (() => void)[] = [];
  const reports = createReports({ report: (_id, { status }) => { sent.push(status); return new Promise((resolve) => answers.push(resolve)); } });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  let go!: () => void;
  reports.send('a', report('failed'), 'report 1', (let_go) => { go = let_go; });
  reports.send('a', report('cancelled'), 'report 2');
  reports.send('b', report('succeeded'), 'report 3');
  await turn();
  assert.deepEqual(sent, ['succeeded'], 'the second report of a waits behind the first; b does not');
  go();
  assert.deepEqual(sent, ['succeeded', 'failed'], 'called in go itself, before anything else can run');
  answers[1]();
  await turn();
  assert.deepEqual(sent, ['succeeded', 'failed', 'cancelled']);
});

test('a report that gets no answer is given up, and then the next one goes out', async (t) => {
  const h = await realBroker(t, { holdFirst: new Promise(() => {}), timeoutMs: 500 });
  const [one] = h.ids;
  h.reports.send(one, report('cancelled'), 'report 1');
  h.reports.send(one, report('succeeded'), 'report 2');
  await h.settles(one, 'succeeded');
  assert.deepEqual(h.logged, [`[broker] report for ${one} failed: no answer within 500 ms`]);
});

test('a client that throws is logged and holds up no later report; nothing stays behind; an unknown assignment is not reported', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const sent: string[] = [];
  const reports = createReports({ report: async (id, { status }) => { sent.push(`${id} ${status}`); if (status === 'cancelled') throw new Error('broken'); } });
  reports.send('legacy', report('failed'), 'old');
  reports.send('', report('failed'), 'old');
  reports.send('a', report('cancelled'), 'run r: report for step 2');
  reports.send('a', report('failed'), 'run r: report for step 2');
  assert.deepEqual(sent, ['a cancelled']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ['a cancelled', 'a failed']);
  assert.equal(errors.mock.calls[0].arguments[0], '[engine] run r: report for step 2 failed:');
  reports.send('a', report('succeeded'), 'run r: report for step 2');
  assert.equal(sent.at(-1), 'a succeeded', 'with none under way it goes out at once');
});
