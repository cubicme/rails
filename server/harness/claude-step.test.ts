// The scripts in bin/ that run a claude step interactively: the Stop hook and the
// claude-step wrapper. claude is a stub on PATH, and so is tmux, which neither of them may call.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CloseRequest } from '../../shared/close';
import { withClaudeStepEnvironment } from './claude';

const BIN = fileURLToPath(new URL('../../bin/', import.meta.url));
const HOOK = path.join(BIN, 'claude-stop-hook.mjs');
const WRAPPER = path.join(BIN, 'claude-step');

let tmp: string;
let stubs: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "rails-claude-step 'q' "));
  stubs = path.join(tmp, 'stubs');
  await mkdir(stubs);
  await mkdir(path.dirname(closeFile()));
  // Stub tmux: one line per call, arguments separated by tabs.
  await writeFile(
    path.join(stubs, 'tmux'),
    `#!/bin/bash\n(IFS=$'\\t'; printf '%s\\n' "$*") >> "$STUB_TMUX_CALLS"\n`,
    { mode: 0o755 },
  );
});

afterEach(async () => {
  try {
    assert.deepEqual(await tmuxCalls(), [], 'only Rails types, and only where the attempt runs');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${stubs}:${process.env.PATH}`,
    // Even a regression that reaches real tmux must never connect to the user's server.
    TMUX: `${path.join(tmp, 'unused-tmux.sock')},0,0`,
    STUB_TMUX_CALLS: path.join(tmp, 'tmux-calls'),
    ...extra,
  };
}

async function tmuxCalls(): Promise<string[]> {
  try {
    return (await readFile(path.join(tmp, 'tmux-calls'), 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

const ATTEMPT = 'a1';
const closeFile = () => path.join(tmp, `attempt-${ATTEMPT}`, 'close.json');
const closeRequest = async (): Promise<CloseRequest> => JSON.parse(await readFile(closeFile(), 'utf8'));

function runHook(stdin: string, close = ['--close-request-file', closeFile()]) {
  return spawnSync(
    process.execPath,
    [
      HOOK,
      '--last-message-file', path.join(tmp, 'last.md'),
      '--transcript-path-file', path.join(tmp, 'transcript-path'),
      '--session-file', path.join(tmp, 'session'),
      ...close,
      '--exit-delay-ms', '1500',
    ],
    { input: stdin, env: env(), encoding: 'utf8' },
  );
}

describe('claude Stop hook', () => {
  it('saves the final message, the transcript path and the session id atomically, then asks Rails to close the session after the delay', async () => {
    const res = runHook(
      JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'FOUND\nOUTCOME: ok', transcript_path: '/t/s.jsonl', session_id: 'sess-42' }),
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(path.join(tmp, 'last.md'), 'utf8'), 'FOUND\nOUTCOME: ok');
    assert.equal(await readFile(path.join(tmp, 'transcript-path'), 'utf8'), '/t/s.jsonl');
    assert.equal(await readFile(path.join(tmp, 'session'), 'utf8'), 'sess-42');
    assert.deepEqual((await readdir(tmp)).filter((f) => f.includes('.tmp')), []);
    const { attempt, id, at, notBefore } = await closeRequest();
    assert.deepEqual([attempt, Date.parse(notBefore) - Date.parse(at)], [ATTEMPT, 1500]);
    assert.deepEqual((await readdir(path.dirname(closeFile()))), ['close.json']);
    runHook(JSON.stringify({ last_assistant_message: 'More' }));
    assert.notEqual((await closeRequest()).id, id, 'another turn is another request');
  });

  it('writes no last message when the final message is empty, and still ends the session', async () => {
    const res = runHook(JSON.stringify({ last_assistant_message: '', transcript_path: '/t/s.jsonl' }));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(path.join(tmp, 'last.md')), false);
    assert.equal(existsSync(path.join(tmp, 'session')), false, 'no session_id, no session file');
    assert.equal((await closeRequest()).attempt, ATTEMPT);
  });

  it('says in each close request whether this very hook saved the message of the turn: saved, none, a failed write, unreadable input', async () => {
    runHook(JSON.stringify({ last_assistant_message: 'DONE' }));
    assert.equal((await closeRequest()).messageSaved, true);
    // The file of the turn before is still there: it says nothing about this turn.
    runHook(JSON.stringify({ transcript_path: '/t/s.jsonl' }));
    assert.deepEqual([(await closeRequest()).messageSaved, await readFile(path.join(tmp, 'last.md'), 'utf8')], [false, 'DONE']);
    runHook('not json');
    assert.equal((await closeRequest()).messageSaved, false);
    // A message that cannot be written: last.md is a directory now.
    await rm(path.join(tmp, 'last.md'));
    await mkdir(path.join(tmp, 'last.md'));
    const res = runHook(JSON.stringify({ last_assistant_message: 'LOST' }));
    assert.equal(res.status, 1, 'the write failed, and the hook says so');
    assert.equal((await closeRequest()).messageSaved, false, 'the request is still written');
  });

  it('answers AskUserQuestion with a deny that points the model at the ASK line', () => {
    const res = spawnSync(process.execPath, [HOOK, '--deny-ask'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: {} }),
      env: env(),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Nobody is watching this terminal, so AskUserQuestion gets no answer. Write what you need in your final message and end your turn with an ASK: line, as # How to finish describes.',
      },
    });
  });

  it('for a step that may not ask, denies AskUserQuestion and tells the model to decide, without naming ASK', () => {
    const res = spawnSync(process.execPath, [HOOK, '--deny-ask', '--no-ask'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: {} }),
      env: env(),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(
      out.permissionDecisionReason,
      'Nobody is watching this terminal, so AskUserQuestion gets no answer, and this step cannot ask the user. ' +
        'Decide with what you know, finish the task, and say in your final message what you assumed.',
    );
    assert.doesNotMatch(out.permissionDecisionReason, /ASK:|How to finish/);
  });

  it('reports unreadable input as a non-blocking error and still ends the session', async () => {
    const res = runHook('not json');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /claude-stop-hook/);
    assert.equal(existsSync(path.join(tmp, 'last.md')), false);
    assert.equal((await closeRequest()).attempt, ATTEMPT);
  });

  it('for a session that an older Rails started, saves the message, types nothing and says what to do, in the log as well', async () => {
    const res = runHook(JSON.stringify({ last_assistant_message: 'done', session_id: 's' }), ['--pane', '%7']);
    assert.equal(res.status, 1, 'claude shows the text of a hook that fails, and stops all the same');
    assert.match(res.stderr, /type \/exit there\. If that terminal was replaced by another one, do not type anything/);
    assert.equal(await readFile(path.join(tmp, 'last.md'), 'utf8'), 'done');
    assert.match(await readFile(path.join(tmp, 'log.txt'), 'utf8'), /started by an older version of Rails/);
    assert.equal(existsSync(closeFile()), false);
  });

  it('writes a settings file whose Stop hook and AskUserQuestion hook call this hook with their arguments quoted', async () => {
    const settingsFile = path.join(tmp, 'settings.json');
    const last = path.join(tmp, "it's last.md");
    const res = spawnSync(
      process.execPath,
      [
        HOOK, '--write-settings', settingsFile,
        '--last-message-file', last,
        '--transcript-path-file', path.join(tmp, 'tp'),
        '--session-file', path.join(tmp, 'session'),
        '--close-request-file', '/a/attempt-1/close.json',
        '--exit-delay-ms', '250',
      ],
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
      '--session-file', path.join(tmp, 'session'),
      '--close-request-file', '/a/attempt-1/close.json',
      '--exit-delay-ms', '250',
    ]);
    assert.ok(hook.command.startsWith(`'${process.execPath}' `), hook.command);

    assert.equal(settings.hooks.PreToolUse.length, 1);
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'AskUserQuestion');
    const deny = settings.hooks.PreToolUse[0].hooks[0];
    assert.equal(deny.type, 'command');
    assert.equal(typeof deny.timeout, 'number');
    const denyArgv = spawnSync('sh', ['-c', deny.command.replace(/^'[^']*'/, `printf '%s\\n'`)], { encoding: 'utf8' });
    assert.deepEqual(denyArgv.stdout.split('\n').slice(0, -1), [HOOK, '--deny-ask']);
    assert.match(spawnSync('sh', ['-c', deny.command], { input: '{}', encoding: 'utf8' }).stdout, /"permissionDecision":"deny"/);
  });

  it('the AskUserQuestion hook carries --no-ask only with --ask 0', async () => {
    const denyWords = async (ask: string[]) => {
      const settingsFile = path.join(tmp, `settings-${ask.join('') || 'none'}.json`);
      const res = spawnSync(
        process.execPath,
        [
          HOOK, '--write-settings', settingsFile,
          '--last-message-file', path.join(tmp, 'last.md'),
          '--transcript-path-file', path.join(tmp, 'tp'),
          '--session-file', path.join(tmp, 'session'),
          '--close-request-file', '/a/attempt-1/close.json',
          ...ask,
        ],
        { env: env(), encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
      const deny = JSON.parse(await readFile(settingsFile, 'utf8')).hooks.PreToolUse[0].hooks[0];
      return spawnSync('sh', ['-c', deny.command.replace(/^'[^']*'/, `printf '%s\\n'`)], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1);
    };
    assert.deepEqual(await denyWords(['--ask', '0']), [HOOK, '--deny-ask', '--no-ask']);
    assert.deepEqual(await denyWords(['--ask', '1']), [HOOK, '--deny-ask']);
    assert.deepEqual(await denyWords([]), [HOOK, '--deny-ask']);
  });

  it('refuses to write settings without a session file', () => {
    const res = spawnSync(
      process.execPath,
      [HOOK, '--write-settings', path.join(tmp, 's.json'), '--last-message-file', 'l', '--transcript-path-file', 't', '--close-request-file', '/a/attempt-1/close.json'],
      { env: env(), encoding: 'utf8' },
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--session-file is required/);
  });
});

/**
 * Stub claude: records its argv (NUL-separated), then, unless STUB_CLAUDE_STOP is 0, plays the
 * Stop hook from its --settings file with STUB_CLAUDE_MESSAGE and a transcript, and exits
 * with STUB_CLAUDE_EXIT.
 */
async function stubClaude(): Promise<void> {
  await writeFile(
    path.join(stubs, 'claude'),
    [
      '#!/bin/bash',
      `printf '%s\\0' "$@" > "$STUB_CLAUDE_ARGS"`,
      `env > "$STUB_CLAUDE_ARGS.env"`,
      'settings=; prev=',
      'for a in "$@"; do [ "$prev" = --settings ] && settings=$a; prev=$a; done',
      'if [ "${STUB_CLAUDE_STOP:-1}" = 1 ]; then',
      `  cmd=$("${process.execPath}" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).hooks.Stop[0].hooks[0].command)' "$settings")`,
      `  "${process.execPath}" -e 'console.log(JSON.stringify({ last_assistant_message: process.argv[1], transcript_path: process.argv[2], session_id: "stub-session" }))' "$STUB_CLAUDE_MESSAGE" "$STUB_TRANSCRIPT" | sh -c "$cmd"`,
      'fi',
      'exit "${STUB_CLAUDE_EXIT:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

const TRANSCRIPT = [
  JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'Do it.' } }),
  JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'FOUND' }] } }),
  '',
].join('\n');

describe('claude-step wrapper', () => {
  let files: { prompt: string; last: string; log: string };

  beforeEach(async () => {
    await stubClaude();
    const stepDir = path.join(tmp, 'steps', '0');
    await mkdir(stepDir, { recursive: true });
    files = { prompt: path.join(stepDir, 'prompt.md'), last: path.join(stepDir, 'last.md'), log: path.join(stepDir, 'log.txt') };
    await writeFile(files.prompt, "Call ToolSearch with query 'select:Artifact'.\nReply with FOUND or MISSING.");
    await writeFile(path.join(tmp, 'transcript.jsonl'), TRANSCRIPT);
  });

  function runWrapper(
    extraEnv: Record<string, string> = {},
    args: string[] = [files.prompt, files.last, files.log, '--model', 'haiku', '--effort', 'low'],
    viaAdapter = false,
  ) {
    // Through the adapter, the wrapper runs inside withClaudeStepEnvironment, as run.sh runs it.
    const command = viaAdapter ? withClaudeStepEnvironment(`claude-step ${args.map((a) => JSON.stringify(a)).join(' ')}`, 'interactive') : undefined;
    const res = spawnSync(command ? 'bash' : WRAPPER, command ? ['-c', command] : args, {
      env: env({
        TMUX_PANE: '%9',
        WF_ATTEMPT_DIR: path.dirname(closeFile()),
        CLAUDE_STEP_NODE: process.execPath,
        CLAUDE_STEP_EXIT_DELAY_MS: '0',
        STUB_CLAUDE_ARGS: path.join(tmp, 'claude-args'),
        STUB_CLAUDE_MESSAGE: 'FOUND',
        STUB_TRANSCRIPT: path.join(tmp, 'transcript.jsonl'),
        ...extraEnv,
      }),
      encoding: 'utf8',
    });
    return res;
  }

  async function claudeArgs(): Promise<string[]> {
    return (await readFile(path.join(tmp, 'claude-args'), 'utf8')).split('\0').slice(0, -1);
  }

  it('runs claude on the prompt with the model args and its Stop hook, and leaves message, session and transcript', async () => {
    const res = runWrapper();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(files.last, 'utf8'), 'FOUND');
    assert.equal(await readFile(path.join(path.dirname(files.last), 'session'), 'utf8'), 'stub-session');

    const args = await claudeArgs();
    const prompt = await readFile(files.prompt, 'utf8');
    assert.deepEqual(args, ['--model', 'haiku', '--effort', 'low', '--settings', args[5], prompt]);
    assert.equal(path.dirname(args[5]), path.dirname(files.last), 'the settings file lives in the step dir');
    const settings = await readFile(args[5], 'utf8');
    assert.match(settings, /"Stop"/);
    assert.match(settings, /"PreToolUse"/);

    const log = await readFile(files.log, 'utf8');
    const [header, ...rest] = log.split('\n');
    assert.match(header, /^claude-step: .*%9/);
    assert.equal(rest.join('\n'), TRANSCRIPT);
    assert.equal((await closeRequest()).attempt, ATTEMPT);
    assert.doesNotMatch(await readFile(path.join(tmp, 'claude-args.env'), 'utf8'), /WF_ATTEMPT_DIR/, 'that is between the wrapper and Rails');
  });

  it('starts claude as a fresh top-level session, not as a child of a Claude Code session it was launched from', async () => {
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
    const res = runWrapper({ ...parentSession, CLAUDE_CONFIG_DIR: '/parent/config', ANTHROPIC_BASE_URL: 'https://kept.example' }, undefined, true);
    assert.equal(res.status, 0, res.stderr);
    const seen = await readFile(path.join(tmp, 'claude-args.env'), 'utf8');
    for (const name of Object.keys(parentSession)) assert.doesNotMatch(seen, new RegExp(`^${name}=`, 'm'), name);
    // The login is the runner's to set (in its export line), never the parent's.
    assert.doesNotMatch(seen, /^CLAUDE_CONFIG_DIR=/m);
    assert.match(seen, /^ANTHROPIC_BASE_URL=https:\/\/kept\.example$/m);
  });

  it('passes a --resume to claude, so a continuation continues the session', async () => {
    const res = runWrapper({}, [files.prompt, files.last, files.log, '--model', 'haiku', '--resume', 'sess-7']);
    assert.equal(res.status, 0, res.stderr);
    const args = await claudeArgs();
    assert.deepEqual(args.slice(0, 5), ['--model', 'haiku', '--resume', 'sess-7', '--settings']);
  });

  it('with WF_ASK=0 the settings deny AskUserQuestion with the no-ask reason; without it, with today\'s reason (macOS bash 3.2, set -u)', async () => {
    const reasonFor = async (extraEnv: Record<string, string>) => {
      const base = env({
        TMUX_PANE: '%9',
        WF_ATTEMPT_DIR: path.dirname(closeFile()),
        CLAUDE_STEP_NODE: process.execPath,
        CLAUDE_STEP_EXIT_DELAY_MS: '0',
        STUB_CLAUDE_ARGS: path.join(tmp, 'claude-args'),
        STUB_CLAUDE_MESSAGE: 'FOUND',
        STUB_TRANSCRIPT: path.join(tmp, 'transcript.jsonl'),
        ...extraEnv,
      });
      if (!('WF_ASK' in extraEnv)) delete base.WF_ASK;
      const res = spawnSync('/bin/bash', [WRAPPER, files.prompt, files.last, files.log], { env: base, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      const args = await claudeArgs();
      const deny = JSON.parse(await readFile(args[args.indexOf('--settings') + 1], 'utf8')).hooks.PreToolUse[0].hooks[0];
      const out = spawnSync('sh', ['-c', deny.command], { input: '{}', encoding: 'utf8' }).stdout;
      return JSON.parse(out).hookSpecificOutput.permissionDecisionReason as string;
    };
    const noAsk = await reasonFor({ WF_ASK: '0' });
    assert.match(noAsk, /this step cannot ask the user/);
    assert.doesNotMatch(noAsk, /ASK:/);
    assert.match(await reasonFor({}), /end your turn with an ASK: line/);
  });

  it('forwards no model args when the step uses the defaults', async () => {
    const res = runWrapper({}, [files.prompt, files.last, files.log]);
    assert.equal(res.status, 0, res.stderr);
    const args = await claudeArgs();
    assert.equal(args[0], '--settings');
    assert.equal(args.length, 3);
  });

  it('fails the step when claude ends without the hook writing a last message', async () => {
    const sessionFile = path.join(path.dirname(files.last), 'session');
    await writeFile(files.last, 'stale message from an earlier attempt');
    await writeFile(sessionFile, 'stale-session');
    const res = runWrapper({ STUB_CLAUDE_STOP: '0' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /no last message/);
    assert.equal(existsSync(files.last), false, 'a stale message is removed before claude starts');
    assert.equal(existsSync(sessionFile), false, 'a stale session is removed before claude starts');
  });

  it('keeps the exit code of a failing claude', async () => {
    const res = runWrapper({ STUB_CLAUDE_EXIT: '3' });
    assert.equal(res.status, 3);
    assert.equal(await readFile(files.last, 'utf8'), 'FOUND');
  });

  it('refuses to run without the directory of an attempt, since nobody could end the session', () => {
    for (const dir of ['', path.join(tmp, 'gone')]) {
      const res = runWrapper({ WF_ATTEMPT_DIR: dir });
      assert.equal(res.status, 2);
      assert.match(res.stderr, /WF_ATTEMPT_DIR/);
      assert.equal(existsSync(path.join(tmp, 'claude-args')), false);
    }
  });

  it('prints its usage when the step files are missing', () => {
    const res = runWrapper({}, [files.prompt, files.last]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /usage: claude-step/);
  });
});
