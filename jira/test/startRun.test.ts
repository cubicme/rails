// The start boundary over real sockets (unit 4, acceptance 1 to 5). Each peer counts the requests it was
// sent, so "exactly one" and "none" are checked, not assumed.

import assert from 'node:assert/strict';
import type http from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { composeRequest, type IssueKey, type Outcome, type Site } from '../src/domain';
import { parseConfig } from '../src/server/config';
import { startRun } from '../src/server/rails';
import { closedPort, railsPeer } from './railsPeer';

const SITE = 'example.atlassian.net' as Site;
const KEY = 'UMP-123' as IssueKey;
const URL = 'https://example.atlassian.net/browse/UMP-123';

const configFor = (api: string) => parseConfig({ HOME: '/home/fictional', RAILS_API_URL: `${api}/api`, RAILS_WEB_URL: 'http://localhost:5173' });
const input = (request = URL) => ({ contextId: 'c1', workflowId: 'w1', request });

const json = (status: number, body: string) => (res: http.ServerResponse) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);

test('U04.1 composeRequest: the URL alone, or the URL, a blank line and the trimmed note', () => {
  assert.equal(composeRequest(SITE, KEY, ''), URL);
  assert.equal(composeRequest(SITE, KEY, ' \n\t '), URL);
  assert.equal(composeRequest(SITE, KEY, '  Check it.\n'), `${URL}\n\nCheck it.`);
  assert.equal(composeRequest(SITE, KEY, 'a\n\nb'), `${URL}\n\na\n\nb`);
});

test('U04.1 the peer receives exactly the three fields, with and without a note', async (t) => {
  const peer = await railsPeer(t, { runs: { id: 'r9' } });
  const config = configFor(peer.url);
  assert.equal((await startRun(config, input(composeRequest(SITE, KEY, '')))).kind, 'started');
  assert.equal((await startRun(config, input(composeRequest(SITE, KEY, '  Check it.\n')))).kind, 'started');
  assert.equal((await startRun(config, input(composeRequest(SITE, KEY, '   ')))).kind, 'started');
  assert.deepEqual(
    peer.requests.map((r) => [r.method, r.url, r.body]),
    [
      ['POST', '/api/runs', '{"contextId":"c1","workflowId":"w1","request":"https://example.atlassian.net/browse/UMP-123"}'],
      ['POST', '/api/runs', '{"contextId":"c1","workflowId":"w1","request":"https://example.atlassian.net/browse/UMP-123\\n\\nCheck it."}'],
      ['POST', '/api/runs', '{"contextId":"c1","workflowId":"w1","request":"https://example.atlassian.net/browse/UMP-123"}'],
    ],
  );
});

test('U04.2 a 201 with an ID gives started and a link to the run page', async (t) => {
  const peer = await railsPeer(t, { runs: { id: 'r9' } });
  assert.deepEqual(await startRun(configFor(peer.url), input()), { kind: 'started', runId: 'r9', runUrl: 'http://localhost:5173/runs/r9' });
});

test('U04.2 a full run of more than 64 KiB sent in chunks is still started, and only the ID and link leave', async (t) => {
  const run = { id: 'run_big-1', context: { id: 'c1', text: 'SECRET-CONTEXT-TEXT'.padEnd(65_536, 'x') }, steps: [], variables: {} };
  const text = JSON.stringify(run);
  assert.ok(text.length > 65_536);
  const peer = await railsPeer(t, {
    runs: async (res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      for (let i = 0; i < text.length; i += 4096) {
        res.write(text.slice(i, i + 4096));
        await delay(1);
      }
      res.end();
    },
  });
  const config = configFor(peer.url);
  for (const note of ['', 'A note.']) {
    const outcome = await startRun(config, input(composeRequest(SITE, KEY, note)));
    assert.deepEqual(outcome, { kind: 'started', runId: 'run_big-1', runUrl: 'http://localhost:5173/runs/run_big-1' });
    assert.ok(!JSON.stringify(outcome).includes('SECRET'));
  }
  assert.equal(peer.requests.length, 2);
});

test('U04.3 a closed port is offline and nothing was sent', async (t) => {
  const peer = await railsPeer(t, { runs: { id: 'r1' } });
  const outcome = await startRun(configFor(await closedPort()), input());
  assert.deepEqual(outcome, { kind: 'offline' });
  assert.equal(peer.requests.length, 0);
});

test('U04.4 400, 404 and 409 are rejected with the error and the problems Rails gave', async (t) => {
  for (const status of [400, 404, 409]) {
    const peer = await railsPeer(t, { runs: json(status, JSON.stringify({ error: `error ${status}`, problems: [`p${status}a`, `p${status}b`] })) });
    assert.deepEqual(await startRun(configFor(peer.url), input()), { kind: 'rejected', status, message: `error ${status}`, problems: [`p${status}a`, `p${status}b`] });
    assert.equal(peer.requests.length, 1);
  }
});

test('U04.4 a rejection without a readable body is still rejected, with a fixed message', async (t) => {
  for (const body of ['', '<html>', '{"error":5,"problems":"x"}', '[]']) {
    const peer = await railsPeer(t, { runs: json(404, body) });
    const outcome = await startRun(configFor(peer.url), input());
    assert.equal(outcome.kind, 'rejected', body);
    assert.deepEqual(outcome.kind === 'rejected' && [outcome.status, outcome.problems], [404, []], body);
    assert.equal(typeof (outcome as { message: unknown }).message, 'string');
  }
});

test('U04.4 a 4xx whose body is far larger than a rejection can hold is still rejected, with the fixed message', async (t) => {
  const peer = await railsPeer(t, { runs: json(400, JSON.stringify({ error: 'x'.repeat(200_000), problems: ['y'] })) });
  assert.deepEqual(await startRun(configFor(peer.url), input()), { kind: 'rejected', status: 400, message: 'Rails refused the request', problems: [] });
  assert.equal(peer.requests.length, 1);
});

/** Resolves when the response can take more data, or is closed. Its listeners remove themselves. */
const drained = (res: http.ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });

/** Each way an answer can be unusable after the request reached the peer. */
const UNCONFIRMED: [string, (res: http.ServerResponse, req: http.IncomingMessage) => void | Promise<void>, number?][] = [
  ['the socket is destroyed after the request was read', (_res, req) => void req.socket.destroy()],
  ['no answer before the deadline', () => {}],
  ['500', json(500, '{"error":"boom"}')],
  ['307', (res) => void res.writeHead(307, { location: 'http://127.0.0.1:1/api/runs' }).end()],
  ['200', json(200, '{"id":"r1"}')],
  ['201 with an empty object', json(201, '{}')],
  ['201 with an ID that is not a string', json(201, '{"id":7}')],
  ['201 with an ID that cannot be a link', json(201, '{"id":"a/b"}')],
  ['201 with an ID that is too long', json(201, `{"id":"${'a'.repeat(65)}"}`)],
  ['201 with invalid JSON', json(201, '{"id":')],
  ['201 with an array', json(201, '[{"id":"r1"}]')],
  [
    'a 201 whose connection closes before its declared length',
    (res) => {
      res.writeHead(201, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"id":"r1"');
      setTimeout(() => res.socket?.destroy(), 20);
    },
  ],
  [
    'a 201 larger than 16 MiB',
    async (res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.write('{"id":"r1","pad":"');
      const chunk = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 17 && !res.destroyed; i++) {
        if (!res.write(chunk)) await drained(res);
      }
      res.end('"}');
    },
  ],
  [
    'a 201 sent after the deadline',
    (res) => {
      setTimeout(() => {
        if (!res.destroyed) json(201, '{"id":"late"}')(res);
      }, 400);
    },
  ],
];

for (const [name, answer] of UNCONFIRMED) {
  test(`U04.5 ${name}: unconfirmed, with exactly one request at the peer`, async (t) => {
    const peer = await railsPeer(t, { runs: answer });
    const outcome: Outcome = await startRun(configFor(peer.url), input(), { deadlineMs: 150 });
    assert.equal(outcome.kind, 'unconfirmed', JSON.stringify(outcome));
    await delay(500); // a late answer or a resend would show up now
    assert.equal(peer.requests.length, 1);
  });
}

test('U04.5 a 4xx whose body stalls is rejected only if the status arrived, and never twice', async (t) => {
  // The status line is a 4xx: Rails raised it before storing the run, so it is a rejection even without a body.
  const peer = await railsPeer(t, { runs: (res) => void res.writeHead(409, { 'content-length': '100' }).write('{"err') });
  const outcome = await startRun(configFor(peer.url), input(), { deadlineMs: 150 });
  assert.equal(outcome.kind, 'rejected');
  assert.equal(peer.requests.length, 1);
});

test('U04.5 the outcome never carries the request text or the answer body', async (t) => {
  const peer = await railsPeer(t, { runs: json(500, '{"error":"SECRET-ANSWER https://example.atlassian.net/browse/UMP-123 NOTE-TEXT"}') });
  const outcome = await startRun(configFor(peer.url), input(`${URL}\n\nNOTE-TEXT`));
  const text = JSON.stringify(outcome);
  assert.equal(outcome.kind, 'unconfirmed');
  assert.ok(!text.includes('NOTE-TEXT') && !text.includes('SECRET-ANSWER') && !text.includes('UMP-123'), text);
});

test('U04.5 a 201 whose body never finishes ends at the deadline as unconfirmed, not offline', async (t) => {
  const peer = await railsPeer(t, { runs: (res) => void res.writeHead(201, { 'content-length': '50' }).flushHeaders() });
  const outcome = await startRun(configFor(peer.url), input(), { deadlineMs: 300 });
  assert.equal(outcome.kind, 'unconfirmed');
  assert.equal(peer.requests.length, 1);
});

test('U04.5 every start opens its own connection, so no layer can reuse one and resend', async (t) => {
  const peer = await railsPeer(t, { runs: { id: 'r1' } });
  const config = configFor(peer.url);
  for (let i = 0; i < 3; i++) assert.equal((await startRun(config, input())).kind, 'started');
  const ports = peer.requests.map((r) => r.port);
  assert.equal(new Set(ports).size, 3, `remote ports ${ports.join(',')}`);
});
