import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getRailsList } from '../src/server/rails';
import { aborted, failure } from './expect';
import { closedPort, railsPeer } from './railsPeer';

test('U01.2 both lists come back as arrays over GET only', async (t) => {
  const peer = await railsPeer(t, { contexts: [{ id: 'c1' }], workflows: [{ id: 'w1' }, { id: 'w2' }] });
  const api = `${peer.url}/api`;
  assert.deepEqual(await getRailsList(api, 'contexts'), [{ id: 'c1' }]);
  assert.deepEqual(await getRailsList(api, 'workflows'), [{ id: 'w1' }, { id: 'w2' }]);
  assert.deepEqual(peer.requests, [
    { method: 'GET', url: '/api/contexts' },
    { method: 'GET', url: '/api/workflows' },
  ]);
});

test('U01.2 a failing contexts list names contexts and leaves workflows readable', async (t) => {
  const peer = await railsPeer(t, {
    contexts: (res) => res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"boom"}'),
    workflows: [],
  });
  await assert.rejects(getRailsList(`${peer.url}/api`, 'contexts'), failure('contexts', 'failed'));
  assert.deepEqual(await getRailsList(`${peer.url}/api`, 'workflows'), []);
});

test('U01.2 a workflows list that is not an array names workflows as malformed', async (t) => {
  const peer = await railsPeer(t, { contexts: [], workflows: { workflows: [] } });
  assert.deepEqual(await getRailsList(`${peer.url}/api`, 'contexts'), []);
  await assert.rejects(getRailsList(`${peer.url}/api`, 'workflows'), failure('workflows', 'malformed'));
});

test('U01.2 a body that is not JSON is malformed', async (t) => {
  const peer = await railsPeer(t, { contexts: (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>') });
  await assert.rejects(getRailsList(`${peer.url}/api`, 'contexts'), failure('contexts', 'malformed'));
});

test('U01.2 Rails offline reads as offline for the list asked', async () => {
  const api = `${await closedPort()}/api`;
  await assert.rejects(getRailsList(api, 'contexts'), failure('contexts', 'offline'));
  await assert.rejects(getRailsList(api, 'workflows'), failure('workflows', 'offline'));
});

test('U01.2 a redirect is refused, not followed', async (t) => {
  const target = await railsPeer(t, { contexts: [{ id: 'elsewhere' }] });
  const peer = await railsPeer(t, {
    contexts: (res) => res.writeHead(302, { location: `${target.url}/api/contexts` }).end(),
  });
  await assert.rejects(getRailsList(`${peer.url}/api`, 'contexts'), failure('contexts', 'failed'));
  assert.equal(target.requests.length, 0);
});

test('U01.2 a list that never answers times out', async (t) => {
  const peer = await railsPeer(t, { workflows: () => {} });
  await assert.rejects(getRailsList(`${peer.url}/api`, 'workflows', { timeoutMs: 200 }), failure('workflows', 'timeout'));
});

test('U01.2 a list larger than the bound is refused', async (t) => {
  const peer = await railsPeer(t, { contexts: Array.from({ length: 2000 }, (_, i) => ({ id: `c${i}`, text: 'x'.repeat(100) })) });
  await assert.rejects(getRailsList(`${peer.url}/api`, 'contexts', { maxBytes: 10_000 }), failure('contexts', 'malformed'));
});

test('U01.2 a caller abort stops the read without a Failure', async (t) => {
  const peer = await railsPeer(t, { contexts: () => {} });
  const controller = new AbortController();
  const read = getRailsList(`${peer.url}/api`, 'contexts', { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(read, aborted);
});
