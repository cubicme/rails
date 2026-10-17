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
        command: 'claude -p {model_args} < "{prompt_file}"',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        models: ['sonnet', { id: 'opus', label: 'Opus' }],
        weeklyQuota: 10,
        ...claude,
      },
      codex: {
        label: 'Codex',
        command: 'codex exec {model_args} - < "{prompt_file}"',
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
