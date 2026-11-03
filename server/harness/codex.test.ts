import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Runner } from '../../shared/broker';
import type { AgentInvocation } from '../interfaces';
import { CODEX_ACCOUNT_VARIABLES, extractCodexFailure, extractCodexTokenUsage } from './codex';
import { createHarnessAdapters } from './index';

let tmp: string;
let inv: AgentInvocation;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-harness-codex-'));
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

const codex = createHarnessAdapters().get('codex');

/** A codex runner whose templates print the environment; the model args go into a trailing comment. */
function runner(extra: Partial<Runner> = {}): Runner {
  return {
    assignmentId: 'asg-1',
    key: 'run-1/0',
    harness: 'codex',
    kind: 'codex',
    account: 'chatgpt',
    model: 'gpt-6-astra',
    harnessModel: 'gpt-6-astra',
    effort: 'high',
    driver: 'batch',
    env: {},
    command: { run: 'env # {model_args}', resume: 'echo "resume {session}"; env # {model_args}' },
    modelArgs: "-m 'gpt-6-astra'",
    reason: 'preferred',
    assignedAt: '2026-11-02T10:00:00.000Z',
    ...extra,
  };
}

/** The line that clears every inherited login and credential override. */
const UNSET_LOGIN = `unset ${CODEX_ACCOUNT_VARIABLES.join(' ')}`;

/** Runs a rendered command as run.sh does, under the login rails was started with, then shows what the rest of run.sh sees. */
function runUnderInheritedLogin(command: string) {
  return spawnSync('bash', ['-c', `${command}\necho "after=[$CODEX_HOME]"`], {
    encoding: 'utf8',
    env: { ...process.env, CODEX_HOME: '/Users/me/.codex-other' },
  });
}

describe('codex subshell', () => {
  it('a codex runner never inherits the login rails started with', () => {
    const lines = codex.command(inv, runner()).split('\n');
    assert.deepEqual(lines, ['(', UNSET_LOGIN, "env # -m 'gpt-6-astra'", ')'], 'an empty env exports nothing after the unset');
    const res = runUnderInheritedLogin(codex.command(inv, runner()));
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /^CODEX_HOME=/m);
    assert.match(res.stdout, /^after=\[\/Users\/me\/\.codex-other\]$/m, 'the rest of run.sh is not touched');

    // A runner whose login has its own home sets it after the unset, and only inside the subshell.
    const own = runner({ env: { CODEX_HOME: '/Users/me/.codex-personal' } });
    const ownLines = codex.command(inv, own).split('\n');
    assert.ok(ownLines.indexOf(UNSET_LOGIN) < ownLines.indexOf("export CODEX_HOME='/Users/me/.codex-personal'"));
    const ownRes = runUnderInheritedLogin(codex.command(inv, own));
    assert.match(ownRes.stdout, /^CODEX_HOME=\/Users\/me\/\.codex-personal$/m);
    assert.match(ownRes.stdout, /^after=\[\/Users\/me\/\.codex-other\]$/m);
  });

  it('a codex resume never inherits the login rails started with', () => {
    const lines = codex.resumeCommand(inv, runner(), 'thread-1')?.split('\n');
    assert.deepEqual(lines, ['(', UNSET_LOGIN, `echo "resume thread-1"; env # -m 'gpt-6-astra'`, ')']);
    const res = runUnderInheritedLogin(codex.resumeCommand(inv, runner(), 'thread-1')!);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^resume thread-1$/m);
    assert.doesNotMatch(res.stdout, /^CODEX_HOME=/m);

    const own = runner({ env: { CODEX_HOME: '/Users/me/.codex-personal' } });
    const ownRes = runUnderInheritedLogin(codex.resumeCommand(inv, own, 'thread-1')!);
    assert.match(ownRes.stdout, /^CODEX_HOME=\/Users\/me\/\.codex-personal$/m);
  });

  it('a runner never inherits credential overrides from the shell that started rails', () => {
    const credentials = { OPENAI_API_KEY: 'sk-work', CODEX_API_KEY: 'work-key' };
    for (const name of Object.keys(credentials)) assert.ok(CODEX_ACCOUNT_VARIABLES.includes(name), name);
    for (const command of [codex.command(inv, runner()), codex.resumeCommand(inv, runner(), 'thread-1')!]) {
      const res = spawnSync('bash', ['-c', `${command}\necho "after=[$OPENAI_API_KEY]"`], {
        encoding: 'utf8',
        env: { ...process.env, ...credentials, CODEX_HOME: '/Users/me/.codex-other', OPENAI_BASE_URL: 'https://kept.example' },
      });
      assert.equal(res.status, 0, res.stderr);
      for (const name of [...Object.keys(credentials), 'CODEX_HOME']) assert.doesNotMatch(res.stdout, new RegExp(`^${name}=`, 'm'), name);
      assert.match(res.stdout, /^OPENAI_BASE_URL=https:\/\/kept\.example$/m, 'other settings stay');
      assert.match(res.stdout, /^after=\[sk-work\]$/m, 'the rest of run.sh is not touched');
    }
  });

  it('keeps the exit status of the command', () => {
    const res = spawnSync('bash', ['-c', `${codex.command(inv, runner({ command: { run: 'exit 7 # {model_args}' } }))}\necho "exit=$?"`], { encoding: 'utf8' });
    assert.equal(res.stdout, 'exit=7\n');
  });
});

describe('codex readers', () => {
  it('reads the last message file written by `codex exec -o`', async () => {
    await writeFile(inv.lastMessageFile, 'Done.\nOUTCOME: approved\n');
    await writeFile(inv.logFile, 'lots of codex output that is not the message');
    assert.equal(await codex.readLastMessage(inv), 'Done.\nOUTCOME: approved');
  });

  it('returns undefined when the last message file is missing or empty', async () => {
    await writeFile(inv.logFile, 'codex crashed');
    assert.equal(await codex.readLastMessage(inv), undefined);
    await writeFile(inv.lastMessageFile, '  \n');
    assert.equal(await codex.readLastMessage(inv), undefined);
  });

  it('reads the thread id of the thread.started event in `codex exec --json` output', async () => {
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
    assert.equal(await codex.readSession(inv), undefined);
    await writeFile(inv.logFile, 'codex\nthread.started thread_id: x\n{"type":"thread.started"}\n');
    assert.equal(await codex.readSession(inv), undefined);
  });
});

describe('codex capacity failures', () => {
  const message = 'Selected model is at capacity. Please try a different model.';
  const failed = JSON.stringify({ type: 'turn.failed', error: { message } });

  it('reads the observed terminal capacity error from the step log', async () => {
    await writeFile(inv.logFile, `noise\n${JSON.stringify({ type: 'error', message })}\n${failed}\n`);
    assert.deepEqual(await codex.readFailure?.(inv), { kind: 'capacity', message });
  });

  it('accepts a structured server_overloaded code when the CLI includes one', () => {
    assert.deepEqual(
      extractCodexFailure(JSON.stringify({ type: 'turn.failed', error: { codex_error_info: 'server_overloaded', message: 'Try later.' } })),
      { kind: 'capacity', message: 'Try later.' },
    );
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
    assert.equal(await codex.readFailure?.(inv), undefined);
    await writeFile(inv.logFile, '');
    assert.equal(await codex.readFailure?.(inv), undefined);
  });
});

describe('codex token usage', () => {
  it('the codex token usage is read from the last turn.completed; a failed turn reads as unknown', async () => {
    const completed = (usage: unknown) => JSON.stringify({ type: 'turn.completed', usage });
    await writeFile(
      inv.logFile,
      [
        'Reading prompt from stdin...',
        JSON.stringify({ type: 'thread.started', thread_id: '01a15ea2-7c3e-4b5d' }),
        JSON.stringify({ type: 'turn.started' }),
        completed({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 3 }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: completed({ input_tokens: 1, output_tokens: 1 }) } }),
        completed({ input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 }),
        '{"type":"turn.compl',
      ].join('\n'),
    );
    // input_tokens already include the cached ones.
    assert.deepEqual(await codex.readSessionTokens?.(inv), { input: 24763, output: 122, cached: 24448 });
    assert.deepEqual(extractCodexTokenUsage(completed({ input_tokens: 7, output_tokens: 2 })), { input: 7, output: 2 });

    const failedTurn = [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } }),
    ].join('\n');
    await writeFile(inv.logFile, failedTurn);
    assert.equal(await codex.readSessionTokens?.(inv), undefined);
    for (const log of ['plain text', completed(undefined), completed({ input_tokens: -1, output_tokens: 2 }), completed({ output_tokens: 2 }), '']) {
      assert.equal(extractCodexTokenUsage(log), undefined, log);
    }
    await rm(inv.logFile);
    assert.equal(await codex.readSessionTokens?.(inv), undefined);
  });
});
