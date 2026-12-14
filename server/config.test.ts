import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'rails-config-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let files = 0;
function write(content: unknown): string {
  const file = path.join(tmp, `config-${files++}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function valid(): Record<string, unknown> {
  return { port: 3001, tickMs: 2000, maxStepsPerRun: 30, maxParallel: 4, broker: { url: 'http://127.0.0.1:3002/broker' } };
}

/** The problems loadConfig reports for `raw`; fails the test when it loads. */
function problems(raw: unknown): string {
  try {
    loadConfig(write(raw));
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail('expected loadConfig to throw');
}

describe('loadConfig', () => {
  it('loads the shipped config.json', () => {
    const config = loadConfig(fileURLToPath(new URL('../config.json', import.meta.url)));
    assert.deepEqual(config, { plannotatorInbox: true, port: 3001, tickMs: 2000, maxStepsPerRun: 200, maxParallel: 4, quotaAskAfterMs: 600000, broker: { url: 'http://127.0.0.1:3002/broker' } });
  });

  it('config.json with agents or fallback is refused with a pointer to broker.json', () => {
    const agents = { claude: { label: 'Claude Code', drivers: { batch: { command: 'claude -p' } }, weeklyQuota: 10 } };
    const both = problems({ ...valid(), agents, fallback: { claude: 'codex' } });
    assert.match(both, /agents moved to broker\.json/);
    assert.match(both, /fallback moved to broker\.json/);
    assert.match(problems({ ...valid(), agents: {} }), /agents moved to broker\.json: .*remove agents from config\.json/);
    assert.match(problems({ ...valid(), fallback: null }), /fallback moved to broker\.json: .*remove fallback from config\.json/);
    assert.doesNotMatch(problems({ ...valid(), agents }), /fallback/, 'only what is there is named');
  });

  it('the default broker is the local broker', () => {
    assert.deepEqual(loadConfig(write(valid())).broker, { url: 'http://127.0.0.1:3002/broker' });
  });

  it('a broker url on this machine is kept as the URL parser writes it', () => {
    const urls: Array<[string, string]> = [
      ['http://localhost:3002/broker', 'http://localhost:3002/broker'],
      ['https://127.1.2.3:8443/broker/', 'https://127.1.2.3:8443/broker/'],
      ['http://[::1]:3002/broker', 'http://[::1]:3002/broker'],
      ['http://127.1:3002/broker', 'http://127.0.0.1:3002/broker'],
      ['  http://LOCALHOST:3002/broker?  ', 'http://localhost:3002/broker'],
    ];
    for (const [url, kept] of urls) {
      assert.deepEqual(loadConfig(write({ ...valid(), broker: { url } })).broker, { url: kept }, url);
    }
  });

  it('a broker url off this machine is refused', () => {
    for (const url of [
      'http://10.0.0.5:3002/broker',
      'http://broker.example.com/broker',
      'http://127.0.0.1.example.com/broker',
      'http://0.0.0.0:3002/broker',
      'http://[::ffff:7f00:1]:3002/broker',
      'http://foo.localhost:3002/broker',
    ]) {
      const message = problems({ ...valid(), broker: { url } });
      assert.match(message, /broker\.url must point at this machine \(localhost, 127\.x\.x\.x or \[::1\]\)/, url);
      assert.ok(!message.includes(url), url);
    }
    assert.match(problems({ ...valid(), broker: { url: 'ftp://127.0.0.1/broker' } }), /broker\.url must use http or https/);
    assert.match(problems({ ...valid(), broker: { url: 'file:///tmp/broker' } }), /broker\.url must use http or https/);
    assert.match(problems({ ...valid(), broker: { url: 'not a url' } }), /broker\.url is not a valid URL/);
    assert.match(problems({ ...valid(), broker: { url: '' } }), /broker\.url must be a non-empty string/);
    assert.match(problems({ ...valid(), broker: { url: 3002 } }), /broker\.url must be a non-empty string/);
  });

  it('a broker url problem never repeats the url, so a password in it stays out of the error', () => {
    const cases: Array<[string, RegExp]> = [
      ['http://rails:hunter2@127.0.0.1:3002/broker', /broker\.url must not carry a user or password/],
      ['http://rails:hunter2@example.com/broker', /broker\.url must point at this machine/],
      ['http://rails:hunter2@127.0.0.1:99999/broker', /broker\.url is not a valid URL/],
      ['ftp://rails:hunter2@127.0.0.1/broker', /broker\.url must use http or https/],
      ['http://127.0.0.1:3002/broker?token=hunter2', /broker\.url must not have a query or a fragment/],
      ['http://127.0.0.1:3002/broker#hunter2', /broker\.url must not have a query or a fragment/],
    ];
    for (const [url, rule] of cases) {
      const message = problems({ ...valid(), broker: { url } });
      assert.match(message, rule, url);
      assert.ok(!message.includes('hunter2'), url);
    }
    assert.ok(!problems({ ...valid(), broker: 'http://rails:hunter2@127.0.0.1:3002/broker' }).includes('hunter2'));
  });

  it('an unknown key under broker is a problem', () => {
    const message = problems({ ...valid(), broker: { url: 'http://127.0.0.1:3002/broker', token: 'x', timeoutMs: 5 } });
    assert.match(message, /broker\.token is not a known setting \(expected: url\)/);
    assert.match(message, /broker\.timeoutMs is not a known setting \(expected: url\)/);
  });

  it('a broker that is not an object, or has no url, is a problem', () => {
    assert.match(problems({ ...valid(), broker: 'http://127.0.0.1:3002/broker' }), /broker must be an object with a url/);
    assert.match(problems({ ...valid(), broker: [] }), /broker must be an object with a url/);
    assert.match(problems({ ...valid(), broker: {} }), /broker\.url is missing \(expected an http or https URL on this machine/);
  });

  it('keeps a tmuxSocket name; without one the instance names its own server; anything but a plain name is refused', () => {
    assert.equal(loadConfig(write({ ...valid(), tmuxSocket: 'rails-main_2' })).tmuxSocket, 'rails-main_2');
    assert.ok(!('tmuxSocket' in loadConfig(write(valid()))));
    for (const bad of ['', 'a b', 'x; rm -rf ~', '../sock', 7]) {
      assert.match(problems({ ...valid(), tmuxSocket: bad }), /tmuxSocket must be a name of letters, digits, _ and - when given/);
    }
  });

  it('keeps an onRequest command and rejects a blank one', () => {
    assert.equal(loadConfig(write({ ...valid(), onRequest: 'terminal-notifier -message "$WF_REQUEST_TITLE"' })).onRequest, 'terminal-notifier -message "$WF_REQUEST_TITLE"');
    assert.match(problems({ ...valid(), onRequest: ' ' }), /onRequest must be a non-empty string when given \(got " "\)/);
    assert.match(problems({ ...valid(), onRequest: 3 }), /onRequest must be a non-empty string when given/);
  });

  it('defaults port, tickMs, maxStepsPerRun, maxParallel, quotaAskAfterMs and the broker', () => {
    const config = loadConfig(write({}));
    assert.deepEqual(config, { port: 3001, tickMs: 2000, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600000, broker: { url: 'http://127.0.0.1:3002/broker' } });
  });

  it('Q1.L, Q1.D: an omitted quotaAskAfterMs is ten minutes; an explicit value, zero included, is kept on every load', () => {
    assert.equal(loadConfig(write(valid())).quotaAskAfterMs, 600_000);
    const zero = write({ ...valid(), quotaAskAfterMs: 0 });
    assert.equal(loadConfig(zero).quotaAskAfterMs, 0);
    assert.equal(loadConfig(zero).quotaAskAfterMs, 0, 'a reload keeps zero, which always asks');
    assert.equal(loadConfig(write({ ...valid(), quotaAskAfterMs: 1 })).quotaAskAfterMs, 1);
  });

  it('Q1.C: an invalid quotaAskAfterMs stops startup with the rule it breaks', () => {
    for (const bad of [-1, 1.5, '600000', null, true]) {
      assert.match(problems({ ...valid(), quotaAskAfterMs: bad }), /quotaAskAfterMs must be an integer >= 0 \(got /, JSON.stringify(bad));
    }
  });

  it('rejects port, tickMs and maxStepsPerRun out of range', () => {
    assert.match(problems({ ...valid(), port: 0 }), /port must be an integer between 1 and 65535 \(got 0\)/);
    assert.match(problems({ ...valid(), tickMs: 1.5 }), /tickMs must be an integer >= 1 \(got 1\.5\)/);
    assert.match(problems({ ...valid(), maxStepsPerRun: '30' }), /maxStepsPerRun must be an integer >= 1 \(got "30"\)/);
    assert.match(problems({ ...valid(), maxParallel: 0 }), /maxParallel must be an integer >= 1 \(got 0\)/);
    assert.match(problems({ ...valid(), maxParallel: 1.5 }), /maxParallel must be an integer >= 1 \(got 1\.5\)/);
    assert.equal(loadConfig(write({ ...valid(), maxParallel: 2 })).maxParallel, 2);
  });

  it('reports every problem at once', () => {
    const message = problems({ ...valid(), port: 0, agents: {}, broker: { url: 'http://10.0.0.5/broker' }, onRequest: '' });
    assert.match(message, /port must be an integer between 1 and 65535/);
    assert.match(message, /agents moved to broker\.json/);
    assert.match(message, /broker\.url must point at this machine/);
    assert.match(message, /onRequest must be a non-empty string when given/);
  });

  it('reports unreadable, non-JSON and non-object files', () => {
    assert.throws(() => loadConfig(path.join(tmp, 'absent.json')), /Cannot read config file/);
    assert.throws(() => loadConfig(write('{ nope')), /is not valid JSON/);
    assert.throws(() => loadConfig(write('[]')), /top level must be a JSON object/);
  });
});
