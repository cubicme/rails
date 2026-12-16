import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { boardReason, ConfigError, parseConfig } from '../src/server/config';
import { getRailsList } from '../src/server/rails';
import { fakeTwg } from './fakeTwg';
import { railsPeer } from './railsPeer';

test('H01.L missing overrides use the documented defaults', async (t) => {
  const fake = await fakeTwg(t, `(args, h) => h.emit(h.me('a'))`);
  const config = parseConfig({ HOME: '/home/fictional', PATH: `/nowhere:${fake.dir}` });
  assert.equal(config.site, 'ajdigital.atlassian.net');
  assert.equal(config.port, 3101);
  assert.equal(config.railsApiUrl, 'http://127.0.0.1:3001/api');
  assert.equal(config.railsWebUrl, 'http://localhost:5173');
  assert.equal(config.twg.path, fake.path, 'twg is resolved from PATH to an absolute path');
  assert.deepEqual(config.twg.env, { HOME: '/home/fictional', PATH: '/usr/bin:/bin' });
});

test('H01.S each start parses the values it is given, with no value kept from an earlier parse', () => {
  const first = parseConfig({ JIRA_PORT: '3201', RAILS_API_URL: 'http://127.0.0.1:3291/api', TWG_PATH: '/opt/a/twg' });
  const second = parseConfig({ JIRA_PORT: '3202', RAILS_WEB_URL: 'http://127.0.0.1:5292/', TWG_PATH: '/opt/b/twg' });
  assert.deepEqual(
    [first.port, first.railsApiUrl, first.railsWebUrl, first.twg.path],
    [3201, 'http://127.0.0.1:3291/api', 'http://localhost:5173', '/opt/a/twg'],
  );
  assert.deepEqual(
    [second.port, second.railsApiUrl, second.railsWebUrl, second.twg.path],
    [3202, 'http://127.0.0.1:3001/api', 'http://127.0.0.1:5292', '/opt/b/twg'],
  );
});

test('H01.R a parsed config keeps its values when the environment changes afterwards', () => {
  const env: Record<string, string> = { JIRA_PORT: '3301', RAILS_API_URL: 'http://localhost:3391/api/', TWG_PATH: '/opt/twg' };
  const config = parseConfig(env);
  env.JIRA_PORT = '3302';
  env.RAILS_API_URL = 'http://localhost:3392/api';
  assert.equal(config.port, 3301);
  assert.equal(config.railsApiUrl, 'http://localhost:3391/api');
  assert.throws(() => {
    (config as { port: number }).port = 1;
  }, TypeError);
});

test('H01.W two configs reach their own Rails peers', async (t) => {
  const a = await railsPeer(t, { contexts: [{ id: 'ctx-a' }] });
  const b = await railsPeer(t, { contexts: [{ id: 'ctx-b' }, { id: 'ctx-b2' }] });
  const configA = parseConfig({ JIRA_PORT: '3401', RAILS_API_URL: `${a.url}/api`, TWG_PATH: '/opt/twg' });
  const configB = parseConfig({ JIRA_PORT: '3402', RAILS_API_URL: `${b.url}/api`, TWG_PATH: '/opt/twg' });
  assert.notEqual(configA.port, configB.port);
  assert.deepEqual(await getRailsList(configA.railsApiUrl, 'contexts'), [{ id: 'ctx-a' }]);
  assert.deepEqual(await getRailsList(configB.railsApiUrl, 'contexts'), [{ id: 'ctx-b' }, { id: 'ctx-b2' }]);
  assert.equal(a.requests.length, 1);
  assert.equal(b.requests.length, 1);
});

test('H01.F invalid settings fail with the variable name and never the value', () => {
  const secret = 'SENTINEL-CONFIG-SECRET';
  const cases: [string, Record<string, string>][] = [
    ['JIRA_PORT', { JIRA_PORT: `80${secret}` }],
    ['JIRA_PORT', { JIRA_PORT: '70000' }],
    ['JIRA_PORT', { JIRA_PORT: '0' }],
    ['RAILS_API_URL', { RAILS_API_URL: `http://user:${secret}@127.0.0.1:3001/api` }],
    ['RAILS_API_URL', { RAILS_API_URL: `http://${secret}.example.test/api` }],
    ['RAILS_API_URL', { RAILS_API_URL: `http://127.0.0.1:3001/api?token=${secret}` }],
    ['RAILS_API_URL', { RAILS_API_URL: `ftp://127.0.0.1/${secret}` }],
    ['RAILS_API_URL', { RAILS_API_URL: secret }],
    ['RAILS_WEB_URL', { RAILS_WEB_URL: `http://${secret}.example.test` }],
    ['RAILS_WEB_URL', { RAILS_WEB_URL: `http://localhost:5173/#${secret}` }],
    ['TWG_PATH', { TWG_PATH: `bin/${secret}` }],
    ['JIRA_PAGE_SIZE', { JIRA_PAGE_SIZE: '0' }],
    ['JIRA_PAGE_SIZE', { JIRA_PAGE_SIZE: '101' }],
    ['JIRA_PAGE_SIZE', { JIRA_PAGE_SIZE: `5${secret}` }],
    ['JIRA_PAGE_SIZE', { JIRA_PAGE_SIZE: '' }],
    ['JIRA_DATA_DIR', { JIRA_DATA_DIR: `relative/${secret}` }],
    ['JIRA_API_TOKEN', { JIRA_EMAIL: 'owner@example.test' }],
    ['JIRA_EMAIL', { JIRA_API_TOKEN: secret }],
    ['JIRA_EMAIL', { JIRA_EMAIL: `bad ${secret}`, JIRA_API_TOKEN: 'token-1' }],
    ['JIRA_EMAIL', { JIRA_EMAIL: secret, JIRA_API_TOKEN: 'token-1' }],
    ['JIRA_API_TOKEN', { JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: `to ken${secret}` }],
    ['JIRA_API_TOKEN', { JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: `tök${secret}` }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: `186,x${secret}` }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: '0' }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: '186,,268' }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: '-1' }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: '1.5' }],
    ['JIRA_VERIFIED_BOARDS', { JIRA_VERIFIED_BOARDS: '12345678901' }],
  ];
  for (const [variable, env] of cases) {
    assert.throws(
      () => parseConfig({ TWG_PATH: '/opt/twg', ...env }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError, `${variable} gives a ConfigError`);
        assert.equal(err.variable, variable);
        assert.ok(!String(err.stack).includes(secret) && !JSON.stringify(err).includes(secret), 'no value in the error');
        return true;
      },
    );
  }
});

test('the child environment carries only what the login needs', () => {
  const config = parseConfig({
    HOME: '/home/fictional',
    TWG_PATH: '/opt/twg',
    TWG_CONFIG_DIR: '/home/fictional/.twg',
    TWG_TOKEN: 'SENTINEL-TOKEN',
    JIRA_EMAIL: 'owner@example.test',
    JIRA_API_TOKEN: 'SENTINEL-REST',
    PATH: '/custom/bin',
  });
  assert.deepEqual(config.twg.env, { HOME: '/home/fictional', PATH: '/usr/bin:/bin', TWG_CONFIG_DIR: '/home/fictional/.twg' });
});

test('missing twg on PATH, or no PATH at all, leaves the executable unresolved', () => {
  assert.equal(parseConfig({ HOME: '/h' }).twg.path, null);
  assert.equal(parseConfig({ HOME: '/h', PATH: '/nowhere-a:/nowhere-b' }).twg.path, null);
});

test('U01.3 page size and data directory: defaults, bounds and absolute paths', () => {
  const base = { TWG_PATH: '/opt/twg' };
  const defaults = parseConfig(base);
  assert.equal(defaults.pageSize, 50);
  assert.ok(path.isAbsolute(defaults.dataDir) && defaults.dataDir.endsWith(`${path.sep}jira${path.sep}data`), 'beside the package, never in Rails\' data');
  assert.equal(parseConfig({ ...base, JIRA_PAGE_SIZE: '1' }).pageSize, 1);
  assert.equal(parseConfig({ ...base, JIRA_PAGE_SIZE: '100' }).pageSize, 100);
  assert.equal(parseConfig({ ...base, JIRA_PAGE_SIZE: '2' }).pageSize, 2);
  assert.equal(parseConfig({ ...base, JIRA_DATA_DIR: '/tmp/jira-views/../jira-views2/' }).dataDir, '/tmp/jira-views2/');
});

test('U09.3 the REST login and the verified boards: both or neither, empty counts as unset, and the default enables nothing', () => {
  const none = parseConfig({ TWG_PATH: '/opt/twg' });
  assert.equal(none.credentials, null);
  assert.deepEqual([...none.verifiedBoards], []);
  const empty = parseConfig({ TWG_PATH: '/opt/twg', JIRA_EMAIL: '', JIRA_API_TOKEN: '', JIRA_VERIFIED_BOARDS: '  ' });
  assert.equal(empty.credentials, null);
  assert.deepEqual([...empty.verifiedBoards], []);
  const both = parseConfig({ TWG_PATH: '/opt/twg', JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'tok-123', JIRA_VERIFIED_BOARDS: '186, 268,186' });
  assert.equal(both.credentials?.authorization(), `Basic ${Buffer.from('owner@example.test:tok-123').toString('base64')}`);
  assert.deepEqual([...both.verifiedBoards].sort((a, b) => a - b), [186, 268]);
  assert.equal(Object.isFrozen(both), true);
});

test('U09.3 a board is readable only with the login and a listed ID, and a missing login is named before a missing listing', () => {
  const login = { JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'tok-123' };
  const reason = (env: Record<string, string>, id: number) => boardReason(parseConfig({ TWG_PATH: '/opt/twg', ...env }), id);
  assert.equal(reason({ ...login, JIRA_VERIFIED_BOARDS: '186' }, 186), undefined);
  assert.equal(reason({ ...login, JIRA_VERIFIED_BOARDS: '186' }, 268), 'not_verified');
  assert.equal(reason(login, 186), 'not_verified');
  assert.equal(reason({ JIRA_VERIFIED_BOARDS: '186' }, 186), 'no_credentials');
  assert.equal(reason({}, 186), 'no_credentials');
});
