// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/adapters/brokerHttp.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../api';
import { serveFakeApi } from '../testing/fakeApi';
import { CATALOG } from '../testing/fakeBroker';
import { createBrokerHttp } from './brokerHttp';

test('the broker is read under /broker: the catalog, the availability (fresh on request) and the assignments', async () => {
  const api = serveFakeApi({
    'GET /broker/catalog': () => CATALOG,
    'GET /broker/availability': (_body, url) => [{ accountId: 'chatgpt', fetchedAt: url.search, windows: [], unavailableModels: [] }],
    'GET /broker/assignments': (_body, url) => [{ key: url.searchParams.get('limit') }],
  });
  const broker = createBrokerHttp();
  assert.deepEqual(await broker.catalog(), CATALOG);
  assert.equal((await broker.availability())[0].fetchedAt, '');
  assert.equal((await broker.availability(true))[0].fetchedAt, '?refresh=1');
  assert.equal((await broker.assignments(5))[0].key, '5');
  assert.deepEqual(api.sent.map((r) => r.route), [
    'GET /broker/catalog',
    'GET /broker/availability',
    'GET /broker/availability',
    'GET /broker/assignments',
  ]);
});

test("a broker error is an ApiError with the broker's text and problems", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: 'Invalid request.', problems: ['Unknown model "gpt-5.5".'] }), { status: 400 });
  const failure = await createBrokerHttp('/elsewhere').catalog().catch((err: unknown) => err);
  assert.ok(failure instanceof ApiError);
  assert.equal(failure.status, 400);
  assert.equal(failure.message, 'Invalid request.\n- Unknown model "gpt-5.5".');
  assert.deepEqual(failure.problems, ['Unknown model "gpt-5.5".']);

  globalThis.fetch = async () => new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' });
  const down = await createBrokerHttp().availability().catch((err: unknown) => err);
  assert.ok(down instanceof ApiError);
  assert.equal(down.message, 'GET /broker/availability failed: 502 Bad Gateway (Bad Gateway)');
});
