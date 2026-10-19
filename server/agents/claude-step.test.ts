// The scripts in bin/ that run a claude step interactively: the Stop hook and the
// claude-step wrapper. tmux and claude are stubs on PATH, so nothing real is started.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/', import.meta.url));
const HOOK = path.join(BIN, 'claude-stop-hook.mjs');
const WRAPPER = path.join(BIN, 'claude-step');

let tmp: string;
let stubs: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "rails-claude-step 'q' "));
  stubs = path.join(tmp, 'stubs');
  await mkdir(stubs);
  // Stub tmux: one line per call, arguments separated by tabs.
  await writeFile(
    path.join(stubs, 'tmux'),
    `#!/bin/bash\n(IFS=$'\\t'; printf '%s\\n' "$*") >> "$STUB_TMUX_CALLS"\n`,
    { mode: 0o755 },
  );
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${stubs}:${process.env.PATH}`, STUB_TMUX_CALLS: path.join(tmp, 'tmux-calls'), ...extra };
}

async function tmuxCalls(): Promise<string[]> {
  try {
    return (await readFile(path.join(tmp, 'tmux-calls'), 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Polls until the detached /exit sender has called tmux, or two seconds pass. */
async function exitTyped(): Promise<string[]> {
  for (let i = 0; i < 40; i++) {
    const calls = await tmuxCalls();
    if (calls.length > 0) return calls;
    await new Promise((r) => setTimeout(r, 50));
  }
  return tmuxCalls();
}

function runHook(stdin: string, pane = '%7') {
  return spawnSync(
    process.execPath,
    [HOOK, '--last-message-file', path.join(tmp, 'last.md'), '--transcript-path-file', path.join(tmp, 'transcript-path'), '--pane', pane, '--exit-delay-ms', '0'],
    { input: stdin, env: env(), encoding: 'utf8' },
  );
}

describe('claude Stop hook', () => {
  it('saves the final message atomically and the transcript path, then types /exit into the pane', async () => {
    const res = runHook(JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'FOUND\nOUTCOME: ok', transcript_path: '/t/s.jsonl' }));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(path.join(tmp, 'last.md'), 'utf8'), 'FOUND\nOUTCOME: ok');
    assert.equal(await readFile(path.join(tmp, 'transcript-path'), 'utf8'), '/t/s.jsonl');
    assert.deepEqual((await readdir(tmp)).filter((f) => f.includes('.tmp')), []);
    assert.deepEqual(await exitTyped(), ['send-keys\t-t\t%7\t/exit\tEnter']);
  });

  it('writes no last message when the final message is empty, and still ends the session', async () => {
    const res = runHook(JSON.stringify({ last_assistant_message: '', transcript_path: '/t/s.jsonl' }));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(path.join(tmp, 'last.md')), false);
    assert.deepEqual(await exitTyped(), ['send-keys\t-t\t%7\t/exit\tEnter']);
  });

  it('reports unreadable input as a non-blocking error and still ends the session', async () => {
    const res = runHook('not json');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /claude-stop-hook/);
    assert.equal(existsSync(path.join(tmp, 'last.md')), false);
    assert.deepEqual(await exitTyped(), ['send-keys\t-t\t%7\t/exit\tEnter']);
  });

  it('writes a settings file whose one Stop hook command calls this hook with its arguments quoted', async () => {
    const settingsFile = path.join(tmp, 'settings.json');
    const last = path.join(tmp, "it's last.md");
    const res = spawnSync(
      process.execPath,
      [HOOK, '--write-settings', settingsFile, '--last-message-file', last, '--transcript-path-file', path.join(tmp, 'tp'), '--pane', '%3', '--exit-delay-ms', '250'],
      { env: env(), encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
    assert.equal(settings.hooks.Stop.length, 1);
    assert.equal(settings.hooks.Stop[0].hooks.length, 1);
    const hook = settings.hooks.Stop[0].hooks[0];
    assert.equal(hook.type, 'command');
    assert.equal(typeof hook.timeout, 'number');

    // Claude runs the command through sh -c: the words must come back exactly.
    const argv = spawnSync('sh', ['-c', hook.command.replace(/^'[^']*'/, `printf '%s\\n'`)], { encoding: 'utf8' });
    assert.deepEqual(argv.stdout.split('\n').slice(0, -1), [
      HOOK,
      '--last-message-file', last,
      '--transcript-path-file', path.join(tmp, 'tp'),
      '--pane', '%3',
      '--exit-delay-ms', '250',
    ]);
    assert.ok(hook.command.startsWith(`'${process.execPath}' `), hook.command);
  });
});
