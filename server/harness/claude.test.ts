import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Runner } from '../../shared/broker';
import type { AgentInvocation } from '../interfaces';
import { CLAUDE_ACCOUNT_VARIABLES, extractClaudeResult, extractClaudeSession, extractClaudeTokenUsage, PARENT_SESSION_VARIABLES } from './claude';
import { createHarnessAdapters } from './index';

let tmp: string;
let inv: AgentInvocation;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-harness-claude-'));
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

const claude = createHarnessAdapters().get('claude');

/** A claude runner whose run template is `run`. No model args unless given, so any template works. */
function runner(run: string, extra: Partial<Runner> = {}): Runner {
  return {
    assignmentId: 'asg-1',
    key: 'run-1/0',
    harness: 'claude',
    kind: 'claude',
    account: 'claude-work',
    model: 'opus',
    harnessModel: 'opus',
    driver: 'batch',
    env: {},
    command: { run },
    modelArgs: '',
    reason: 'preferred',
    assignedAt: '2026-11-02T10:00:00.000Z',
    ...extra,
  };
}

/** Renders `template` as the claude command and runs it the way run.sh does: lines of a bash script. */
function runClaudeTemplate(template: string, env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  return spawnSync('bash', ['-c', `${claude.command(inv, runner(template))}\necho "exit=$?"`], { encoding: 'utf8', env });
}

/** The line that clears every inherited login and credential override. */
const UNSET_LOGIN = `unset ${CLAUDE_ACCOUNT_VARIABLES.join(' ')}`;

/** Variables of a Claude Code session the server could have been started from. */
const PARENT_SESSION = {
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

describe('claude subshell', () => {
  const bin = fileURLToPath(new URL('../../bin/', import.meta.url));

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
    const command = claude.command(inv, runner('true', { env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' } }));
    const res = spawnSync('bash', ['-c', `${command}\necho "[$CLAUDE_STEP_NODE][$CLAUDE_CONFIG_DIR]"`], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_STEP_NODE: '', CLAUDE_CONFIG_DIR: '' },
    });
    assert.equal(res.stdout, '[][]\n');
  });

  it("a claude runner on the personal login keeps CLAUDE_CONFIG_DIR while the parent session's variables are removed", () => {
    assert.ok(!PARENT_SESSION_VARIABLES.includes('CLAUDE_CONFIG_DIR'), 'the login is never unset');
    const personal = runner('env', { account: 'claude-personal', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' } });
    const res = spawnSync('bash', ['-c', claude.command(inv, personal)], {
      encoding: 'utf8',
      env: { ...process.env, ...PARENT_SESSION, CLAUDE_CONFIG_DIR: '/server/own/config', ANTHROPIC_BASE_URL: 'https://kept.example' },
    });
    assert.equal(res.status, 0, res.stderr);
    for (const name of Object.keys(PARENT_SESSION)) assert.doesNotMatch(res.stdout, new RegExp(`^${name}=`, 'm'), name);
    assert.match(res.stdout, /^CLAUDE_CONFIG_DIR=\/Users\/me\/\.claude-personal$/m);
    assert.match(res.stdout, /^ANTHROPIC_BASE_URL=https:\/\/kept\.example$/m);
  });

  it('starts claude outside any Claude Code session the server was launched from, keeping user settings', () => {
    const res = spawnSync('bash', ['-c', claude.command(inv, runner('env'))], {
      encoding: 'utf8',
      env: { ...process.env, ...PARENT_SESSION, ANTHROPIC_BASE_URL: 'https://kept.example' },
    });
    assert.equal(res.status, 0, res.stderr);
    for (const name of Object.keys(PARENT_SESSION)) assert.doesNotMatch(res.stdout, new RegExp(`^${name}=`, 'm'), name);
    assert.match(res.stdout, /^ANTHROPIC_BASE_URL=https:\/\/kept\.example$/m);
  });

  it('a runner never inherits credential overrides from the shell that started rails', () => {
    const credentials = { ANTHROPIC_API_KEY: 'sk-work', ANTHROPIC_AUTH_TOKEN: 'work-token', CLAUDE_CODE_OAUTH_TOKEN: 'work-oauth' };
    for (const name of Object.keys(credentials)) assert.ok(CLAUDE_ACCOUNT_VARIABLES.includes(name), name);
    const personal = runner('env', { account: 'claude-personal', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' } });
    for (const command of [claude.command(inv, personal), claude.resumeCommand(inv, { ...personal, command: { run: 'env', resume: 'env # {session}' } }, 'sess-1')!]) {
      const res = spawnSync('bash', ['-c', command], {
        encoding: 'utf8',
        env: { ...process.env, ...credentials, CLAUDE_CONFIG_DIR: '/Users/me/.claude-work', ANTHROPIC_BASE_URL: 'https://kept.example' },
      });
      assert.equal(res.status, 0, res.stderr);
      for (const name of Object.keys(credentials)) assert.doesNotMatch(res.stdout, new RegExp(`^${name}=`, 'm'), name);
      assert.match(res.stdout, /^CLAUDE_CONFIG_DIR=\/Users\/me\/\.claude-personal$/m, 'the login is the runner\'s');
      assert.match(res.stdout, /^ANTHROPIC_BASE_URL=https:\/\/kept\.example$/m, 'other settings stay');
    }
  });

  it("a work runner never inherits the personal login's config dir", () => {
    const work = runner('env', { account: 'claude-work', env: {} });
    const lines = claude.command(inv, work).split('\n');
    const unset = lines.indexOf(UNSET_LOGIN);
    assert.ok(unset > 0, 'the subshell clears the login it was started with');
    assert.ok(unset < lines.indexOf("env"), 'before the command');
    assert.equal(lines.filter((l) => l.startsWith('export ') && l.includes('CLAUDE_CONFIG_DIR')).length, 0, 'an empty env exports no login');

    // rails started from a `claude-personal` session: the work step still runs on the default login.
    const res = spawnSync('bash', ['-c', `${claude.command(inv, work)}\necho "after=[$CLAUDE_CONFIG_DIR]"`], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /^CLAUDE_CONFIG_DIR=/m);
    assert.match(res.stdout, /^after=\[\/Users\/me\/\.claude-personal\]$/m, 'the rest of run.sh is not touched');
  });

  it('a personal runner sets its config dir after the unset', () => {
    const personal = runner('env', { account: 'claude-personal', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' } });
    const lines = claude.command(inv, personal).split('\n');
    const unset = lines.indexOf(UNSET_LOGIN);
    const exported = lines.indexOf("export CLAUDE_CONFIG_DIR='/Users/me/.claude-personal'");
    assert.ok(unset > 0 && exported > unset, `unset at ${unset}, export at ${exported}`);
    assert.ok(exported < lines.indexOf('env'), 'before the command');

    const res = spawnSync('bash', ['-c', claude.command(inv, personal)], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: '/Users/me/.claude-work-elsewhere' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^CLAUDE_CONFIG_DIR=\/Users\/me\/\.claude-personal$/m);
  });
});

describe('claude readers', () => {
  it('reads the session from the file the Stop hook wrote, before looking at the log', async () => {
    await writeFile(path.join(path.dirname(inv.lastMessageFile), 'session'), 'from-hook\n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readSession(inv), 'from-hook');
  });

  it('reads the session from a stream-json log: the last init or result event', async () => {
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
    assert.equal(await claude.readSession(inv), undefined);
    await writeFile(inv.logFile, 'claude-step: interactive claude in tmux pane %3\n{"type":"result","result":"x"}\n');
    assert.equal(await claude.readSession(inv), undefined);
  });

  it('reads the last-message file the Stop hook wrote before looking at the log', async () => {
    await writeFile(inv.lastMessageFile, 'FOUND\nOUTCOME: ok\n');
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.equal(await claude.readLastMessage(inv), 'FOUND\nOUTCOME: ok');
  });

  it('falls back to the log when the last-message file is blank', async () => {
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
    assert.equal(await claude.readLastMessage(inv), 'Plan saved.\nOUTCOME: ok');
  });

  it('extracts the result of the last result event, skipping noise and a partial trailing line', async () => {
    const expected = 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}';
    assert.equal(extractClaudeResult(CLAUDE_LOG), expected);

    await writeFile(inv.logFile, CLAUDE_LOG);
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
    assert.equal(await claude.readLastMessage(inv), undefined);
    await writeFile(inv.logFile, '');
    assert.equal(await claude.readLastMessage(inv), undefined);
    assert.equal(extractClaudeResult('Error: not logged in\n{"type":"system","subtype":"init"}\n{"type":"res'), undefined);
  });
});

describe('claude token usage', () => {
  it('the claude token usage is read from the last result event; a log without one reads as unknown', async () => {
    await writeFile(inv.logFile, CLAUDE_LOG);
    assert.deepEqual(await claude.readSessionTokens?.(inv), { input: 40, output: 35 });

    // Cache reads and writes are counted apart from input_tokens; input is all three, cached the reads.
    const resumed = [
      JSON.stringify({ type: 'result', result: 'first', usage: { input_tokens: 1, output_tokens: 2 } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'more' }], usage: { input_tokens: 999, output_tokens: 999 } } }),
      JSON.stringify({
        type: 'result',
        result: 'second',
        usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 250, server_tool_use: { web_search_requests: 0 } },
      }),
      '{"type":"res',
    ].join('\n');
    assert.deepEqual(extractClaudeTokenUsage(resumed), { input: 4312, output: 250, cached: 4000 });

    // Killed before the result event, an interactive step's transcript, a result without usage, no log.
    const killed = CLAUDE_LOG.split('\n').filter((l) => !l.startsWith('{"type":"result"')).join('\n');
    const transcript = JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 5, output_tokens: 6 } } });
    for (const log of [killed, transcript, JSON.stringify({ type: 'result', result: 'x' }), JSON.stringify({ type: 'result', usage: { input_tokens: 'many', output_tokens: 1 } }), '']) {
      assert.equal(extractClaudeTokenUsage(log), undefined, log);
    }
    await writeFile(inv.logFile, killed);
    assert.equal(await claude.readSessionTokens?.(inv), undefined);
    await rm(inv.logFile);
    assert.equal(await claude.readSessionTokens?.(inv), undefined);
  });
});
