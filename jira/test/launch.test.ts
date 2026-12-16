// POST /jira/api/launches through the real app, the real start call and a synthetic Rails peer
// (unit 4, acceptance 6 to 9). The peer counts what it was sent.

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startApp, type Harness } from './appHarness';

const body = (over: Record<string, unknown> = {}) => ({ launchId: 'launch-0001', issueKey: 'UMP-123', contextId: 'c1', workflowId: 'w1', note: '', ...over });
const URL = 'https://ajdigital.atlassian.net/browse/UMP-123';

/** Wait until `check` holds, so a test does not depend on how fast a socket is read. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`did not happen: ${what}`);
}

const sent = (h: Harness) => h.peer!.requests.filter((r) => r.method === 'POST');

test('U04.6 the canonical URL alone, or with the trimmed note, is what Rails is sent', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  const plain = await h.post('launches', body());
  assert.deepEqual([plain.status, plain.json], [200, { kind: 'started', runId: 'r1', runUrl: 'http://localhost:5173/runs/r1' }]);
  const noted = await h.post('launches', body({ launchId: 'launch-0002', note: '  Check it.\n' }));
  assert.equal(noted.json.kind, 'started');
  const blank = await h.post('launches', body({ launchId: 'launch-0003', note: ' \n ' }));
  assert.equal(blank.json.kind, 'started');
  assert.deepEqual(
    sent(h).map((r) => r.body),
    [
      JSON.stringify({ contextId: 'c1', workflowId: 'w1', request: URL }),
      JSON.stringify({ contextId: 'c1', workflowId: 'w1', request: `${URL}\n\nCheck it.` }),
      JSON.stringify({ contextId: 'c1', workflowId: 'w1', request: URL }),
    ],
  );
});

test('U04.6 two concurrent launches with one launchId give one outcome and one request; another launchId posts again', async (t) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = await startApp(t, {
    runs: async (res) => {
      await gate;
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"id":"r7"}');
    },
  });
  const a = h.post('launches', body());
  const b = h.post('launches', body());
  await until(() => sent(h).length >= 1, 'the first request reached the peer');
  await delay(100);
  assert.equal(sent(h).length, 1);
  release();
  const [x, y] = await Promise.all([a, b]);
  assert.deepEqual([x.status, y.status, x.json, y.json], [200, 200, y.json, x.json]);
  assert.equal(x.json.kind, 'started');
  assert.equal(sent(h).length, 1);

  const again = await h.post('launches', body());
  assert.deepEqual(again.json, x.json);
  assert.equal(sent(h).length, 1);

  const other = await h.post('launches', body({ launchId: 'launch-0002' }));
  assert.equal(other.json.kind, 'started');
  assert.equal(sent(h).length, 2);
});

test('U04.6 a launchId that is reused for another ticket or note is refused and sends nothing', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  assert.equal((await h.post('launches', body())).json.kind, 'started');
  for (const over of [{ issueKey: 'UMP-124' }, { note: 'other' }, { contextId: 'c2' }, { workflowId: 'w2' }]) {
    const answer = await h.post('launches', body(over));
    assert.deepEqual([answer.status, answer.json], [409, { error: 'launch_conflict' }], JSON.stringify(over));
  }
  assert.equal(sent(h).length, 1);
});

test('U04.6 an uncertain outcome is kept for its launchId and is never sent again', async (t) => {
  const h = await startApp(t, { runs: (res) => void res.writeHead(500).end('{"error":"x"}') });
  const first = await h.post('launches', body());
  assert.equal(first.json.kind, 'unconfirmed');
  const second = await h.post('launches', body());
  assert.deepEqual(second.json, first.json);
  assert.equal(sent(h).length, 1);
});

test('U04.6 the table keeps the newest 100 launches and drops the oldest settled one', async (t) => {
  let n = 0;
  const h = await startApp(t, { runs: (res) => void res.writeHead(201).end(JSON.stringify({ id: `run${++n}` })) });
  const idOf = (i: number) => `launch-${String(i).padStart(4, '0')}`;
  for (let i = 0; i < 101; i++) assert.equal((await h.post('launches', body({ launchId: idOf(i) }))).json.kind, 'started');
  assert.equal(sent(h).length, 101);
  // The newest is still remembered; the oldest was dropped, so it posts again.
  assert.equal((await h.post('launches', body({ launchId: idOf(100) }))).json.runId, 'run101');
  assert.equal(sent(h).length, 101);
  await h.post('launches', body({ launchId: idOf(0) }));
  assert.equal(sent(h).length, 102);
});

test('U04.7 a bad body is a 400 and nothing is sent', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  const bad: [string, unknown][] = [
    ['a lowercase key', body({ issueKey: 'ump-123' })],
    ['a key with a URL', body({ issueKey: 'UMP-123 https://evil.example/x' })],
    ['a URL as key', body({ issueKey: 'https://example.atlassian.net/browse/UMP-123' })],
    ['a missing field', { launchId: 'launch-0001', issueKey: 'UMP-123', contextId: 'c1', note: '' }],
    ['an extra field', { ...body(), request: 'free text' }],
    ['a note that is not text', body({ note: 5 })],
    ['a note of 20 001 characters', body({ note: 'x'.repeat(20_001) })],
    ['a short launchId', body({ launchId: 'short' })],
    ['a launchId with a space', body({ launchId: 'launch 00001' })],
    ['an empty contextId', body({ contextId: '' })],
    ['a contextId with a slash', body({ contextId: 'a/b' })],
    ['a workflowId that is a number', body({ workflowId: 1 })],
    ['an array', [body()]],
    ['text', '"x"'],
    ['not JSON', '{'],
  ];
  for (const [name, payload] of bad) {
    const answer = await h.post('launches', payload);
    assert.deepEqual([answer.status, answer.json], [400, { error: 'invalid' }], name);
  }
  assert.equal(sent(h).length, 0);
  // A note of exactly 20 000 characters is fine.
  assert.equal((await h.post('launches', body({ note: 'x'.repeat(20_000) }))).json.kind, 'started');
});

test('U04.7 the route needs POST, a JSON content type and an allowed Host', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  assert.equal((await h.get('launches')).status, 405);
  assert.equal((await h.post('launches', body(), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await h.post('launches', body(), { host: 'evil.example' })).status, 403);
  assert.equal((await h.post('launches', body(), { origin: 'http://evil.example' })).status, 403);
  assert.equal(sent(h).length, 0);
});

test('U04.1 outcomes other than started come back as 200 with the outcome', async (t) => {
  const rejected = await startApp(t, { runs: (res) => void res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"Workflow is invalid","problems":["a","b"]}') });
  assert.deepEqual((await rejected.post('launches', body())).json, { kind: 'rejected', status: 409, message: 'Workflow is invalid', problems: ['a', 'b'] });

  const offline = await startApp(t, { rails: { list: async () => [], start: async () => ({ kind: 'offline' }) } });
  assert.deepEqual([(await offline.post('launches', body())).status, (await offline.post('launches', body({ launchId: 'launch-0002' }))).json], [200, { kind: 'offline' }]);
});

test('U04.8 neither the note nor the request text reaches the log or the answer of a refusal', async (t) => {
  const h = await startApp(t, { runs: (res) => void res.writeHead(500).end('{"error":"echo NOTE-SENTINEL"}') });
  const note = 'NOTE-SENTINEL private words';
  for (const payload of [body({ note }), body({ launchId: 'launch-0002', note: note + 'x'.repeat(20_000) }), body({ launchId: 'launch-0003', issueKey: 'bad', note })]) await h.post('launches', payload);
  const everything = JSON.stringify(h.logs) + h.answers.map((a) => a.text).join('\n');
  assert.ok(!everything.includes('NOTE-SENTINEL'), 'the note leaked');
  assert.ok(!everything.includes('UMP-123'), 'the key leaked');
  assert.ok(!everything.includes(URL), 'the request leaked');
  assert.deepEqual(
    h.logs.map((l) => [l.method, l.route, l.status]),
    [['POST', 'POST launches', 200], ['POST', 'POST launches', 400], ['POST', 'POST launches', 400]],
  );
});

test('U04.9 a client that closes the request after Rails read it does not stop the start; the same launchId answers started', async (t) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = await startApp(t, {
    runs: async (res) => {
      await gate;
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"id":"r42"}');
    },
  });
  const text = JSON.stringify(body());
  const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/jira/api/launches', agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } });
  req.on('error', () => {});
  req.end(text);
  await until(() => sent(h).length === 1, 'the peer read the request');
  req.destroy();
  await until(() => h.logs.some((l) => l.status === 499), 'the dashboard noticed the closed request');
  release();
  await delay(100);
  assert.equal(sent(h).length, 1);

  const again = await h.post('launches', body());
  assert.deepEqual([again.status, again.json], [200, { kind: 'started', runId: 'r42', runUrl: 'http://localhost:5173/runs/r42' }]);
  assert.equal(sent(h).length, 1);
});

test('U04.9 a client that closes before the whole body arrived sends nothing', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  const text = JSON.stringify(body());
  const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/jira/api/launches', agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } });
  req.on('error', () => {});
  req.write(text.slice(0, 10));
  await delay(50);
  req.destroy();
  await until(() => h.logs.some((l) => l.status === 499), 'the dashboard noticed the closed request');
  await delay(50);
  assert.equal(sent(h).length, 0);
  // The launchId is still unused: a complete request starts once.
  assert.equal((await h.post('launches', body())).json.kind, 'started');
  assert.equal(sent(h).length, 1);
});

test('U04.6 Rails stays untouched by reads: a lists-only session sends no POST', async (t) => {
  const h = await startApp(t, { runs: { id: 'r1' } });
  await h.get('contexts');
  await h.get('workflows');
  assert.equal(sent(h).length, 0);
});
