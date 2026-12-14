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
import { CLAUDE_ACCOUNT_VARIABLES, extractClaudeFailure, extractClaudeResult, extractClaudeSession, extractClaudeSessionTokens, PARENT_SESSION_VARIABLES } from './claude';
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

/** CLAUDE_LOG of a `claude -p` killed before its result event. */
const KILLED_LOG = CLAUDE_LOG.split('\n').filter((l) => !l.startsWith('{"type":"result"')).join('\n');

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
    assert.equal(extractClaudeResult(KILLED_LOG), 'All tests pass.\nOUTCOME: approved\nVARS: {"branch":"feat/x"}');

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

describe('claude session tokens', () => {
  const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n');

  // Cut from a real `claude -p` log (claude 2.1.317): a planner on fable with four background subagents on
  // opus. Each wake of the main loop ends in a `result` event; `usage` is that turn of the main loop alone,
  // `modelUsage` the whole session so far, every model; the later delta field is empty.
  const SUBAGENTS_SESSION = 'edb0d4ec-a7f1-4954-84c1-9e54c89f8de1';
  const SUBAGENTS_MODEL_USAGE = {
    'claude-fable-5-1': { inputTokens: 788, outputTokens: 84550, cacheReadInputTokens: 7111372, cacheCreationInputTokens: 349192, thinkingTokens: 36849 },
    'claude-opus-5-5': { inputTokens: 492, outputTokens: 177286, cacheReadInputTokens: 29697970, cacheCreationInputTokens: 719354, thinkingTokens: 44310 },
  };
  const SUBAGENTS_LOG = lines(
    { type: 'system', subtype: 'init', session_id: SUBAGENTS_SESSION, model: 'claude-fable-5-1' },
    {
      type: 'result', subtype: 'success', session_id: SUBAGENTS_SESSION, result: 'Plan ready.',
      usage: { input_tokens: 482, cache_creation_input_tokens: 213589, cache_read_input_tokens: 2676876, output_tokens: 34763 },
      modelUsage: SUBAGENTS_MODEL_USAGE, model_usage_since_last_result: SUBAGENTS_MODEL_USAGE,
    },
    {
      type: 'result', subtype: 'success', session_id: SUBAGENTS_SESSION, result: 'Plan ready.',
      usage: { input_tokens: 166, cache_creation_input_tokens: 61986, cache_read_input_tokens: 2295637, output_tokens: 43066 },
      modelUsage: SUBAGENTS_MODEL_USAGE, model_usage_since_last_result: {},
    },
  );

  // Cut from a real interactive step: the claude-step line, then the session transcript claude-step
  // appended. Each content block of a message is its own record, with the message's usage repeated.
  const TRANSCRIPT_SESSION = 'd49e6903-dd5f-4d5e-b46c-11ec1a635437';
  const transcriptMessage = (id: string, blocks: string[], usage: Record<string, number>) =>
    blocks.map((type) => ({
      parentUuid: 'p', isSidechain: false, type: 'assistant', sessionId: TRANSCRIPT_SESSION,
      message: { id, model: 'claude-fable-5-1', role: 'assistant', content: [{ type }], usage },
    }));
  const TRANSCRIPT_LOG = [
    'claude-step: interactive claude in tmux pane %224; the transcript is appended here when claude exits',
    lines(
      { type: 'last-prompt', leafUuid: 'l', sessionId: TRANSCRIPT_SESSION },
      { parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: 'The task.' } },
      ...transcriptMessage('msg_011CgF2Bi27VhDrrSU8EX4jV', ['thinking', 'text', 'tool_use'], { input_tokens: 2, cache_creation_input_tokens: 60706, cache_read_input_tokens: 31518, output_tokens: 308 }),
      { parentUuid: 'p', isSidechain: false, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
      ...transcriptMessage('msg_011CgF2C9Z23138vYzBjeWBP', ['tool_use'], { input_tokens: 32, cache_creation_input_tokens: 2871, cache_read_input_tokens: 92224, output_tokens: 161 }),
      { type: 'api-request', sessionId: TRANSCRIPT_SESSION, params: { model: 'claude-fable-5-1' } },
      ...transcriptMessage('msg_011CgF3De8dU5NurVjqQC6KE', ['thinking', 'text'], { input_tokens: 32, cache_creation_input_tokens: 727, cache_read_input_tokens: 323034, output_tokens: 968 }),
      { type: 'ai-title', aiTitle: 'A title', sessionId: TRANSCRIPT_SESSION },
    ),
  ].join('\n');

  // Cut from a real limit crash: one synthetic zero record and a zero result, no model.
  const CRASH_SESSION = 'a366c85e-f43b-4c7b-a3a2-dbf7b9a6f487';
  const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const LIMIT_CRASH_LOG = lines(
    { type: 'system', subtype: 'init', session_id: CRASH_SESSION, model: 'claude-opus-5-5' },
    {
      type: 'assistant', error: 'rate_limit', is_api_error_message: true, parent_tool_use_id: null, session_id: CRASH_SESSION,
      message: { id: 'a4c02b3e-0b5a-49bd-b33a-13ca3c920985', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit" }], usage: zero },
    },
    { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, session_id: CRASH_SESSION, result: "You've hit your weekly limit", usage: zero, modelUsage: {} },
  );

  it("a batch log counts the last result's modelUsage over all models: subagents are in, cache reads and writes are in input and apart", async () => {
    await writeFile(inv.logFile, SUBAGENTS_LOG);
    assert.deepEqual(await claude.readSessionTokens?.(inv), {
      input: 788 + 7111372 + 349192 + 492 + 29697970 + 719354,
      output: 84550 + 177286,
      cached: 7111372 + 29697970,
      cacheWrite: 349192 + 719354,
    });
    // The session grows from one result to the next: the last one has it all.
    const growing = lines({ type: 'result', modelUsage: { opus: { inputTokens: 1, outputTokens: 2 } } }, { type: 'result', modelUsage: { opus: { inputTokens: 5, outputTokens: 7 } } });
    assert.deepEqual(extractClaudeSessionTokens(growing), { input: 5, output: 7 });
  });

  it('a batch log without modelUsage falls back to the last result.usage', () => {
    assert.deepEqual(extractClaudeSessionTokens(CLAUDE_LOG), { input: 40, output: 35 });
    const older = lines(
      { type: 'result', result: 'first', usage: { input_tokens: 1, output_tokens: 2 } },
      { type: 'result', result: 'second', usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 250, server_tool_use: { web_search_requests: 0 } } },
    );
    assert.deepEqual(extractClaudeSessionTokens(`${older}\n{"type":"res`), { input: 4312, output: 250, cached: 4000, cacheWrite: 300 });
  });

  it('an interactive log counts each message.id once across its thinking, text and tool_use records', async () => {
    await writeFile(inv.logFile, TRANSCRIPT_LOG);
    assert.deepEqual(await claude.readSessionTokens?.(inv), {
      input: 2 + 31518 + 60706 + (32 + 92224 + 2871) + (32 + 323034 + 727),
      output: 308 + 161 + 968,
      cached: 31518 + 92224 + 323034,
      cacheWrite: 60706 + 2871 + 727,
    });
  });

  it('a limit crash, a killed batch log, a result without usable counts and a missing log have no counts', async () => {
    // A killed `claude -p` has no result; its stream-json assistant events carry placeholder output counts.
    for (const log of [
      LIMIT_CRASH_LOG,
      lines(...transcriptMessage('a4c02b3e', ['text'], zero)),
      KILLED_LOG,
      lines({ type: 'result', result: 'x' }),
      lines({ type: 'result', usage: { input_tokens: 'many', output_tokens: 1 } }),
      lines({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { opus: { inputTokens: -1, outputTokens: 1 } } }),
      '',
    ]) {
      assert.equal(extractClaudeSessionTokens(log), undefined, log);
    }
    await writeFile(inv.logFile, LIMIT_CRASH_LOG);
    assert.equal(await claude.readSessionTokens?.(inv), undefined);
    await rm(inv.logFile);
    assert.equal(await claude.readSessionTokens?.(inv), undefined);
  });
});

describe('claude usage limits (unit 3)', () => {
  const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n');
  const FIVE_HOUR = "You've hit your 5-hour limit · resets 12:30am (Asia/Yerevan)";
  const RESET = '2026-12-14T20:30:00.000Z';

  const rejected = (session: string, resetsAt: unknown = 1797280200, extra: Record<string, unknown> = {}) => ({
    type: 'rate_limit_event', session_id: session, rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', ...extra },
  });
  const limitResult = (session: string, extra: Record<string, unknown> = {}) => ({
    type: 'result', subtype: 'success', terminal_reason: 'api_error', is_error: true, api_error_status: 429,
    api_error_type: 'rate_limit_error', api_error: 'usage_limit_reached', result: FIVE_HOUR, session_id: session,
    modelUsage: { 'claude-opus-5-5': { inputTokens: 40, outputTokens: 900, cacheReadInputTokens: 5000, cacheCreationInputTokens: 60 } },
    ...extra,
  });
  const incident = (session: string, model: string) => lines(
    { type: 'system', subtype: 'init', session_id: session, model },
    { type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'Working.\nVARS: {"half":"done"}' }] } },
    { type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    rejected(session),
    { type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'text', text: FIVE_HOUR }] } },
    limitResult(session),
  );

  it('U3.1, Q2.D: both incidents read as a usage limit with the numeric reset in UTC, the same on every read', async () => {
    for (const [session, model] of [['settle-design-0001', 'claude-fable-5-2'], ['review-0002', 'claude-opus-5-5']]) {
      const log = incident(session, model);
      assert.deepEqual(extractClaudeFailure(log), { kind: 'usage_limit', message: FIVE_HOUR, resetAt: RESET });
      await writeFile(inv.logFile, log);
      assert.deepEqual(await claude.readFailure!(inv), { kind: 'usage_limit', message: FIVE_HOUR, resetAt: RESET });
      assert.deepEqual(await claude.readFailure!(inv), await claude.readFailure!(inv), 'a replay gives the same instant');
      assert.equal(await claude.readSession(inv), session);
      assert.deepEqual(extractClaudeSessionTokens(log), { input: 5100, output: 900, cached: 5000, cacheWrite: 60 }, 'the session tokens still read');
    }
  });

  it('U3.1: a weekly limit and a 429 rate_limit_error without the usage_limit_reached name also count', () => {
    const weekly = "You've hit your weekly limit · resets Oct 15 at 7pm (Asia/Yerevan)";
    const week = lines(
      { type: 'user', session_id: 's' },
      rejected('s', 1792076400, { rateLimitType: 'seven_day' }),
      limitResult('s', { result: weekly }),
    );
    assert.deepEqual(extractClaudeFailure(week), { kind: 'usage_limit', message: weekly, resetAt: '2026-10-15T15:00:00.000Z' });
    const unnamed = lines(rejected('s'), limitResult('s', { api_error: undefined }));
    assert.deepEqual(extractClaudeFailure(unnamed), { kind: 'usage_limit', message: FIVE_HOUR, resetAt: RESET });
    const named = lines(limitResult('s', { api_error_status: undefined, api_error_type: undefined, result: '' }));
    assert.deepEqual(extractClaudeFailure(named), { kind: 'usage_limit', message: 'Claude usage limit reached' }, 'no text: a plain message');
  });

  it('U3.1, Q2.T: a missing or bad reset leaves the reset out; the limit still counts, and its local time text is never read', () => {
    assert.deepEqual(extractClaudeFailure(lines(limitResult('s'))), { kind: 'usage_limit', message: FIVE_HOUR });
    for (const bad of ['1797280200', -5, 0, 1e20, null, true]) {
      assert.deepEqual(extractClaudeFailure(lines(rejected('s', bad), limitResult('s'))), { kind: 'usage_limit', message: FIVE_HOUR }, JSON.stringify(bad));
    }
    const allowed = { type: 'rate_limit_event', session_id: 's', rate_limit_info: { status: 'allowed_warning', resetsAt: 1797280200 } };
    assert.deepEqual(extractClaudeFailure(lines(allowed, limitResult('s'))), { kind: 'usage_limit', message: FIVE_HOUR }, 'only a rejected event names the reset');
    const otherSession = lines(rejected('other'), limitResult('s'));
    assert.deepEqual(extractClaudeFailure(otherSession), { kind: 'usage_limit', message: FIVE_HOUR }, "another session's event is not this limit's reset");
    const earlierTurn = lines(rejected('s'), { type: 'result', is_error: false, result: 'ok', session_id: 's' }, limitResult('s'));
    assert.deepEqual(extractClaudeFailure(earlierTurn), { kind: 'usage_limit', message: FIVE_HOUR }, "an earlier turn's event is not this limit's reset");
    const unnamedSession = lines({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797280200 } }, limitResult('s'));
    assert.deepEqual(extractClaudeFailure(unnamedSession), { kind: 'usage_limit', message: FIVE_HOUR, resetAt: RESET }, 'an event that names no session pairs with its turn');
  });

  it("Q2.L: a subagent's events never decide the limit or its reset", () => {
    const done = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's' };
    assert.equal(extractClaudeFailure(lines(done, limitResult('s', { parent_tool_use_id: 'toolu_1' }))), undefined, "a subagent's limit after the main loop's success");
    assert.equal(extractClaudeFailure(lines(done, limitResult('s', { isSidechain: true }))), undefined, "a sidechain's limit after the main loop's success");
    const subagentReset = { ...rejected('s', 1797290000), parent_tool_use_id: 'toolu_1' };
    assert.deepEqual(
      extractClaudeFailure(lines(rejected('s'), subagentReset, limitResult('s'))),
      { kind: 'usage_limit', message: FIVE_HOUR, resetAt: RESET },
      "a subagent's later rejected event is not the main loop's reset",
    );
  });

  it('Q2.L, Q2.S: success, other errors, auth, tool text, superseded turns, transcripts and malformed logs are no usage limit', async () => {
    const cases: Record<string, string> = {
      'a success after a rejected warning': lines(rejected('s'), { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's' }),
      'another error with a rejected event': lines(rejected('s'), { type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's' }),
      'a limit name without is_error': lines(limitResult('s', { is_error: false })),
      '429 of another type': lines(limitResult('s', { api_error: undefined, api_error_type: 'overloaded_error' })),
      'rate_limit_error that is not 429': lines(limitResult('s', { api_error: undefined, api_error_status: 500 })),
      'an auth failure': lines({ type: 'result', is_error: true, api_error_status: 401, api_error_type: 'authentication_error', result: 'Invalid API key', session_id: 's' }),
      'a superseded limit: a later result succeeded': lines(rejected('s'), limitResult('s'), { type: 'user', session_id: 's' }, { type: 'result', is_error: false, result: 'resumed fine', session_id: 's' }),
      'a superseded limit: a later turn began': lines(rejected('s'), limitResult('s'), { type: 'user', session_id: 's' }, { type: 'assistant', session_id: 's', message: { content: [] } }),
      'a superseded limit: a later assistant event': lines(rejected('s'), limitResult('s'), { type: 'assistant', session_id: 's', message: { content: [] } }),
      'limit words in tool output and assistant text': lines(
        { type: 'user', message: { content: [{ type: 'tool_result', content: '{"type":"result","is_error":true,"api_error":"usage_limit_reached"}' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'api_error_status 429 rate_limit_error usage_limit_reached' }] } },
        { type: 'result', is_error: false, result: 'done' },
      ),
      'a transcript with no result': lines(
        { type: 'user', isSidechain: false, message: { role: 'user', content: 'Go.' } },
        { type: 'assistant', isSidechain: false, message: { content: [{ type: 'text', text: FIVE_HOUR }] } },
      ),
      'malformed lines': `Error: not logged in\n{"type":"result","is_error":true,"api_error":"usage_limit_reach\nnot json`,
      'an empty log': '',
    };
    for (const [name, log] of Object.entries(cases)) assert.equal(extractClaudeFailure(log), undefined, name);
    assert.equal(await claude.readFailure!(inv), undefined, 'a missing log is no failure');
  });
});
