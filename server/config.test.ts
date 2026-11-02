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

type RawAgent = Record<string, unknown>;

function valid(claude: RawAgent = {}, codex: RawAgent = {}): Record<string, unknown> {
  return {
    port: 3001,
    tickMs: 2000,
    maxStepsPerRun: 30,
    agents: {
      // `undefined` values vanish in JSON.stringify, so a patch can remove a field.
      claude: {
        label: 'Claude Code',
        drivers: {
          batch: { command: 'claude -p {model_args} < "{prompt_file}"', resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}"' },
          interactive: { command: 'claude-step "{prompt_file}" {model_args}' },
        },
        defaultDriver: 'batch',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        models: ['sonnet', { id: 'opus', label: 'Opus' }],
        weeklyQuota: 10,
        ...claude,
      },
      codex: {
        label: 'Codex',
        drivers: { batch: { command: 'codex exec {model_args} - < "{prompt_file}"' } },
        defaultDriver: 'batch',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        models: ['gpt-5.5'],
        weeklyQuota: 10,
        ...codex,
      },
    },
    fallback: { claude: 'codex', codex: 'claude' },
  };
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
    assert.equal(config.agents.claude.label, 'Claude Code');
    assert.ok(config.agents.claude.efforts.includes('max'));
    assert.ok(!config.agents.codex.efforts.includes('max'));
    assert.ok(config.agents.codex.models.length > 0);
    assert.deepEqual(Object.keys(config.agents.claude.drivers), ['batch', 'interactive']);
    assert.equal(config.agents.claude.defaultDriver, 'batch');
    assert.match(config.agents.claude.drivers.batch?.resume ?? '', /--resume "\{session\}"/);
    assert.deepEqual(Object.keys(config.agents.codex.drivers), ['batch']);
    assert.equal(config.onRequest, undefined);
    assert.deepEqual(config.broker, { url: 'http://127.0.0.1:3002/broker' });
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

  it('keeps drivers, their resume templates and the default driver', () => {
    const config = loadConfig(write(valid()));
    assert.deepEqual(config.agents.claude.drivers, {
      batch: { command: 'claude -p {model_args} < "{prompt_file}"', resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}"' },
      interactive: { command: 'claude-step "{prompt_file}" {model_args}' },
    });
    assert.equal(config.agents.claude.defaultDriver, 'batch');
    assert.equal(loadConfig(write(valid({ defaultDriver: 'interactive' }))).agents.claude.defaultDriver, 'interactive');
  });

  it('rejects the old command key and names drivers', () => {
    const message = problems(valid({ command: 'claude -p' }));
    assert.match(
      message,
      /agents\.claude\.command is no longer supported; move it to agents\.claude\.drivers\.<driver>\.command \(drivers: batch, interactive\)/,
    );
  });

  it('rejects missing, empty or non-object drivers', () => {
    assert.match(problems(valid({ drivers: undefined })), /agents\.claude\.drivers is missing/);
    assert.match(problems(valid({ drivers: {} })), /agents\.claude\.drivers must be a non-empty object/);
    assert.match(problems(valid({}, { drivers: ['batch'] })), /agents\.codex\.drivers must be a non-empty object/);
  });

  it('rejects an unknown driver key and a driver that is not an object', () => {
    const message = problems(valid({}, { drivers: { batch: { command: 'codex' }, tmux: { command: 'x' }, interactive: 'codex' } }));
    assert.match(message, /agents\.codex\.drivers\.tmux is not a known driver \(expected one of: batch, interactive\)/);
    assert.match(message, /agents\.codex\.drivers\.interactive must be an object with a command \(got "codex"\)/);
  });

  it('rejects a missing or blank driver command, and {session} in a command', () => {
    assert.match(problems(valid({}, { drivers: { batch: {} } })), /agents\.codex\.drivers\.batch\.command is missing/);
    assert.match(problems(valid({}, { drivers: { batch: { command: ' ' } } })), /agents\.codex\.drivers\.batch\.command must be a non-empty string/);
    assert.match(
      problems(valid({}, { drivers: { batch: { command: 'codex --resume {session}' } } })),
      /agents\.codex\.drivers\.batch\.command must not use \{session\}; only a resume template gets it/,
    );
  });

  it('rejects a resume template that is blank or has no {session}', () => {
    assert.match(
      problems(valid({}, { drivers: { batch: { command: 'codex', resume: 'codex resume' } } })),
      /agents\.codex\.drivers\.batch\.resume has no \{session\} placeholder/,
    );
    assert.match(
      problems(valid({}, { drivers: { batch: { command: 'codex', resume: '' } } })),
      /agents\.codex\.drivers\.batch\.resume must be a non-empty string when given/,
    );
  });

  it('rejects a missing default driver, or one the agent does not have', () => {
    assert.match(
      problems(valid({ defaultDriver: undefined })),
      /agents\.claude\.defaultDriver is missing \(expected one of its drivers: batch, interactive\)/,
    );
    assert.match(
      problems(valid({}, { defaultDriver: 'interactive' })),
      /agents\.codex\.defaultDriver must be one of its drivers: batch \(got "interactive"\)/,
    );
  });

  it('keeps an onRequest command and rejects a blank one', () => {
    assert.equal(loadConfig(write({ ...valid(), onRequest: 'terminal-notifier -message "$WF_REQUEST_TITLE"' })).onRequest, 'terminal-notifier -message "$WF_REQUEST_TITLE"');
    assert.match(problems({ ...valid(), onRequest: ' ' }), /onRequest must be a non-empty string when given \(got " "\)/);
    assert.match(problems({ ...valid(), onRequest: 3 }), /onRequest must be a non-empty string when given/);
  });

  it('keeps label, efforts and models, and normalizes model objects', () => {
    const config = loadConfig(
      write(valid({ models: ['sonnet', { id: 'opus', label: 'Opus', extra: true }, { id: 'fable' }] })),
    );
    assert.equal(config.agents.codex.label, 'Codex');
    assert.deepEqual(config.agents.codex.efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(config.agents.claude.models, ['sonnet', { id: 'opus', label: 'Opus' }, { id: 'fable' }]);
    assert.deepEqual(config.fallback, { claude: 'codex', codex: 'claude' });
  });

  it('defaults port, tickMs and maxStepsPerRun and allows no fallback', () => {
    const raw = valid();
    for (const key of ['port', 'tickMs', 'maxStepsPerRun', 'fallback']) delete raw[key];
    const config = loadConfig(write(raw));
    assert.equal(config.port, 3001);
    assert.equal(config.tickMs, 2000);
    assert.equal(config.maxStepsPerRun, 30);
    assert.deepEqual(config.fallback, {});
  });

  it('rejects a missing or empty models list', () => {
    assert.match(problems(valid({ models: undefined })), /agents\.claude\.models is missing/);
    assert.match(problems(valid({}, { models: [] })), /agents\.codex\.models must be a non-empty list/);
  });

  it('rejects an effort outside EFFORT_LEVELS', () => {
    const message = problems(valid({}, { efforts: ['low', 'ultra'] }));
    assert.match(message, /agents\.codex\.efforts\[1\] must be one of: low, medium, high, xhigh, max \(got "ultra"\)/);
  });

  it('rejects missing, empty or repeated efforts', () => {
    assert.match(problems(valid({ efforts: undefined })), /agents\.claude\.efforts is missing/);
    assert.match(problems(valid({ efforts: [] })), /agents\.claude\.efforts must be a non-empty list/);
    assert.match(problems(valid({ efforts: ['high', 'high'] })), /agents\.claude\.efforts lists "high" more than once/);
  });

  it('rejects duplicate model ids, within an agent and across agents', () => {
    assert.match(
      problems(valid({ models: ['opus', { id: 'opus', label: 'Opus again' }] })),
      /agents\.claude\.models lists "opus" more than once/,
    );
    assert.match(
      problems(valid({}, { models: ['gpt-5.5', 'sonnet'] })),
      /agents\.codex\.models\[1\] "sonnet" is already a model of agents\.claude/,
    );
  });

  it('rejects model entries that are not a safe id or an { id, label } object', () => {
    for (const bad of [42, null, { label: 'no id' }, '', 'op us', '-m', "o'pus", '$(id)', 'a'.repeat(101)]) {
      assert.match(problems(valid({ models: [bad] })), /agents\.claude\.models\[0\]/, JSON.stringify(bad));
    }
    assert.match(problems(valid({ models: [{ id: 'opus', label: '' }] })), /models\[0\]\.label must be a non-empty string/);
  });

  it('accepts aliases and full model ids', () => {
    const models = ['opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'openai/gpt-5:latest'];
    assert.deepEqual(loadConfig(write(valid({ models }))).agents.claude.models, models);
  });

  it('rejects a missing or blank label', () => {
    assert.match(problems(valid({ label: undefined })), /agents\.claude\.label is missing/);
    assert.match(problems(valid({}, { label: '  ' })), /agents\.codex\.label must be a non-empty string/);
  });

  it('rejects unknown agent ids in agents and fallback', () => {
    const raw = valid();
    (raw.agents as Record<string, unknown>).gemini = { label: 'Gemini' };
    raw.fallback = { claude: 'gemini', gemini: 'claude' };
    const message = problems(raw);
    assert.match(message, /agents\.gemini is not a known agent/);
    assert.match(message, /fallback\.claude must be one of: claude, codex \(got "gemini"\)/);
    assert.match(message, /fallback\.gemini is not a known agent/);
  });

  it('rejects a missing agent', () => {
    const raw = valid();
    delete (raw.agents as Record<string, unknown>).codex;
    assert.match(problems(raw), /agents\.codex is missing/);
  });

  it('reports every problem at once', () => {
    const message = problems({ ...valid({ models: undefined }, { efforts: ['max', 'ultra'] }), port: 0 });
    assert.match(message, /port must be an integer between 1 and 65535/);
    assert.match(message, /agents\.claude\.models is missing/);
    assert.match(message, /agents\.codex\.efforts\[1\] must be one of/);
  });

  it('reports unreadable, non-JSON and non-object files', () => {
    assert.throws(() => loadConfig(path.join(tmp, 'absent.json')), /Cannot read config file/);
    assert.throws(() => loadConfig(write('{ nope')), /is not valid JSON/);
    assert.throws(() => loadConfig(write('[]')), /top level must be a JSON object/);
  });
});
