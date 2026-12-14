import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EFFORT_LEVELS } from '../shared/broker';
import { expandHome, loadBrokerConfig } from './config';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'rails-broker-config-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const home = os.homedir();

let files = 0;
function write(content: unknown): string {
  const file = path.join(tmp, `broker-${files++}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

// A loose shape, so a test can reach into any part of the file and break it.
type Raw = Record<string, any>;

/** A small valid broker.json: two models, two harnesses, two accounts. */
function base(): Raw {
  return {
    port: 3002,
    usageTtlMs: 300000,
    usageTimeoutMs: 5000,
    models: [
      { id: 'opus', provider: 'anthropic', label: 'Opus' },
      { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra' },
    ],
    harnesses: {
      claude: {
        kind: 'claude',
        label: 'Claude Code',
        drivers: {
          batch: {
            command: 'claude -p {model_args} < "{prompt_file}"',
            resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}"',
          },
          interactive: {
            command: 'claude-step "{prompt_file}" {model_args}',
            resume: 'claude-step "{prompt_file}" {model_args} --resume "{session}"',
          },
        },
        defaultDriver: 'batch',
        capabilities: ['interactive', 'resume'],
        models: { opus: { id: 'opus', efforts: ['low', 'high', 'max'] } },
      },
      codex: {
        kind: 'codex',
        label: 'Codex',
        drivers: {
          batch: { command: 'codex exec {model_args} - < "{prompt_file}"', resume: 'codex exec resume "{session}" -' },
        },
        defaultDriver: 'batch',
        capabilities: ['resume'],
        models: { 'gpt-6-astra': { id: 'gpt-6-astra', efforts: ['low', 'xhigh'] } },
      },
    },
    accounts: [
      {
        id: 'claude-work',
        label: 'Claude (work)',
        provider: 'anthropic',
        serves: ['work'],
        harnesses: ['claude'],
        env: {},
        usage: { kind: 'claude-oauth' },
      },
      {
        id: 'chatgpt',
        label: 'ChatGPT',
        provider: 'openai',
        serves: ['work', 'personal'],
        harnesses: ['codex'],
        env: {},
        usage: { kind: 'codex' },
      },
    ],
  };
}

/** `base()` changed by `change`. */
function edit(change: (raw: Raw) => void): Raw {
  const raw = base();
  change(raw);
  return raw;
}

/** The error message loadBrokerConfig gives for `raw`; fails the test when it loads. */
function problems(raw: unknown): string {
  try {
    loadBrokerConfig(write(raw));
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail('expected loadBrokerConfig to throw');
}

describe('loadBrokerConfig', () => {
  it('loads the real broker.json from the repo root with no problems', () => {
    const file = fileURLToPath(new URL('../broker.json', import.meta.url));
    const config = loadBrokerConfig(file);
    assert.equal(config.port, 3002);
    assert.equal(config.usageTtlMs, 300000);
    assert.equal(config.usageTimeoutMs, 5000);
    assert.equal(config.dataDir, path.join(path.dirname(file), 'data', 'broker'));
    assert.deepEqual(
      config.models.map((m) => `${m.id}/${m.provider}/${m.label}`),
      [
        'fable/anthropic/Fable',
        'opus/anthropic/Opus',
        'sonnet/anthropic/Sonnet',
        'gpt-6.3-astra/openai/GPT-6.3 Astra',
        'gpt-6.2-astra/openai/GPT-6.2 Astra',
        'gpt-6.2-sol/openai/GPT-6.2 Sol',
        'gpt-6-astra/openai/GPT-6 Astra',
        'gpt-6-luna/openai/GPT-6 Luna',
        'gpt-6.1-sol/openai/GPT-6.1 Sol',
        'gpt-6.1-terra/openai/GPT-6.1 Terra',
        'gpt-5.6-sol/openai/GPT-5.6 Sol',
      ],
    );
    // Every shipped model has a list price (the values and their sources are in broker/README.md).
    assert.deepEqual(config.models.filter((m) => m.price === undefined).map((m) => m.id), []);
    assert.deepEqual(
      config.models.flatMap((m) => (m.fallback === undefined ? [] : [`${m.id}->${m.fallback}`])),
      ['fable->gpt-6.3-astra', 'opus->gpt-6.3-astra', 'gpt-6.3-astra->opus'],
    );
    assert.deepEqual(Object.keys(config.harnesses), ['claude', 'codex']);

    const claude = config.harnesses.claude;
    assert.equal(claude.kind, 'claude');
    assert.deepEqual(Object.keys(claude.drivers), ['batch', 'interactive']);
    assert.equal(claude.defaultDriver, 'batch');
    assert.deepEqual(claude.capabilities, ['interactive', 'resume']);
    assert.match(claude.drivers.batch?.resume ?? '', /--resume "\{session\}"/);
    assert.match(claude.drivers.interactive?.command ?? '', /^claude-step /);
    assert.deepEqual(claude.models, {
      fable: { id: 'fable', efforts: EFFORT_LEVELS },
      opus: { id: 'opus', efforts: EFFORT_LEVELS },
      sonnet: { id: 'sonnet', efforts: EFFORT_LEVELS },
    });

    const codex = config.harnesses.codex;
    assert.equal(codex.kind, 'codex');
    assert.deepEqual(Object.keys(codex.drivers), ['batch']);
    assert.deepEqual(codex.capabilities, ['resume']);
    assert.deepEqual(Object.keys(codex.models), ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-5.6-sol']);
    for (const model of Object.values(codex.models)) {
      assert.deepEqual(model.efforts, ['low', 'medium', 'high', 'xhigh']);
    }

    assert.deepEqual(config.accounts, [
      {
        id: 'claude-work',
        label: 'Claude (work)',
        provider: 'anthropic',
        serves: ['work'],
        harnesses: ['claude'],
        env: {},
        usage: { kind: 'claude-oauth' },
      },
      {
        id: 'claude-personal',
        label: 'Claude (personal)',
        provider: 'anthropic',
        serves: ['personal'],
        harnesses: ['claude'],
        env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-personal') },
        usage: { kind: 'claude-oauth', configDir: path.join(home, '.claude-personal') },
      },
      {
        id: 'chatgpt',
        label: 'ChatGPT',
        provider: 'openai',
        serves: ['work', 'personal'],
        harnesses: ['codex'],
        env: {},
        usage: { kind: 'codex' },
      },
    ]);
  });

  it('keeps models, harnesses and accounts in the order of the file', () => {
    const raw = edit((r) => {
      r.models.reverse();
      r.harnesses = { codex: r.harnesses.codex, claude: r.harnesses.claude };
      r.accounts.reverse();
    });
    const config = loadBrokerConfig(write(raw));
    assert.deepEqual(config.models.map((m) => m.id), ['gpt-6-astra', 'opus']);
    assert.deepEqual(Object.keys(config.harnesses), ['codex', 'claude']);
    assert.deepEqual(config.accounts.map((a) => a.id), ['chatgpt', 'claude-work']);
  });

  it('fills in port, usageTtlMs, usageTimeoutMs, dataDir and env when they are absent', () => {
    const raw = edit((r) => {
      for (const key of ['port', 'usageTtlMs', 'usageTimeoutMs', 'dataDir']) delete r[key];
      delete r.accounts[0].env;
    });
    const file = write(raw);
    const config = loadBrokerConfig(file);
    assert.equal(config.port, 3002);
    assert.equal(config.usageTtlMs, 300000);
    assert.equal(config.usageTimeoutMs, 5000);
    assert.equal(config.dataDir, path.join(tmp, 'data', 'broker'));
    assert.deepEqual(config.accounts[0].env, {});
  });

  it('expands ~/ in dataDir, env values, configDir and authFile', () => {
    const raw = edit((r) => {
      r.dataDir = '~/rails/broker-data';
      r.accounts[0].env = { CLAUDE_CONFIG_DIR: '~/.claude-personal', NOTE: 'a ~/b', HOME_ONLY: '~' };
      r.accounts[0].usage = { kind: 'claude-oauth', configDir: '~/.claude-personal' };
      r.accounts[1].usage = { kind: 'codex', authFile: '~/.codex/auth.json' };
    });
    const config = loadBrokerConfig(write(raw));
    assert.equal(config.dataDir, path.join(home, 'rails', 'broker-data'));
    assert.deepEqual(config.accounts[0].env, {
      CLAUDE_CONFIG_DIR: path.join(home, '.claude-personal'),
      NOTE: 'a ~/b',
      HOME_ONLY: home,
    });
    assert.deepEqual(config.accounts[0].usage, { kind: 'claude-oauth', configDir: path.join(home, '.claude-personal') });
    assert.deepEqual(config.accounts[1].usage, { kind: 'codex', authFile: path.join(home, '.codex', 'auth.json') });
  });

  it('takes a relative dataDir from the folder of the config file, and keeps an absolute one', () => {
    assert.equal(loadBrokerConfig(write({ ...base(), dataDir: 'state/broker' })).dataDir, path.join(tmp, 'state', 'broker'));
    assert.equal(loadBrokerConfig(write({ ...base(), dataDir: '/var/broker' })).dataDir, '/var/broker');
  });

  it('rejects port, usageTtlMs and usageTimeoutMs out of range', () => {
    for (const port of [0, 65536, 3.5, '3002']) {
      assert.match(problems({ ...base(), port }), /port must be an integer between 1 and 65535/, String(port));
    }
    assert.match(problems({ ...base(), usageTtlMs: -1 }), /usageTtlMs must be an integer >= 0 \(got -1\)/);
    assert.match(problems({ ...base(), usageTimeoutMs: 0 }), /usageTimeoutMs must be an integer >= 1 \(got 0\)/);
    assert.equal(loadBrokerConfig(write({ ...base(), usageTtlMs: 0 })).usageTtlMs, 0);
  });

  it('rejects a blank dataDir', () => {
    assert.match(problems({ ...base(), dataDir: ' ' }), /dataDir must be a non-empty string \(got " "\)/);
    assert.match(problems({ ...base(), dataDir: 7 }), /dataDir must be a non-empty string \(got 7\)/);
  });

  it('rejects unknown keys at the top level and in every object, since they are usually typos', () => {
    const message = problems(
      edit((r) => {
        r.prot = 3002;
        r.models[0].labels = 'Opus';
        r.harnesses.claude.lable = 'Claude';
        r.harnesses.claude.drivers.batch.resum = 'x';
        r.harnesses.claude.models.opus.effort = 'high';
        r.accounts[0].serve = ['work'];
        r.accounts[0].usage.authFile = '~/.codex/auth.json';
      }),
    );
    assert.match(message, /- prot is not a known key \(known keys: port, usageTtlMs, usageTimeoutMs, dataDir, models, harnesses, accounts\)/);
    assert.match(message, /models\[0\]\.labels is not a known key/);
    assert.match(message, /harnesses\.claude\.lable is not a known key \(known keys: kind, label, drivers, defaultDriver, capabilities, models\)/);
    assert.match(message, /harnesses\.claude\.drivers\.batch\.resum is not a known key/);
    assert.match(message, /harnesses\.claude\.models\.opus\.effort is not a known key/);
    assert.match(message, /accounts\[0\]\.serve is not a known key/);
    assert.match(message, /accounts\[0\]\.usage\.authFile is not a known key \(known keys: kind, configDir\)/);
  });

  describe('models', () => {
    it('rejects a missing or empty models list', () => {
      assert.match(problems(edit((r) => delete r.models)), /models is missing \(expected a non-empty list of \{ id, provider, label \}\)/);
      assert.match(problems({ ...base(), models: [] }), /models must be a non-empty list/);
      assert.match(problems({ ...base(), models: { opus: {} } }), /models must be a non-empty list/);
    });

    it('rejects a model id that is not safe on a command line', () => {
      for (const bad of [42, '', 'op us', '-m', "o'pus", '$(id)', 'a'.repeat(101)]) {
        const message = problems(edit((r) => (r.models[0].id = bad)));
        assert.match(message, /models\[0\]\.id must start with a letter or digit/, JSON.stringify(bad));
      }
      assert.match(problems(edit((r) => delete r.models[0].id)), /models\[0\]\.id is missing/);
      assert.match(problems(edit((r) => (r.models[0] = 'opus'))), /models\[0\] must be an object \{ id, provider, label \}/);
    });

    it('rejects a repeated model id, an unknown provider and a blank label', () => {
      const message = problems(
        edit((r) => {
          r.models.push({ id: 'opus', provider: 'anthropic', label: 'Opus again' });
          r.models[1].provider = 'google';
          r.models[0].label = ' ';
        }),
      );
      assert.match(message, /models lists "opus" more than once/);
      assert.match(message, /models\[1\]\.provider must be one of: anthropic, openai \(got "google"\)/);
      assert.match(message, /models\[0\]\.label must be a non-empty string \(got " "\)/);
      assert.match(problems(edit((r) => delete r.models[0].provider)), /models\[0\]\.provider is missing \(expected one of: anthropic, openai\)/);
    });

    it('keeps a price of four rates in USD per million tokens; a model without one has none', () => {
      const price = { input: 4, cached: 0.2, cacheWrite: 8, output: 20 };
      const free = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
      const config = loadBrokerConfig(write(edit((r) => (r.models[0].price = price))));
      assert.deepEqual(config.models[0], { id: 'opus', provider: 'anthropic', label: 'Opus', price });
      assert.equal('price' in config.models[1], false);
      assert.deepEqual(loadBrokerConfig(write(edit((r) => (r.models[1].price = free)))).models[1].price, free);
    });

    it('rejects a price that is not four numbers >= 0, with every problem at once', () => {
      const message = problems(
        edit((r) => {
          r.models[0].price = { input: -1, cached: '0.2', output: 20, cacheWrites: 8 };
          r.models[1].price = 10;
        }),
      );
      assert.match(message, /models\[0\]\.price\.input must be a number >= 0 \(got -1\)/);
      assert.match(message, /models\[0\]\.price\.cached must be a number >= 0 \(got "0\.2"\)/);
      assert.match(message, /models\[0\]\.price\.cacheWrite is missing/);
      assert.match(message, /models\[0\]\.price\.cacheWrites is not a known key \(known keys: input, cached, cacheWrite, output\)/);
      assert.doesNotMatch(message, /price\.output/);
      assert.match(
        message,
        /models\[1\]\.price must be an object \{ input, cached, cacheWrite, output \} in USD per million tokens \(got 10\)/,
      );
      assert.match(problems(edit((r) => (r.models[0].price = null))), /models\[0\]\.price must be an object/);
      assert.match(problems(edit((r) => (r.models[0].price = [1, 1, 1, 1]))), /models\[0\]\.price must be an object/);
    });

    it('keeps a fallback that names a model listed later or earlier, and both ends of a pair; a model without one has none', () => {
      const config = loadBrokerConfig(
        write(
          edit((r) => {
            r.models[0].fallback = 'gpt-6-astra';
            r.models[1].fallback = 'opus';
          }),
        ),
      );
      assert.deepEqual(
        config.models.map((m) => [m.id, m.fallback]),
        [
          ['opus', 'gpt-6-astra'],
          ['gpt-6-astra', 'opus'],
        ],
      );
      assert.equal('fallback' in loadBrokerConfig(write(base())).models[0], false);
    });

    it('rejects a fallback that is not a string, is blank, names an unknown model or names the model itself, so the broker never starts on it', () => {
      const message = problems(
        edit((r) => {
          r.models.push({ id: 'sonnet', provider: 'anthropic', label: 'Sonnet', fallback: ' ' });
          r.models.push({ id: 'luna', provider: 'openai', label: 'Luna', fallback: 42 });
          r.models[0].fallback = 'gpt-7';
          r.models[1].fallback = 'gpt-6-astra';
        }),
      );
      assert.match(message, /models\[0\]\.fallback names an unknown model "gpt-7"/);
      assert.match(message, /models\[1\]\.fallback must name another model, not "gpt-6-astra" itself/);
      assert.match(message, /models\[2\]\.fallback must be a non-empty model id \(got " "\)/);
      assert.match(message, /models\[3\]\.fallback must be a non-empty model id \(got 42\)/);
    });

    it('reads a changed fallback only when the file is loaded again', () => {
      const file = write(edit((r) => (r.models[0].fallback = 'gpt-6-astra')));
      const loaded = loadBrokerConfig(file);

      writeFileSync(file, JSON.stringify(base()));

      assert.equal(loaded.models[0].fallback, 'gpt-6-astra');
      assert.equal(loadBrokerConfig(file).models[0].fallback, undefined);
    });
  });

  describe('harnesses', () => {
    it('rejects a missing or empty harnesses object', () => {
      assert.match(problems(edit((r) => delete r.harnesses)), /harnesses is missing \(expected a non-empty object keyed by harness id\)/);
      assert.match(problems({ ...base(), harnesses: {} }), /harnesses must be a non-empty object keyed by harness id/);
      assert.match(problems({ ...base(), harnesses: [] }), /harnesses must be a non-empty object keyed by harness id/);
    });

    it('rejects a harness id that does not start with a letter or has other characters', () => {
      for (const bad of ['1claude', 'my harness', '_claude', 'claude.code']) {
        const message = problems(
          edit((r) => {
            r.harnesses[bad] = r.harnesses.claude;
            delete r.harnesses.claude;
            r.accounts[0].harnesses = [bad];
          }),
        );
        assert.match(message, new RegExp(`harnesses has an invalid id "${bad.replace('.', '\\.')}" \\(an id must start with a letter and use only letters, digits, _ and -\\)`));
      }
      assert.ok(loadBrokerConfig(write(edit((r) => (r.harnesses.codex_v2 = r.harnesses.codex)))).harnesses['codex_v2']);
    });

    it('rejects a harness that is not an object, an unknown kind and a blank label', () => {
      assert.match(problems(edit((r) => (r.harnesses.codex = 'codex'))), /harnesses\.codex must be an object \(got "codex"\)/);
      const message = problems(
        edit((r) => {
          r.harnesses.claude.kind = 'gemini';
          r.harnesses.codex.label = '';
        }),
      );
      assert.match(message, /harnesses\.claude\.kind must be one of: claude, codex, pi \(got "gemini"\)/);
      assert.match(message, /harnesses\.codex\.label must be a non-empty string \(got ""\)/);
      assert.match(problems(edit((r) => delete r.harnesses.codex.kind)), /harnesses\.codex\.kind is missing \(expected one of: claude, codex, pi\)/);
      assert.match(problems(edit((r) => delete r.harnesses.codex.label)), /harnesses\.codex\.label is missing/);
    });

    it('keeps the drivers and their templates', () => {
      const config = loadBrokerConfig(write(base()));
      assert.deepEqual(config.harnesses.claude.drivers, {
        batch: {
          command: 'claude -p {model_args} < "{prompt_file}"',
          resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}"',
        },
        interactive: {
          command: 'claude-step "{prompt_file}" {model_args}',
          resume: 'claude-step "{prompt_file}" {model_args} --resume "{session}"',
        },
      });
    });

    it('rejects missing, empty or unknown drivers, and a driver that is not an object', () => {
      assert.match(problems(edit((r) => delete r.harnesses.codex.drivers)), /harnesses\.codex\.drivers is missing \(expected a non-empty object keyed by: batch, interactive\)/);
      assert.match(problems(edit((r) => (r.harnesses.codex.drivers = {}))), /harnesses\.codex\.drivers must be a non-empty object keyed by: batch, interactive/);
      const message = problems(
        edit((r) => {
          r.harnesses.claude.drivers.tmux = { command: 'x' };
          r.harnesses.claude.drivers.interactive = 'claude-step';
        }),
      );
      assert.match(message, /harnesses\.claude\.drivers\.tmux is not a known driver \(expected one of: batch, interactive\)/);
      assert.match(message, /harnesses\.claude\.drivers\.interactive must be an object with a command \(got "claude-step"\)/);
    });

    it('rejects a missing or blank command, and {session} in a command', () => {
      assert.match(problems(edit((r) => (r.harnesses.codex.drivers.batch = {}))), /harnesses\.codex\.drivers\.batch\.command is missing/);
      assert.match(
        problems(edit((r) => (r.harnesses.codex.drivers.batch.command = ' '))),
        /harnesses\.codex\.drivers\.batch\.command must be a non-empty string \(got " "\)/,
      );
      assert.match(
        problems(edit((r) => (r.harnesses.codex.drivers.batch.command = 'codex resume {session}'))),
        /harnesses\.codex\.drivers\.batch\.command must not use \{session\}; only a resume template gets it/,
      );
    });

    it('rejects a resume template that is blank or has no {session}', () => {
      assert.match(
        problems(edit((r) => (r.harnesses.codex.drivers.batch.resume = 'codex exec resume --last'))),
        /harnesses\.codex\.drivers\.batch\.resume has no \{session\} placeholder, so it cannot continue a session/,
      );
      assert.match(
        problems(edit((r) => (r.harnesses.codex.drivers.batch.resume = ''))),
        /harnesses\.codex\.drivers\.batch\.resume must be a non-empty string when given \(got ""\)/,
      );
    });

    it('rejects a missing default driver, or one the harness does not have', () => {
      assert.match(
        problems(edit((r) => delete r.harnesses.claude.defaultDriver)),
        /harnesses\.claude\.defaultDriver is missing \(expected one of its drivers: batch, interactive\)/,
      );
      assert.match(
        problems(edit((r) => (r.harnesses.codex.defaultDriver = 'interactive'))),
        /harnesses\.codex\.defaultDriver must be one of its drivers: batch \(got "interactive"\)/,
      );
    });

    it('keeps capabilities, accepts none and accepts skills', () => {
      const config = loadBrokerConfig(
        write(
          edit((r) => {
            r.harnesses.codex.capabilities = [];
            r.harnesses.claude.capabilities = ['resume', 'skill:advanced-team-skills', 'interactive'];
          }),
        ),
      );
      assert.deepEqual(config.harnesses.codex.capabilities, []);
      assert.deepEqual(config.harnesses.claude.capabilities, ['resume', 'skill:advanced-team-skills', 'interactive']);
    });

    it('rejects a missing capabilities list, an unknown or repeated capability and an empty skill name', () => {
      assert.match(
        problems(edit((r) => delete r.harnesses.codex.capabilities)),
        /harnesses\.codex\.capabilities is missing \(expected a list of: interactive, resume, skill:<name>; \[\] for none\)/,
      );
      assert.match(problems(edit((r) => (r.harnesses.codex.capabilities = 'resume'))), /harnesses\.codex\.capabilities must be a list of/);
      const message = problems(edit((r) => (r.harnesses.claude.capabilities = ['resume', 'tmux', 'skill:', 'skill:a b', 'resume'])));
      assert.match(message, /harnesses\.claude\.capabilities\[1\] must be one of: interactive, resume, skill:<name>.* \(got "tmux"\)/);
      assert.match(message, /harnesses\.claude\.capabilities\[2\] must be one of: .* \(got "skill:"\)/);
      assert.match(message, /harnesses\.claude\.capabilities\[3\] must be one of: .* \(got "skill:a b"\)/);
      assert.match(message, /harnesses\.claude\.capabilities lists "resume" more than once/);
    });

    it('rejects interactive without an interactive driver, and resume without a resume template', () => {
      const message = problems(
        edit((r) => {
          r.harnesses.codex.capabilities = ['interactive', 'resume'];
          delete r.harnesses.codex.drivers.batch.resume;
        }),
      );
      assert.match(message, /harnesses\.codex\.capabilities lists "interactive" but the harness has no interactive driver/);
      assert.match(message, /harnesses\.codex\.capabilities lists "resume" but driver batch has no resume template/);
    });

    it('rejects resume when any driver has no resume template, with one problem per driver', () => {
      const one = problems(edit((r) => delete r.harnesses.claude.drivers.interactive.resume));
      assert.match(one, /harnesses\.claude\.capabilities lists "resume" but driver interactive has no resume template/);
      assert.doesNotMatch(one, /driver batch has no resume template/);
      const both = problems(
        edit((r) => {
          delete r.harnesses.claude.drivers.batch.resume;
          delete r.harnesses.claude.drivers.interactive.resume;
        }),
      );
      assert.match(both, /harnesses\.claude\.capabilities lists "resume" but driver batch has no resume template/);
      assert.match(both, /harnesses\.claude\.capabilities lists "resume" but driver interactive has no resume template/);
      const withoutResume = edit((r) => {
        delete r.harnesses.claude.drivers.interactive.resume;
        r.harnesses.claude.capabilities = ['interactive'];
      });
      assert.deepEqual(loadBrokerConfig(write(withoutResume)).harnesses.claude.capabilities, ['interactive']);
    });

    it('rejects missing or empty harness models, and a model that is not in models', () => {
      assert.match(
        problems(edit((r) => delete r.harnesses.codex.models)),
        /harnesses\.codex\.models is missing \(expected a non-empty object keyed by model id, each \{ id, efforts \}\)/,
      );
      assert.match(problems(edit((r) => (r.harnesses.codex.models = {}))), /harnesses\.codex\.models must be a non-empty object keyed by model id/);
      assert.match(
        problems(edit((r) => (r.harnesses.codex.models['gpt-9'] = { id: 'gpt-9', efforts: ['low'] }))),
        /harnesses\.codex\.models\.gpt-9: "gpt-9" is not a model in models \(known: opus, gpt-6-astra\)/,
      );
    });

    it('rejects a harness model that is not an object, or whose id is missing or unsafe', () => {
      assert.match(problems(edit((r) => (r.harnesses.claude.models.opus = 'opus'))), /harnesses\.claude\.models\.opus must be an object \{ id, efforts \} \(got "opus"\)/);
      assert.match(problems(edit((r) => delete r.harnesses.claude.models.opus.id)), /harnesses\.claude\.models\.opus\.id is missing/);
      assert.match(
        problems(edit((r) => (r.harnesses.claude.models.opus.id = 'opus; rm -rf /'))),
        /harnesses\.claude\.models\.opus\.id must start with a letter or digit/,
      );
    });

    it('keeps the id the harness CLI wants, which may differ from the canonical id', () => {
      const config = loadBrokerConfig(write(edit((r) => (r.harnesses.claude.models.opus.id = 'anthropic/claude-opus-5-5[1m]'))));
      assert.equal(config.harnesses.claude.models.opus.id, 'anthropic/claude-opus-5-5[1m]');
    });

    it('rejects missing, empty, unknown or repeated efforts', () => {
      assert.match(
        problems(edit((r) => delete r.harnesses.claude.models.opus.efforts)),
        /harnesses\.claude\.models\.opus\.efforts is missing \(expected a non-empty list of: low, medium, high, xhigh, max\)/,
      );
      assert.match(problems(edit((r) => (r.harnesses.claude.models.opus.efforts = []))), /harnesses\.claude\.models\.opus\.efforts must be a non-empty list/);
      const message = problems(edit((r) => (r.harnesses.claude.models.opus.efforts = ['high', 'ultra', 'high'])));
      assert.match(message, /harnesses\.claude\.models\.opus\.efforts\[1\] must be one of: low, medium, high, xhigh, max \(got "ultra"\)/);
      assert.match(message, /harnesses\.claude\.models\.opus\.efforts lists "high" more than once/);
    });

    it('accepts efforts in any order and returns them in ascending order', () => {
      const config = loadBrokerConfig(write(edit((r) => (r.harnesses.claude.models.opus.efforts = ['max', 'low', 'xhigh', 'medium']))));
      assert.deepEqual(config.harnesses.claude.models.opus.efforts, ['low', 'medium', 'xhigh', 'max']);
    });
  });

  describe('accounts', () => {
    it('rejects a missing or empty accounts list, and an account that is not an object', () => {
      assert.match(problems(edit((r) => delete r.accounts)), /accounts is missing \(expected a non-empty list of/);
      assert.match(problems({ ...base(), accounts: [] }), /accounts must be a non-empty list of/);
      assert.match(problems(edit((r) => (r.accounts[1] = 'chatgpt'))), /accounts\[1\] must be an object \(got "chatgpt"\)/);
    });

    it('rejects a missing, malformed or repeated account id', () => {
      assert.match(problems(edit((r) => delete r.accounts[0].id)), /accounts\[0\]\.id is missing/);
      for (const bad of ['', '1work', 'claude work', 7]) {
        assert.match(
          problems(edit((r) => (r.accounts[0].id = bad))),
          /accounts\[0\]\.id must start with a letter and use only letters, digits, _ and -/,
          JSON.stringify(bad),
        );
      }
      assert.match(problems(edit((r) => (r.accounts[1].id = 'claude-work'))), /accounts lists the id "claude-work" more than once/);
    });

    it('rejects a blank label and an unknown provider', () => {
      const message = problems(
        edit((r) => {
          r.accounts[0].label = '';
          r.accounts[1].provider = 'google';
        }),
      );
      assert.match(message, /accounts\[0\]\.label must be a non-empty string \(got ""\)/);
      assert.match(message, /accounts\[1\]\.provider must be one of: anthropic, openai \(got "google"\)/);
    });

    it('rejects serves that is missing, empty, unknown or repeated', () => {
      assert.match(problems(edit((r) => delete r.accounts[0].serves)), /accounts\[0\]\.serves is missing \(expected a non-empty list of: work, personal\)/);
      assert.match(problems(edit((r) => (r.accounts[0].serves = []))), /accounts\[0\]\.serves must be a non-empty list of: work, personal/);
      const message = problems(edit((r) => (r.accounts[1].serves = ['work', 'home', 'work'])));
      assert.match(message, /accounts\[1\]\.serves\[1\] must be one of: work, personal \(got "home"\)/);
      assert.match(message, /accounts\[1\]\.serves lists "work" more than once/);
    });

    it('rejects harnesses that are missing, empty, unknown or repeated', () => {
      assert.match(problems(edit((r) => delete r.accounts[0].harnesses)), /accounts\[0\]\.harnesses is missing \(expected a non-empty list of harness ids\)/);
      assert.match(problems(edit((r) => (r.accounts[0].harnesses = []))), /accounts\[0\]\.harnesses must be a non-empty list of harness ids/);
      const message = problems(edit((r) => (r.accounts[0].harnesses = ['claude', 'pi', 3, 'claude'])));
      assert.match(message, /accounts\[0\]\.harnesses\[1\] "pi" is not a harness in harnesses \(known: claude, codex\)/);
      assert.match(message, /accounts\[0\]\.harnesses\[2\] must be a harness id \(got 3\)/);
      assert.match(message, /accounts\[0\]\.harnesses lists "claude" more than once/);
    });

    it('rejects a harness that runs no model of the account provider', () => {
      assert.match(
        problems(edit((r) => (r.accounts[1].harnesses = ['codex', 'claude']))),
        /accounts\[1\]\.harnesses\[1\] "claude" runs no openai model, so it cannot use this account/,
      );
    });

    it('accepts a harness that runs models of both providers for accounts of either', () => {
      const config = loadBrokerConfig(
        write(
          edit((r) => {
            r.harnesses.pi = {
              kind: 'pi',
              label: 'pi',
              drivers: { batch: { command: 'pi -p {model_args} < "{prompt_file}"' } },
              defaultDriver: 'batch',
              capabilities: ['skill:advanced-team-skills'],
              models: {
                opus: { id: 'anthropic/claude-opus-5-5', efforts: ['high'] },
                'gpt-6-astra': { id: 'openai-codex/gpt-6-astra', efforts: ['high'] },
              },
            };
            r.accounts[0].harnesses.push('pi');
            r.accounts[1].harnesses.push('pi');
          }),
        ),
      );
      assert.deepEqual(config.accounts.map((a) => a.harnesses), [['claude', 'pi'], ['codex', 'pi']]);
    });

    it('rejects env that is not an object, a bad variable name and a value that is not a string', () => {
      assert.match(problems(edit((r) => (r.accounts[0].env = ['X=1']))), /accounts\[0\]\.env must be an object of NAME: "value" pairs/);
      const message = problems(edit((r) => (r.accounts[0].env = { claude_config_dir: '/x', '1X': 'y', DEPTH: 3, OK_2: '' })));
      assert.match(message, /accounts\[0\]\.env has an invalid variable name "claude_config_dir" \(use A-Z, 0-9 and _, and do not start with a digit\)/);
      assert.match(message, /accounts\[0\]\.env has an invalid variable name "1X"/);
      assert.match(message, /accounts\[0\]\.env\.DEPTH must be a string \(got 3\)/);
      assert.doesNotMatch(message, /OK_2/);
    });

    it('rejects usage that is missing, not an object or of an unknown kind', () => {
      assert.match(problems(edit((r) => delete r.accounts[0].usage)), /accounts\[0\]\.usage is missing \(expected \{ "kind": "claude-oauth", "configDir"\?: path \} or \{ "kind": "codex", "authFile"\?: path \}\)/);
      assert.match(problems(edit((r) => (r.accounts[0].usage = 'claude-oauth'))), /accounts\[0\]\.usage must be \{ "kind": "claude-oauth"/);
      assert.match(problems(edit((r) => (r.accounts[0].usage = {}))), /accounts\[0\]\.usage\.kind is missing \(expected one of: claude-oauth, codex\)/);
      assert.match(problems(edit((r) => (r.accounts[0].usage = { kind: 'probe' }))), /accounts\[0\]\.usage\.kind must be one of: claude-oauth, codex \(got "probe"\)/);
    });

    it('rejects a usage kind that reads the login of another provider', () => {
      const message = problems(
        edit((r) => {
          r.accounts[0].usage = { kind: 'codex' };
          r.accounts[1].usage = { kind: 'claude-oauth' };
        }),
      );
      assert.match(message, /accounts\[0\]\.usage\.kind "codex" reads a login of provider openai, but the account's provider is anthropic/);
      assert.match(message, /accounts\[1\]\.usage\.kind "claude-oauth" reads a login of provider anthropic, but the account's provider is openai/);
    });

    it('rejects a blank or relative configDir or authFile', () => {
      assert.match(
        problems(edit((r) => (r.accounts[0].usage.configDir = ' '))),
        /accounts\[0\]\.usage\.configDir must be a non-empty string when given \(got " "\)/,
      );
      assert.match(
        problems(edit((r) => (r.accounts[1].usage.authFile = '.codex/auth.json'))),
        /accounts\[1\]\.usage\.authFile must be an absolute path or start with ~\/ \(got ".codex\/auth.json"\)/,
      );
      const config = loadBrokerConfig(write(edit((r) => (r.accounts[1].usage.authFile = '/etc/codex/auth.json'))));
      assert.deepEqual(config.accounts[1].usage, { kind: 'codex', authFile: '/etc/codex/auth.json' });
    });
  });

  it('reports a broken models list or harnesses object once, not again for every reference', () => {
    const noModels = problems(edit((r) => delete r.models));
    assert.doesNotMatch(noModels, /is not a model in models|runs no/);
    const noHarnesses = problems(edit((r) => delete r.harnesses));
    assert.doesNotMatch(noHarnesses, /is not a harness in harnesses/);
    const noHarnessModels = problems(edit((r) => delete r.harnesses.claude.models));
    assert.doesNotMatch(noHarnessModels, /runs no/);
    const badProvider = problems(edit((r) => (r.models[0].provider = 'google')));
    assert.doesNotMatch(badProvider, /runs no/);
  });

  it('reports every problem at once, one per line', () => {
    const file = write(
      edit((r) => {
        r.port = 0;
        r.models[0].provider = 'google';
        r.harnesses.codex.defaultDriver = 'tmux';
        r.accounts[1].serves = [];
      }),
    );
    const message = [
      `Invalid broker config ${file}:`,
      '  - port must be an integer between 1 and 65535 (got 0)',
      '  - models[0].provider must be one of: anthropic, openai (got "google")',
      '  - harnesses.codex.defaultDriver must be one of its drivers: batch (got "tmux")',
      '  - accounts[1].serves must be a non-empty list of: work, personal (got [])',
    ].join('\n');
    assert.throws(() => loadBrokerConfig(file), { message });
  });

  it('reports unreadable, non-JSON and non-object files', () => {
    assert.throws(() => loadBrokerConfig(path.join(tmp, 'absent.json')), /Cannot read broker config .*absent\.json/);
    assert.throws(() => loadBrokerConfig(write('{ nope')), /Broker config .* is not valid JSON/);
    assert.throws(() => loadBrokerConfig(write('[]')), /Invalid broker config .*: top level must be a JSON object/);
  });
});

describe('expandHome', () => {
  it('turns ~ and a leading ~/ into the home directory', () => {
    assert.equal(expandHome('~/.claude-personal', '/Users/me'), '/Users/me/.claude-personal');
    assert.equal(expandHome('~', '/Users/me'), '/Users/me');
    assert.equal(expandHome('~/x', '/Users/me/'), '/Users/me/x');
  });

  it('leaves every other value unchanged', () => {
    for (const value of ['/abs/path', 'relative/path', 'a ~/b', '~user/x', '~x', '', 'plain value']) {
      assert.equal(expandHome(value, '/Users/me'), value);
    }
  });

  it('uses the real home directory by default', () => {
    assert.equal(expandHome('~/x'), path.join(os.homedir(), 'x'));
  });
});
