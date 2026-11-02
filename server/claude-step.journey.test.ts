// User journey for an interactive claude step, end to end below the engine: a runner with the shipped
// broker.json interactive driver, the real claude harness adapter and executor, a real tmux server on a
// private socket, and the bin/ scripts. Only `claude` is a stub: it plays the Stop hook from its
// --settings file and then, like the real CLI, waits at its prompt until /exit is typed.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Runner } from '../shared/broker';
import { createExecutor } from './executor';
import { createHarnessAdapters } from './harness/index';
import type { AgentInvocation } from './interfaces';

const brokerJson = JSON.parse(readFileSync(fileURLToPath(new URL('../broker.json', import.meta.url)), 'utf8'));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

/** A work runner on the shipped claude interactive driver, as the broker hands it out, on a model the stub accepts. */
const runner: Runner = {
  assignmentId: 'asg-journey',
  key: 'journey/0',
  harness: 'claude',
  kind: 'claude',
  account: 'claude-work',
  model: 'haiku',
  harnessModel: 'haiku',
  driver: 'interactive',
  env: {},
  command: { run: brokerJson.harnesses.claude.drivers.interactive.command, resume: brokerJson.harnesses.claude.drivers.interactive.resume },
  modelArgs: "--model 'haiku'",
  reason: 'journey',
  assignedAt: '2026-11-02T09:00:00.000Z',
};

const FINAL_MESSAGE = 'FOUND\nOUTCOME: ok';

/**
 * Stub claude: plays the Stop hook, then exits 0 only when /exit arrives on its TTY.
 * With STUB_CLAUDE_STOP=0 it quits at once without stopping cleanly, as on a crash.
 */
async function writeStubClaude(dir: string): Promise<void> {
  const node = process.execPath;
  await writeFile(
    path.join(dir, 'claude'),
    [
      '#!/bin/bash',
      '[ -t 0 ] && echo tty > "$STUB_DIR/stdin-kind" || echo not-a-tty > "$STUB_DIR/stdin-kind"',
      'printf "%s\\0" "$@" > "$STUB_DIR/argv"',
      'settings=; prev=',
      'for a in "$@"; do [ "$prev" = --settings ] && settings=$a; prev=$a; done',
      `printf '%s\\n' '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"text","text":"from the transcript"}]}}' > "$STUB_DIR/transcript.jsonl"`,
      '[ "${STUB_CLAUDE_STOP:-1}" = 0 ] && exit 0',
      `cmd=$('${node}' -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).hooks.Stop[0].hooks[0].command)' "$settings")`,
      `'${node}' -e 'console.log(JSON.stringify({ hook_event_name: "Stop", last_assistant_message: process.argv[1], transcript_path: process.argv[2], session_id: "journey-session" }))' "$STUB_MESSAGE" "$STUB_DIR/transcript.jsonl" | sh -c "$cmd"`,
      'while read -r -t 15 line; do [ "$line" = /exit ] && exit 0; done',
      'exit 9',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

async function waitForExit(read: () => Promise<number | undefined>, ms = 15_000): Promise<number | undefined> {
  const end = Date.now() + ms;
  let code: number | undefined;
  while ((code = await read()) === undefined && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  return code;
}

test('journey: a claude step runs interactively in its tmux window, ends itself and hands over its final message', { skip: hasTmux ? false : 'tmux not on PATH', timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rails-claude-journey-'));
  const socketName = `rails-claude-journey-${process.pid}`;
  t.after(async () => {
    spawnSync('tmux', ['-L', socketName, 'kill-server']);
    await rm(root, { recursive: true, force: true });
  });
  const stubs = path.join(root, 'stubs');
  const cwd = path.join(root, 'repo');
  await Promise.all([mkdir(stubs), mkdir(cwd)]);
  await writeStubClaude(stubs);

  const claude = createHarnessAdapters().get('claude');
  const executor = createExecutor({ socketName });
  const runId = `journey-${process.pid}`;
  const env = { PATH: `${stubs}:${process.env.PATH}`, STUB_DIR: stubs, STUB_MESSAGE: FINAL_MESSAGE, CLAUDE_STEP_EXIT_DELAY_MS: '200' };
  await executor.ensureSession(runId, cwd);

  async function runClaudeStep(stepIndex: number, extraEnv: Record<string, string> = {}) {
    const stepDir = path.join(root, 'steps', String(stepIndex));
    await mkdir(stepDir, { recursive: true });
    const inv: AgentInvocation = {
      promptFile: path.join(stepDir, 'prompt.md'),
      logFile: path.join(stepDir, 'log.txt'),
      lastMessageFile: path.join(stepDir, 'last.md'),
      cwd,
    };
    await writeFile(inv.promptFile, 'Reply with FOUND or MISSING.\n');
    await executor.runStep({ runId, stepIndex, stepName: 'Implement', cwd, stepDir, env: { ...env, ...extraEnv }, command: claude.command(inv, runner) });
    const code = await waitForExit(() => executor.stepExit(stepDir));
    return { inv, code };
  }

  // The hook writes the message and types /exit; claude leaves on its own and the step succeeds.
  const done = await runClaudeStep(0);
  assert.equal(done.code, 0, `exit code; log:\n${await readFile(done.inv.logFile, 'utf8').catch(() => '(none)')}`);
  assert.equal(await claude.readLastMessage(done.inv), FINAL_MESSAGE);
  assert.equal(await readFile(path.join(path.dirname(done.inv.lastMessageFile), 'session'), 'utf8'), 'journey-session');
  assert.equal(await claude.readSession(done.inv), 'journey-session', 'the continuation can resume this session');
  assert.equal(await readFile(path.join(stubs, 'stdin-kind'), 'utf8'), 'tty\n', 'claude runs on the pane TTY');
  const argv = (await readFile(path.join(stubs, 'argv'), 'utf8')).split('\0').slice(0, -1);
  assert.deepEqual(argv.slice(0, 2), ['--model', 'haiku']);
  assert.equal(argv[2], '--settings');
  assert.equal(argv[4], 'Reply with FOUND or MISSING.');
  assert.match(await readFile(done.inv.logFile, 'utf8'), /^claude-step: .*\n\{"type":"assistant".*from the transcript/);

  // The window stays (dead) for inspection, as for every step.
  const windows = execFileSync('tmux', ['-L', socketName, 'list-windows', '-t', `wf-${runId}`, '-F', '#{window_name} #{pane_dead}'], { encoding: 'utf8' });
  assert.match(windows, /^0-implement 1$/m);

  // Claude gone without a Stop: the step fails instead of passing with an empty message.
  const crashed = await runClaudeStep(1, { STUB_CLAUDE_STOP: '0' });
  assert.equal(crashed.code, 1);
  assert.equal(await claude.readLastMessage(crashed.inv), undefined);
  assert.equal(await claude.readSession(crashed.inv), undefined);
});
