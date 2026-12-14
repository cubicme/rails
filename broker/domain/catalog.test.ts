import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testConfig } from '../testing/fakes';
import { buildCatalog, harnessesFor } from './catalog';

test('the catalog never contains command templates, env values, emails or tokens', () => {
  const config = testConfig();
  // Values a careless loader might let through: they must still never reach a client.
  config.accounts[1].env.SOME_TOKEN = 'sk-ant-oat01-secret';
  Object.assign(config.accounts[0], { email: 'me@example.com', token: 'sk-ant-oat01-other' });
  Object.assign(config.harnesses.codex, { apiKey: 'sk-proj-secret' });

  const text = JSON.stringify(buildCatalog(config));

  const templates = Object.values(config.harnesses).flatMap((h) =>
    Object.values(h.drivers).flatMap((d) => [d.command, ...(d.resume ? [d.resume] : [])]),
  );
  const envValues = config.accounts.flatMap((a) => Object.values(a.env));
  for (const secret of [...templates, ...envValues]) assert.ok(!text.includes(secret), `catalog leaks ${secret}`);
  for (const word of ['CLAUDE_CONFIG_DIR', 'SOME_TOKEN', '@', 'sk-', '/Users/test', 'auth.json', '"env":', '"usage":', '"command":', '"resume":']) {
    assert.ok(!text.includes(word), `catalog leaks ${word}`);
  }
});

test("a model's efforts are what its harnesses accept for it, together, from low to max", () => {
  const config = testConfig();
  config.harnesses.claude.models.opus.efforts = ['high', 'low'];
  config.harnesses.other = {
    ...structuredClone(config.harnesses.claude),
    label: 'Other',
    models: { opus: { id: 'opus', efforts: ['max', 'medium'] } },
  };

  const opus = buildCatalog(config).models.find((m) => m.id === 'opus');

  assert.deepEqual(opus?.efforts, ['low', 'medium', 'high', 'max']);
});

test('the catalog keeps the order of models, harnesses and accounts, which is the preference order', () => {
  const catalog = buildCatalog(testConfig());

  assert.deepEqual(catalog.models.map((m) => m.id), ['fable', 'opus', 'gpt-6-astra', 'gpt-6-luna']);
  assert.deepEqual(catalog.harnesses.map((h) => h.id), ['claude', 'codex']);
  assert.deepEqual(catalog.accounts.map((a) => a.id), ['claude-work', 'claude-personal', 'chatgpt']);
});

test('a harness in the catalog names its drivers, capabilities and models, and an account whom it serves', () => {
  const catalog = buildCatalog(testConfig());

  assert.deepEqual(catalog.harnesses[0], {
    id: 'claude',
    kind: 'claude',
    label: 'Claude Code',
    drivers: ['batch', 'interactive'],
    defaultDriver: 'batch',
    capabilities: ['interactive', 'resume'],
    models: {
      fable: { id: 'fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      opus: { id: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    },
  });
  assert.deepEqual(catalog.accounts[1], {
    id: 'claude-personal',
    label: 'Claude (personal)',
    provider: 'anthropic',
    serves: ['personal'],
    harnesses: ['claude'],
  });
  assert.deepEqual(catalog.models[0], {
    id: 'fable',
    provider: 'anthropic',
    label: 'Fable',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  });
});

test('a model priced in broker.json carries its price in the catalog; a model without one carries none', () => {
  const config = testConfig();
  config.models[1].price = { input: 4, cached: 0.2, cacheWrite: 8, output: 20 };
  // Only the four rates reach a client, whatever else the config object holds.
  Object.assign(config.models[1].price, { note: 'not a rate' });

  const catalog = buildCatalog(config);

  assert.deepEqual(catalog.models[1].price, { input: 4, cached: 0.2, cacheWrite: 8, output: 20 });
  assert.equal('price' in catalog.models[0], false);
});

test('a fallback in broker.json never reaches the catalog, and the catalog is the same with or without one', () => {
  const plain = buildCatalog(testConfig());
  const config = testConfig();
  config.models[0].fallback = 'gpt-6-astra';
  config.models[1].fallback = 'gpt-6-astra';
  config.models[2].fallback = 'opus';

  const catalog = buildCatalog(config);

  assert.ok(!JSON.stringify(catalog).includes('fallback'));
  assert.deepEqual(catalog, plain);
});

test('a harness fits a step when it runs the model, accepts the effort and has every need', () => {
  const catalog = buildCatalog(testConfig());

  const { fit, skipped } = harnessesFor(catalog, { model: 'opus', effort: 'max', needs: ['interactive', 'resume'] });

  assert.deepEqual(fit.map((h) => h.id), ['claude']);
  assert.deepEqual(skipped, ['codex: does not run opus']);
});

test('a step without an effort fits every harness that runs its model', () => {
  const catalog = buildCatalog(testConfig());

  assert.deepEqual(harnessesFor(catalog, { model: 'gpt-6-luna' }).fit.map((h) => h.id), ['codex']);
});

test('each harness that does not fit says why: the effort, a missing need, or the pin', () => {
  const catalog = buildCatalog(testConfig());

  assert.deepEqual(harnessesFor(catalog, { model: 'gpt-6-luna', effort: 'max', needs: ['interactive'] }).skipped, [
    'claude: does not run gpt-6-luna',
    'codex: does not accept effort max for gpt-6-luna and does not have interactive',
  ]);
  assert.deepEqual(harnessesFor(catalog, { model: 'opus', needs: ['skill:advanced-team-skills'] }), {
    fit: [],
    skipped: ['claude: does not have skill:advanced-team-skills', 'codex: does not run opus'],
  });
});

test('a pin narrows the harnesses to the pinned one', () => {
  const config = testConfig();
  config.harnesses.backup = { ...structuredClone(config.harnesses.claude), label: 'Backup' };
  const catalog = buildCatalog(config);

  const { fit, skipped } = harnessesFor(catalog, { model: 'opus', pin: { harness: 'backup', account: 'claude-work' } });

  assert.deepEqual(fit.map((h) => h.id), ['backup']);
  assert.deepEqual(skipped, ['claude: not the pinned harness backup', 'codex: not the pinned harness backup']);
});
