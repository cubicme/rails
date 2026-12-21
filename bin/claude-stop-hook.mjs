// @ts-check
// Hooks for an interactive claude step (see bin/claude-step). Plain Node, no dependencies.
//
//   claude-stop-hook.mjs --last-message-file F --transcript-path-file T --session-file I --close-request-file C [--exit-delay-ms N]
//     The Stop hook itself. Reads the hook JSON on stdin, writes `last_assistant_message`
//     atomically to F, `transcript_path` to T and `session_id` to I, then asks Rails in C to end the session
//     (CloseRequest in shared/close.ts), not before N ms from now, so claude can finish the hook first.
//     The request says whether this very hook saved the message of the turn (`messageSaved`).
//     C is in the directory of the step's attempt. Never exits 2: that would stop claude from stopping.
//     Without C the session was started by an older Rails: nothing ends it, and the log says what to do.
//
//   claude-stop-hook.mjs --write-settings S <same options> [--ask 0|1]
//     Writes the claude settings file S with this hook as its one Stop hook, and a PreToolUse
//     hook on AskUserQuestion that runs this script with --deny-ask (and --no-ask with --ask 0:
//     the step may not ask the user).
//
//   claude-stop-hook.mjs --deny-ask [--no-ask]
//     The PreToolUse hook: denies AskUserQuestion, since nobody watches the pane to answer it,
//     and tells the model to end its turn with an ASK: line instead. With --no-ask the step may
//     not ask, so it tells the model to decide and finish.

import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const DEFAULT_EXIT_DELAY_MS = 1000;
const HOOK_TIMEOUT_S = 30;
const DENY_ASK_REASON =
  'Nobody is watching this terminal, so AskUserQuestion gets no answer. ' +
  'Write what you need in your final message and end your turn with an ASK: line, as # How to finish describes.';
const DENY_NO_ASK_REASON =
  'Nobody is watching this terminal, so AskUserQuestion gets no answer, and this step cannot ask the user. ' +
  'Decide with what you know, finish the task, and say in your final message what you assumed.';

/** @param {string[]} argv */
function parseOptions(argv) {
  /** @type {Record<string, string | true>} */
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) options[name] = true;
    else options[name] = argv[++i];
  }
  return options;
}

/** @param {Record<string, string | true>} options @param {string} name */
function required(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value === '') throw new Error(`--${name} is required`);
  return value;
}

/** @param {Record<string, string | true>} options */
function exitDelayMs(options) {
  const delay = Number(options['exit-delay-ms'] ?? DEFAULT_EXIT_DELAY_MS);
  return Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_EXIT_DELAY_MS;
}

/** @param {string} value */
function singleQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** @param {string} file @param {string} content */
function writeAtomically(file, content) {
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

/** @param {Record<string, string | true>} options */
function writeSettings(options) {
  const words = [
    process.execPath,
    SELF,
    '--last-message-file', required(options, 'last-message-file'),
    '--transcript-path-file', required(options, 'transcript-path-file'),
    '--session-file', required(options, 'session-file'),
    '--close-request-file', required(options, 'close-request-file'),
    '--exit-delay-ms', String(exitDelayMs(options)),
  ];
  const denyAsk = [process.execPath, SELF, '--deny-ask', ...(options.ask === '0' ? ['--no-ask'] : [])];
  const settings = {
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: words.map(singleQuote).join(' '), timeout: HOOK_TIMEOUT_S }] }],
      PreToolUse: [
        { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: denyAsk.map(singleQuote).join(' '), timeout: HOOK_TIMEOUT_S }] },
      ],
    },
  };
  writeAtomically(required(options, 'write-settings'), `${JSON.stringify(settings, null, 2)}\n`);
}

/** @param {string} file @param {number} delay @param {boolean} messageSaved */
function requestClose(file, delay, messageSaved) {
  const now = Date.now();
  const attempt = path.basename(path.dirname(file)).replace(/^attempt-/, '');
  /** @type {import('../shared/close').CloseRequest} */
  const request = { attempt, id: randomUUID(), at: new Date(now).toISOString(), notBefore: new Date(now + delay).toISOString(), messageSaved };
  writeAtomically(file, `${JSON.stringify(request)}\n`);
}

/** @param {boolean} messageSaved */
const byHand = (messageSaved) => 'The agent finished its turn, but this session was started by an older version of Rails, which cannot end it safely. '
  + 'Open the step\'s terminal and type /exit there. If that terminal was replaced by another one, do not type anything: cancel the run. '
  + (messageSaved ? 'The message of this turn is saved, but a cancelled run does not use it.' : 'The message of this turn could not be saved.');

/** @param {Record<string, string | true>} options */
function onStop(options) {
  // Only what this hook wrote for this turn: a file left by an earlier turn says nothing about this one.
  let messageSaved = false;
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const message = payload?.last_assistant_message;
    if (typeof message === 'string' && message.trim() !== '') {
      writeAtomically(required(options, 'last-message-file'), message);
      messageSaved = true;
    }
    if (typeof payload?.transcript_path === 'string') {
      writeAtomically(required(options, 'transcript-path-file'), payload.transcript_path);
    }
    if (typeof payload?.session_id === 'string' && payload.session_id.trim() !== '') {
      writeAtomically(required(options, 'session-file'), payload.session_id);
    }
  } finally {
    // The step must end whatever happened above; the wrapper reports a missing message.
    if (options['close-request-file'] !== undefined) requestClose(required(options, 'close-request-file'), exitDelayMs(options), messageSaved);
    else {
      const text = byHand(messageSaved);
      try { appendFileSync(path.join(path.dirname(required(options, 'last-message-file')), 'log.txt'), `claude-step: ${text}\n`); } catch { /* claude shows it as well. */ }
      process.stderr.write(`claude-stop-hook: ${text}\n`);
      process.exitCode = 1;
    }
  }
}

/** @param {Record<string, string | true>} options */
function denyAsk(options) {
  const reason = options['no-ask'] ? DENY_NO_ASK_REASON : DENY_ASK_REASON;
  const decision = {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  };
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

const options = parseOptions(process.argv.slice(2));
try {
  if (options['deny-ask']) denyAsk(options);
  else if (options['write-settings']) writeSettings(options);
  else onStop(options);
} catch (err) {
  process.stderr.write(`claude-stop-hook: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
