import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Step } from '../../shared/types';
import { loadConfig } from '../config';
import type { AgentInvocation, AppConfig } from '../interfaces';
import { createCatalog } from './catalog';
import { extractClaudeResult, extractClaudeSession, withClaudeStepEnvironment } from './claude';
import { extractCodexFailure } from './codex';
import { createAgentRegistry, createScriptRunner, renderCommand } from './index';

let tmp: string;
let inv: AgentInvocation;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-agents-'));
  const stepDir = path.join(tmp, 'runs', 'r1', 'steps', '0');
  await mkdir(stepDir, { recursive: true });
  inv = {
    promptFile: path.join(stepDir, 'prompt.md'),
    logFile: path.join(stepDir, 'log.txt'),
    lastMessageFile: path.join(stepDir, 'last.md'),
    cwd: path.join(tmp, 'repo'),
  };
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/**
 * `claude` and `codex` are the batch command templates. Claude also has an interactive driver;
 * only claude's drivers have resume templates.
 */
function config(claude: string, codex: string): AppConfig {
  return {
    port: 3001,
    tickMs: 2000,
    broker: { url: 'http://127.0.0.1:3002/broker' },
    maxStepsPerRun: 30,
    agents: {
      claude: {
        label: 'Claude Code',
        drivers: {
          batch: { command: claude, resume: `${claude} --resume "{session}"` },
          interactive: { command: 'claude-step "{prompt_file}" {model_args}', resume: 'claude-step "{prompt_file}" {model_args} --resume "{session}"' },
        },
        defaultDriver: 'batch',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        models: ['sonnet', { id: 'opus', label: 'Opus' }],
        weeklyQuota: 10,
      },
      codex: {
        label: 'Codex',
        drivers: { batch: { command: codex } },
        defaultDriver: 'batch',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        models: ['gpt-5.5', { id: 'gpt-6-luna' }],
        weeklyQuota: 10,
      },
    },
    fallback: { claude: 'codex', codex: 'claude' },
  };
}

const repoConfig: AppConfig = loadConfig(fileURLToPath(new URL('../../config.json', import.meta.url)));

function step(extra: Partial<Step> = {}): Step {
  return { id: 's', name: 'S', kind: 'agent', agent: 'claude', dispatch: 'do', script: '', position: { x: 0, y: 0 }, ...extra };
}

// Shape of `claude -p --output-format stream-json --verbose` output, cut off mid-line at the end.
const CLAUDE_LOG = [
  JSON.stringify({ type: 'system', subtype: 'init', cwd: '/repo', session_id: 'sess-1', tools: ['Bash', 'Edit', 'Read'], model: 'claude-opus-5-5', permissionMode: 'default' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'I will run the tests first.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }], stop_reason: null, usage: { input_tokens: 10, output_tokens: 20 } }, parent_tool_use_id: null, session_id: 'sess-1' }),
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: '{"type":"result","result":"fake result inside tool output"}', is_error: false }] }, parent_tool_use_id: null, session_id: 'sess-1' }),
  'npm WARN some non-JSON noise on stdout',
  JSON.stringify({ type: 'assistant', message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}' }], stop_reason: 'end_turn', usage: { input_tokens: 30, output_tokens: 15 } }, parent_tool_use_id: null, session_id: 'sess-1' }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 18234, duration_api_ms: 15001, num_turns: 3, result: 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}', session_id: 'sess-1', total_cost_usd: 0.0421, usage: { input_tokens: 40, output_tokens: 35 }, permission_denials: [] }),
  '{"type":"assistant","message":{"id":"msg_3","content":[{"type":"text","text":"tru',
].join('\n');

describe('renderCommand', () => {
  it('replaces every occurrence of every placeholder', () => {
    const out = renderCommand(
      'run < "{prompt_file}" | tee "{log_file}" -o "{last_message_file}" --cd "{cwd}" && cat "{log_file}" {cwd}',
      inv,
    );
    assert.equal(
      out,
      `run < "${inv.promptFile}" | tee "${inv.logFile}" -o "${inv.lastMessageFile}" --cd "${inv.cwd}" && cat "${inv.logFile}" ${inv.cwd}`,
    );
  });

  it('inserts values verbatim, without $-pattern or recursive expansion', () => {
    const odd: AgentInvocation = { promptFile: "/p/$&'s", logFile: '/l/{cwd}', lastMessageFile: "/m/$1$$", cwd: '/c' };
    assert.equal(renderCommand('{prompt_file} {log_file} {last_message_file} {cwd}', odd), "/p/$&'s /l/{cwd} /m/$1$$ /c");
  });

  it('leaves unknown braces alone', () => {
    assert.equal(renderCommand('echo {other} ${HOME} {cwd}', inv), `echo {other} \${HOME} ${inv.cwd}`);
  });

  it('fills {session} only when a session is given', () => {
    assert.equal(renderCommand('x --resume "{session}" {cwd}', inv), `x --resume "{session}" ${inv.cwd}`);
    assert.equal(renderCommand('x --resume "{session}" {cwd}', inv, '', 'sess-1'), `x --resume "sess-1" ${inv.cwd}`);
  });
});

describe('agent registry', () => {
  it('exposes claude and codex and rejects unknown ids', () => {
    const registry = createAgentRegistry(repoConfig);
    assert.deepEqual(registry.ids(), ['claude', 'codex']);
    assert.equal(registry.get('claude').id, 'claude');
    assert.equal(registry.get('codex').id, 'codex');
    assert.throws(() => registry.get('gemini' as never), /Unknown agent/);
  });

  it('renders the configured command templates', () => {
    const registry = createAgentRegistry(config('c {prompt_file} {cwd}', 'x {last_message_file} {log_file}'));
    assert.equal(registry.get('claude').command(inv, {}), withClaudeStepEnvironment(`c ${inv.promptFile} ${inv.cwd}`));
    assert.equal(registry.get('codex').command(inv, {}), `x ${inv.lastMessageFile} ${inv.logFile}`);
  });

  it('renders the shipped config.json templates with no placeholders left over', () => {
    const registry = createAgentRegistry(repoConfig);
    const claude = registry.get('claude').command(inv, {});
    const codex = registry.get('codex').command(inv, {});
    const interactive = registry.get('claude').command(inv, { driver: 'interactive' });
    assert.equal(
      claude,
      withClaudeStepEnvironment(`claude -p --output-format stream-json --verbose  < "${inv.promptFile}" | tee "${inv.logFile}"`),
    );
    assert.equal(interactive, withClaudeStepEnvironment(`claude-step "${inv.promptFile}" "${inv.lastMessageFile}" "${inv.logFile}" `));
    assert.ok(codex.includes(`-o "${inv.lastMessageFile}"`));
    assert.ok(codex.includes(' --json '));
    assert.ok(codex.includes(`< "${inv.promptFile}"`));
    assert.ok(codex.includes(`tee "${inv.logFile}"`));
    for (const cmd of [claude, interactive, codex]) {
      assert.doesNotMatch(cmd, /\{(prompt_file|log_file|last_message_file|cwd|model_args|session)\}/);
      assert.doesNotMatch(cmd, /(^|[;&|]\s*)cd\s/);
    }
  });
});

describe('drivers', () => {
  const templates = config('claude -p {model_args} < "{prompt_file}"', 'codex exec {model_args} - < "{prompt_file}"');

  it("runs the agent's default driver unless the settings name one", () => {
    const claude = createAgentRegistry(templates).get('claude');
    assert.equal(claude.command(inv, {}), withClaudeStepEnvironment(`claude -p  < "${inv.promptFile}"`));
    assert.equal(claude.command(inv, { driver: 'batch' }), withClaudeStepEnvironment(`claude -p  < "${inv.promptFile}"`));
    assert.equal(
      claude.command(inv, { driver: 'interactive', effort: 'low' }),
      withClaudeStepEnvironment(`claude-step "${inv.promptFile}" --effort low`),
    );
    const interactiveByDefault: AppConfig = { ...templates, agents: { ...templates.agents, claude: { ...templates.agents.claude, defaultDriver: 'interactive' } } };
    assert.equal(createAgentRegistry(interactiveByDefault).get('claude').command(inv, {}), withClaudeStepEnvironment(`claude-step "${inv.promptFile}" `));
  });

  it('refuses a driver the agent does not have', () => {
    const codex = createAgentRegistry(templates).get('codex');
    assert.throws(() => codex.command(inv, { driver: 'interactive' }), /agents\.codex has no interactive driver/);
    assert.equal(codex.resumeCommand(inv, { driver: 'interactive' }, 'sess-1'), undefined);
  });

  it("renders the driver's resume template with the session", () => {
    const claude = createAgentRegistry(templates).get('claude');
    assert.equal(
      claude.resumeCommand(inv, { model: 'opus' }, 'sess-1_A'),
      withClaudeStepEnvironment(`claude -p --model 'opus' < "${inv.promptFile}" --resume "sess-1_A"`),
    );
    assert.equal(
      claude.resumeCommand(inv, { driver: 'interactive' }, 'sess-2'),
      withClaudeStepEnvironment(`claude-step "${inv.promptFile}"  --resume "sess-2"`),
    );
  });

  it('gives no resume command without a resume template', () => {
    assert.equal(createAgentRegistry(templates).get('codex').resumeCommand(inv, {}, 'thread-1'), undefined);
  });

  it('refuses a session token that is not plain letters, digits, _ and -', () => {
    const claude = createAgentRegistry(templates).get('claude');
    for (const bad of ['abc;rm', '', 'a b', '$(id)', 'a"b', '../x']) {
      assert.equal(claude.resumeCommand(inv, {}, bad), undefined, bad);
    }
  });

  it('the shipped config.json resume templates continue the session', () => {
    const registry = createAgentRegistry(repoConfig);
    const id = '0f1e2d3c-aaaa-bbbb';
    assert.match(
      registry.get('claude').resumeCommand(inv, { model: 'opus' }, id) ?? '',
      /^claude -p --output-format stream-json --verbose --model 'opus' --resume "0f1e2d3c-aaaa-bbbb" < "[^"]+" \| tee "[^"]+"$/m,
    );
    assert.match(
      registry.get('claude').resumeCommand(inv, { driver: 'interactive' }, id) ?? '',
      /^claude-step "[^"]+" "[^"]+" "[^"]+"  --resume "0f1e2d3c-aaaa-bbbb"$/m,
    );
    assert.match(
      registry.get('codex').resumeCommand(inv, {}, id) ?? '',
      /^codex --no-daemon exec resume --skip-git-repo-check --json  -o "[^"]+" "0f1e2d3c-aaaa-bbbb" - < "[^"]+" 2>&1 \| tee "[^"]+"$/,
    );
  });
});

describe('model settings', () => {
  const templates = config('claude -p {model_args} < "{prompt_file}"', 'codex exec {model_args} - < "{prompt_file}"');

  it('renders {model_args} empty when the step uses the agent defaults', () => {
    const registry = createAgentRegistry(templates);
    assert.equal(registry.get('claude').command(inv, {}), withClaudeStepEnvironment(`claude -p  < "${inv.promptFile}"`));
    assert.equal(registry.get('codex').command(inv, {}), `codex exec  - < "${inv.promptFile}"`);
  });

  it('passes model and effort to claude as --model and --effort', () => {
    const claude = createAgentRegistry(templates).get('claude');
    assert.equal(
      claude.command(inv, { model: 'claude-opus-5-5[1m]', effort: 'max' }),
      withClaudeStepEnvironment(`claude -p --model 'claude-opus-5-5[1m]' --effort max < "${inv.promptFile}"`),
    );
    assert.equal(claude.command(inv, { effort: 'low' }), withClaudeStepEnvironment(`claude -p --effort low < "${inv.promptFile}"`));
  });

  it('passes model and effort to codex as -m and model_reasoning_effort', () => {
    const codex = createAgentRegistry(templates).get('codex');
    assert.equal(
      codex.command(inv, { model: 'gpt-5.5', effort: 'high' }),
      `codex exec -m 'gpt-5.5' -c 'model_reasoning_effort="high"' - < "${inv.promptFile}"`,
    );
    assert.equal(codex.command(inv, { model: 'gpt-6-luna' }), `codex exec -m 'gpt-6-luna' - < "${inv.promptFile}"`);
  });

  it('passes every effort through as given, without mapping it', () => {
    const registry = createAgentRegistry(templates);
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      assert.equal(registry.get('claude').command(inv, { effort }), withClaudeStepEnvironment(`claude -p --effort ${effort} < "${inv.promptFile}"`));
      assert.equal(
        registry.get('codex').command(inv, { effort }),
        `codex exec -c 'model_reasoning_effort="${effort}"' - < "${inv.promptFile}"`,
      );
    }
  });

  it('single-quotes the model so the shell never interprets it', () => {
    const claude = createAgentRegistry(templates).get('claude');
    assert.equal(claude.command(inv, { model: "it's" }), withClaudeStepEnvironment(`claude -p --model 'it'\\''s' < "${inv.promptFile}"`));
  });

  it('refuses settings it cannot apply when the template has no {model_args} placeholder', () => {
    const registry = createAgentRegistry(config('claude -p < "{prompt_file}"', 'codex exec - < "{prompt_file}"'));
    assert.equal(registry.get('claude').command(inv, {}), withClaudeStepEnvironment(`claude -p < "${inv.promptFile}"`));
    assert.throws(() => registry.get('claude').command(inv, { model: 'opus' }), /agents\.claude\.drivers\.batch\.command has no \{model_args\}/);
    assert.throws(() => registry.get('codex').command(inv, { effort: 'low' }), /agents\.codex\.drivers\.batch\.command has no \{model_args\}/);
    assert.throws(
      () => registry.get('claude').resumeCommand(inv, { model: 'opus' }, 'sess-1'),
      /agents\.claude\.drivers\.batch\.resume has no \{model_args\}/,
    );
  });

  it('the shipped config.json templates apply model settings', () => {
    const registry = createAgentRegistry(repoConfig);
    assert.match(
      registry.get('claude').command(inv, { model: 'opus', effort: 'high' }),
      /^claude -p --output-format stream-json --verbose --model 'opus' --effort high < "[^"]+" \| tee "[^"]+"\n\)$/m,
    );
    assert.match(
      registry.get('claude').command(inv, { model: 'opus', effort: 'high', driver: 'interactive' }),
      /^claude-step "[^"]+" "[^"]+" "[^"]+" --model 'opus' --effort high\n\)$/m,
    );
    assert.match(registry.get('codex').command(inv, { model: 'gpt-5.5' }), /exec --skip-git-repo-check --json -m 'gpt-5.5' -o /);
  });
});

describe('agent catalog', () => {
  const templates = config('claude -p {model_args} < "{prompt_file}"', 'codex exec {model_args} - < "{prompt_file}"');

  it('serves every configured agent in AGENT_IDS order with ascending efforts and normalized models', () => {
    const base = config('c', 'x');
    const reordered: AppConfig = {
      ...base,
      agents: {
        codex: { ...base.agents.codex, efforts: ['xhigh', 'low', 'high'] },
        // Drivers come out in DRIVERS order, whatever order config.json lists them in.
        claude: { ...base.agents.claude, drivers: { interactive: base.agents.claude.drivers.interactive, batch: base.agents.claude.drivers.batch } },
      } as AppConfig['agents'],
    };
    assert.deepEqual(createCatalog(reordered).all(), [
      {
        id: 'claude',
        label: 'Claude Code',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        models: [{ id: 'sonnet' }, { id: 'opus', label: 'Opus' }],
        drivers: ['batch', 'interactive'],
        defaultDriver: 'batch',
      },
      {
        id: 'codex',
        label: 'Codex',
        efforts: ['low', 'high', 'xhigh'],
        models: [{ id: 'gpt-5.5' }, { id: 'gpt-6-luna' }],
        drivers: ['batch'],
        defaultDriver: 'batch',
      },
    ]);
  });

  it('serves the shipped config.json: claude goes up to max, codex up to xhigh', () => {
    const catalog = createCatalog(repoConfig);
    assert.deepEqual(catalog.all().map((a) => a.id), ['claude', 'codex']);
    assert.deepEqual(catalog.get('claude')?.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(catalog.get('codex')?.efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.ok(catalog.get('claude')?.models.some((m) => m.id === 'opus'));
    assert.deepEqual(catalog.get('claude')?.drivers, ['batch', 'interactive']);
    assert.deepEqual(catalog.get('codex')?.drivers, ['batch']);
    assert.equal(catalog.get('claude')?.defaultDriver, 'batch');
  });

  it('gets one agent, undefined for an unknown id, and hands out copies', () => {
    const catalog = createCatalog(templates);
    assert.equal(catalog.get('codex')?.label, 'Codex');
    assert.equal(catalog.get('gemini' as never), undefined);
    catalog.get('claude')!.models.push({ id: 'intruder' });
    catalog.all()[0].efforts.length = 0;
    catalog.get('claude')!.drivers.length = 0;
    assert.deepEqual(catalog.get('claude')?.models.map((m) => m.id), ['sonnet', 'opus']);
    assert.deepEqual(catalog.get('claude')?.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(catalog.get('claude')?.drivers, ['batch', 'interactive']);
  });

  describe('settingsFor', () => {
    const catalog = createCatalog(templates);

    it('gives the preferred agent the step model and effort', () => {
      assert.deepEqual(catalog.settingsFor(step({ model: 'opus', effort: 'max' }), 'claude'), { model: 'opus', effort: 'max', driver: 'batch' });
      assert.deepEqual(catalog.settingsFor(step({ agent: 'codex', model: 'gpt-5.5', effort: 'high' }), 'codex'), {
        model: 'gpt-5.5',
        effort: 'high',
        driver: 'batch',
      });
    });

    it('drops the model for a fallback agent but keeps an effort the fallback lists', () => {
      assert.deepEqual(catalog.settingsFor(step({ model: 'opus', effort: 'high' }), 'codex'), { effort: 'high', driver: 'batch' });
      assert.deepEqual(catalog.settingsFor(step({ agent: 'codex', model: 'gpt-5.5', effort: 'low' }), 'claude'), { effort: 'low', driver: 'batch' });
    });

    it('drops an effort the fallback agent does not list', () => {
      assert.deepEqual(catalog.settingsFor(step({ model: 'opus', effort: 'max' }), 'codex'), { driver: 'batch' });
      assert.deepEqual(catalog.settingsFor(step({ effort: 'max' }), 'codex'), { driver: 'batch' });
    });

    it("gives only the serving agent's default driver when the step leaves everything to the defaults", () => {
      assert.deepEqual(catalog.settingsFor(step(), 'claude'), { driver: 'batch' });
      assert.deepEqual(catalog.settingsFor(step({ model: '', effort: undefined }), 'claude'), { driver: 'batch' });
      assert.deepEqual(catalog.settingsFor(step(), 'codex'), { driver: 'batch' });
    });

    it('keeps the step driver when the serving agent offers it, else uses that agent\'s default', () => {
      assert.deepEqual(catalog.settingsFor(step({ driver: 'interactive' }), 'claude'), { driver: 'interactive' });
      assert.deepEqual(catalog.settingsFor(step({ driver: 'batch' }), 'claude'), { driver: 'batch' });
      // Claude out of quota: codex serves an interactive step with its own batch driver.
      assert.deepEqual(catalog.settingsFor(step({ driver: 'interactive', effort: 'high' }), 'codex'), { effort: 'high', driver: 'batch' });
    });

    it('is empty for a script step', () => {
      assert.deepEqual(catalog.settingsFor(step({ kind: 'script', model: 'opus', effort: 'high', driver: 'interactive' }), 'claude'), {});
    });
  });

  it('settings from the catalog render as flags of the agent that serves the step', () => {
    const catalog = createCatalog(templates);
    const registry = createAgentRegistry(templates);
    const planner = step({ model: 'opus', effort: 'max' });
    const implementer = step({ agent: 'codex', model: 'gpt-5.5', effort: 'high' });

    const flags = (s: Step, agent: 'claude' | 'codex') => registry.get(agent).command(inv, catalog.settingsFor(s, agent));
    assert.equal(flags(planner, 'claude'), withClaudeStepEnvironment(`claude -p --model 'opus' --effort max < "${inv.promptFile}"`));
    assert.equal(flags(implementer, 'codex'), `codex exec -m 'gpt-5.5' -c 'model_reasoning_effort="high"' - < "${inv.promptFile}"`);
    // Claude out of quota: codex serves the planner on its default model; it does not list max.
    assert.equal(flags(planner, 'codex'), `codex exec  - < "${inv.promptFile}"`);
    assert.equal(flags(step({ model: 'opus', effort: 'xhigh' }), 'codex'), `codex exec -c 'model_reasoning_effort="xhigh"' - < "${inv.promptFile}"`);
    // Codex out of quota: claude keeps the effort, drops the codex model.
    assert.equal(flags(implementer, 'claude'), withClaudeStepEnvironment(`claude -p --effort high < "${inv.promptFile}"`));
  });
});

describe('claude adapter', () => {
  const bin = fileURLToPath(new URL('../../bin/', import.meta.url));

  /** Renders `template` as the claude command and runs it the way run.sh does: one line of a bash script. */
  function runClaudeTemplate(template: string): { status: number | null; stdout: string; stderr: string } {
    const command = createAgentRegistry(config(template, 'codex')).get('claude').command(inv, {});
    return spawnSync('bash', ['-c', `${command}\necho "exit=$?"`], { encoding: 'utf8' });
  }

  it('puts the shipped bin/ on PATH and hands the server node to the wrapper', () => {
    const res = runClaudeTemplate(`command -v claude-step; echo "$CLAUDE_STEP_NODE"`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.split('\n').slice(0, 3), [path.join(bin, 'claude-step'), process.execPath, 'exit=0']);
    assert.equal(statSync(path.join(bin, 'claude-step')).mode & 0o100, 0o100, 'the wrapper is executable');
    assert.ok(statSync(path.join(bin, 'claude-stop-hook.mjs')).isFile());
  });

  it('runs grouped, subshell and conditional templates', () => {
    for (const template of [
      `{ command -v claude-step; }`,
      `(command -v claude-step)`,
      `if true; then command -v claude-step; fi`,
      `command -v claude-step # trailing comment`,
    ]) {
      const res = runClaudeTemplate(template);
      assert.equal(res.stderr, '', template);
      assert.deepEqual(res.stdout.split('\n').slice(0, 2), [path.join(bin, 'claude-step'), 'exit=0'], template);
    }
  });

  it('finds the wrapper after earlier commands in a compound template', () => {
    const res = runClaudeTemplate(`true && command -v claude-step; echo "$CLAUDE_STEP_NODE" | cat`);
    assert.equal(res.stderr, '');
    assert.deepEqual(res.stdout.split('\n').slice(0, 3), [path.join(bin, 'claude-step'), process.execPath, 'exit=0']);
  });

  it('keeps the exit status of the template and does not leak its environment', () => {
    assert.match(runClaudeTemplate('false').stdout, /^exit=1$/m);
    assert.match(runClaudeTemplate('exit 7').stdout, /^exit=7$/m);
    const res = spawnSync('bash', ['-c', `${createAgentRegistry(config('true', 'codex')).get('claude').command(inv, {})}\necho "[$CLAUDE_STEP_NODE]"`], { encoding: 'utf8', env: { ...process.env, CLAUDE_STEP_NODE: '' } });
    assert.equal(res.stdout, '[]\n');
  });

  it('starts claude outside any Claude Code session the server was launched from, keeping user settings', () => {
    const parentSession = {
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
      CLAUDE_CODE_SESSION_ID: 'parent',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ATTENDED: '0',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/parent.sock',
      CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
      CLAUDE_CODE_EXECPATH: '/parent/claude',
      CLAUDE_PID: '1',
      CLAUDE_EFFORT: 'medium',
      AI_AGENT: 'claude-code_agent',
    };
    const command = createAgentRegistry(config('env', 'codex')).get('claude').command(inv, {});
    const res = spawnSync('bash', ['-c', command], {
      encoding: 'utf8',
      env: { ...process.env, ...parentSession, CLAUDE_CONFIG_DIR: '/kept/config', ANTHROPIC_BASE_URL: 'https://kept.example' },
    });
    assert.equal(res.status, 0, res.stderr);
    for (const name of Object.keys(parentSession)) assert.doesNotMatch(res.stdout, new RegExp(`^${name}=`, 'm'), name);
    assert.match(res.stdout, /^CLAUDE_CONFIG_DIR=\/kept\/config$/m);
    assert.match(res.stdout, /^ANTHROPIC_BASE_URL=https:\/\/kept\.example$/m);
  });

  it('reads the session from the file the Stop hook wrote, before looking at the log', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    await writeFile(path.join(path.dirname(inv.lastMessageFile), 'session'), 'from-hook\n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readSession(inv), 'from-hook');
  });

  it('reads the session from a stream-json log: the last init or result event', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    await writeFile(path.join(path.dirname(inv.lastMessageFile), 'session'), ' \n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readSession(inv), 'sess-1');

    const resumed = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'first' }),
      JSON.stringify({ type: 'assistant', message: { content: [] }, session_id: 'not-this-one' }),
      JSON.stringify({ type: 'result', result: 'ok', session_id: 'second' }),
      JSON.stringify({ type: 'user', session_id: 'nor-this' }),
      '',
    ].join('\n');
    assert.equal(extractClaudeSession(resumed), 'second');
  });

  it('has no session when neither the file nor the log names one', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    assert.equal(await claude.readSession(inv), undefined);
    await writeFile(inv.logFile, 'claude-step: interactive claude in tmux pane %3\n{"type":"result","result":"x"}\n');
    assert.equal(await claude.readSession(inv), undefined);
  });

  it('reads the last-message file the Stop hook wrote before looking at the log', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    await writeFile(inv.lastMessageFile, 'FOUND\nOUTCOME: ok\n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readLastMessage(inv), 'FOUND\nOUTCOME: ok');
  });

  it('falls back to the log when the last-message file is blank', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    await writeFile(inv.lastMessageFile, ' \n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readLastMessage(inv), 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}');
  });

  it('reads the final top-level text from a session transcript, skipping subagent (sidechain) lines', async () => {
    const transcript = [
      'claude-step: interactive claude in tmux pane %3; the transcript is appended here when claude exits',
      JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'Plan it.' } }),
      JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking around.' }] } }),
      JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Task', input: {} }] } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent report' }] } }),
      JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Plan saved.\nOUTCOME: ok' }] } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'late subagent text' }] } }),
      '',
    ].join('\n');
    assert.equal(extractClaudeResult(transcript), 'Plan saved.\nOUTCOME: ok');

    await writeFile(inv.logFile, transcript);
    assert.equal(await createAgentRegistry(repoConfig).get('claude').readLastMessage(inv), 'Plan saved.\nOUTCOME: ok');
  });

  it('extracts the result of the last result event, skipping noise and a partial trailing line', async () => {
    const expected = 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}';
    assert.equal(extractClaudeResult(CLAUDE_LOG), expected);

    await writeFile(inv.logFile, CLAUDE_LOG);
    const claude = createAgentRegistry(repoConfig).get('claude');
    assert.equal(await claude.readLastMessage(inv), expected);
  });

  it('uses the last result event when there are several, and tolerates CRLF', () => {
    const log = [
      JSON.stringify({ type: 'result', subtype: 'success', result: 'first' }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'second' }),
      '',
    ].join('\r\n');
    assert.equal(extractClaudeResult(log), 'second');
  });

  it('falls back to the last top-level assistant text when there is no usable result event', () => {
    const killed = CLAUDE_LOG.split('\n').filter((l) => !l.startsWith('{"type":"result"')).join('\n');
    assert.equal(extractClaudeResult(killed), 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}');

    const errored = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Partial work.' }] }, parent_tool_use_id: null }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'subagent chatter' }] }, parent_tool_use_id: 'toolu_9' }),
      JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 50 }),
    ].join('\n');
    assert.equal(extractClaudeResult(errored), 'Partial work.');
  });

  it('returns undefined for a missing, empty or message-less log', async () => {
    const claude = createAgentRegistry(repoConfig).get('claude');
    assert.equal(await claude.readLastMessage(inv), undefined);
    await writeFile(inv.logFile, '');
    assert.equal(await claude.readLastMessage(inv), undefined);
    assert.equal(extractClaudeResult('Error: not logged in\n{"type":"system","subtype":"init"}\n{"type":"res'), undefined);
  });
});

describe('codex adapter', () => {
  it('reads the last message file written by `codex exec -o`', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    await writeFile(inv.lastMessageFile, 'Done.\nOUTCOME: approved\n');
    await writeFile(inv.logFile, 'lots of codex output that is not the message');
    assert.equal(await codex.readLastMessage(inv), 'Done.\nOUTCOME: approved');
  });

  it('returns undefined when the last message file is missing or empty', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    await writeFile(inv.logFile, 'codex crashed');
    assert.equal(await codex.readLastMessage(inv), undefined);
    await writeFile(inv.lastMessageFile, '  \n');
    assert.equal(await codex.readLastMessage(inv), undefined);
  });
});

describe('codex adapter sessions', () => {
  it('reads the thread id of the thread.started event in `codex exec --json` output', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    await writeFile(
      inv.logFile,
      [
        'Reading prompt from stdin...',
        JSON.stringify({ type: 'thread.started', thread_id: '01a15ea2-7c3e-4b5d' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }),
        '{"type":"turn.compl',
      ].join('\n'),
    );
    assert.equal(await codex.readSession(inv), '01a15ea2-7c3e-4b5d');
  });

  it('has no session for plain-text output or a missing log', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    assert.equal(await codex.readSession(inv), undefined);
    await writeFile(inv.logFile, 'codex\nthread.started thread_id: x\n{"type":"thread.started"}\n');
    assert.equal(await codex.readSession(inv), undefined);
  });
});

describe('codex capacity failures', () => {
  const message = 'Selected model is at capacity. Please try a different model.';
  const failed = JSON.stringify({ type: 'turn.failed', error: { message } });

  it('reads the observed terminal capacity error from the step log', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    await writeFile(inv.logFile, `noise\n${JSON.stringify({ type: 'error', message })}\n${failed}\n`);
    assert.deepEqual(await codex.readFailure?.(inv), { kind: 'capacity', message });
  });

  it('accepts a structured server_overloaded code when the CLI includes one', () => {
    assert.deepEqual(extractCodexFailure(JSON.stringify({
      type: 'turn.failed', error: { codex_error_info: 'server_overloaded', message: 'Try later.' },
    })), { kind: 'capacity', message: 'Try later.' });
  });

  it('ignores warnings, tool output, ordinary failures and incomplete JSON', () => {
    for (const log of [
      message,
      JSON.stringify({ type: 'error', message }),
      JSON.stringify({ type: 'item.completed', item: { type: 'error', message } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: failed, exit_code: 1 } }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Rate limit exceeded' } }),
      JSON.stringify({ type: 'turn.failed', error: { message: `Test fixture: ${message}` } }),
      'null\n42\n[]\n{"type":"turn.failed"}\n{"type":"turn.fa',
    ]) assert.equal(extractCodexFailure(log), undefined, log);
  });

  it('uses the latest turn result, not an earlier capacity failure', () => {
    for (const event of [
      { type: 'turn.completed' },
      { type: 'turn.started' },
      { type: 'turn.failed', error: { message: 'Authentication failed' } },
    ]) assert.equal(extractCodexFailure(`${failed}\n${JSON.stringify(event)}`), undefined);
  });

  it('returns undefined for a missing or empty log', async () => {
    const codex = createAgentRegistry(repoConfig).get('codex');
    assert.equal(await codex.readFailure?.(inv), undefined);
    await writeFile(inv.logFile, '');
    assert.equal(await codex.readFailure?.(inv), undefined);
  });
});

describe('script runner', () => {
  it('writes an executable script.sh next to the prompt file and returns a tee command', async () => {
    const runner = createScriptRunner();
    const cmd = await runner.command(inv, 'echo hello');
    const scriptPath = path.join(path.dirname(inv.promptFile), 'script.sh');
    assert.equal(cmd, `bash "${scriptPath}" 2>&1 | tee "${inv.logFile}"`);
    assert.equal(await readFile(scriptPath, 'utf8'), 'echo hello\n');
    assert.equal(statSync(scriptPath).mode & 0o777, 0o755);
  });

  it('overwrites an existing script and keeps it executable', async () => {
    const runner = createScriptRunner();
    const scriptPath = path.join(path.dirname(inv.promptFile), 'script.sh');
    await writeFile(scriptPath, 'old', { mode: 0o600 });
    await runner.command(inv, 'echo new\r\necho line2\n');
    assert.equal(await readFile(scriptPath, 'utf8'), 'echo new\necho line2\n');
    assert.equal(statSync(scriptPath).mode & 0o777, 0o755);
  });

  it('runs the script, tees stdout+stderr to the log and keeps its exit code (with pipefail)', async () => {
    const runner = createScriptRunner();
    await mkdir(inv.cwd, { recursive: true });
    const cmd = await runner.command(
      inv,
      'echo "out in $(basename "$PWD")"\necho "err" >&2\necho "OUTCOME: retry"\nexit 3',
    );
    const res = spawnSync('bash', ['-c', `set -o pipefail\n${cmd}`], { cwd: inv.cwd, encoding: 'utf8' });
    assert.equal(res.status, 3);
    assert.equal(await readFile(inv.logFile, 'utf8'), 'out in repo\nerr\nOUTCOME: retry\n');
    assert.equal(await runner.readLastMessage(inv), 'out in repo\nerr\nOUTCOME: retry');
  });

  it('quotes paths containing shell-special characters', async () => {
    const runner = createScriptRunner();
    const weird = path.join(tmp, 'we"ird $dir `x`');
    const weirdInv = { ...inv, promptFile: path.join(weird, 'prompt.md'), logFile: path.join(weird, 'log.txt') };
    const cmd = await runner.command(weirdInv, 'echo ok');
    const res = spawnSync('bash', ['-c', `set -o pipefail\n${cmd}`], { cwd: tmp, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await runner.readLastMessage(weirdInv), 'ok');
  });

  it('readLastMessage returns undefined when no log exists', async () => {
    assert.equal(await createScriptRunner().readLastMessage(inv), undefined);
  });
});
