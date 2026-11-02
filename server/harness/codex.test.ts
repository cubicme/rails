import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AgentInvocation } from '../interfaces';
import { extractCodexFailure, extractCodexTokenUsage } from './codex';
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
    assert.deepEqual(await codex.readTokenUsage?.(inv), { input: 24763, output: 122, cached: 24448 });
    assert.deepEqual(extractCodexTokenUsage(completed({ input_tokens: 7, output_tokens: 2 })), { input: 7, output: 2 });

    const failedTurn = [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } }),
    ].join('\n');
    await writeFile(inv.logFile, failedTurn);
    assert.equal(await codex.readTokenUsage?.(inv), undefined);
    for (const log of ['plain text', completed(undefined), completed({ input_tokens: -1, output_tokens: 2 }), completed({ output_tokens: 2 }), '']) {
      assert.equal(extractCodexTokenUsage(log), undefined, log);
    }
    await rm(inv.logFile);
    assert.equal(await codex.readTokenUsage?.(inv), undefined);
  });
});
