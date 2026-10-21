// Claude Code CLI adapter, with two drivers. `batch` runs `claude -p` to completion and
// tees its stream-json output to the log file. `interactive` runs the shipped
// bin/claude-step wrapper, which runs claude in the step's tmux pane (so the agent gets
// the interactive tool set, Artifact above all, that `claude -p` never has). Its Stop
// hook writes the final message to the last-message file and the session id to
// <stepDir>/session, and ends the session; the session transcript (JSON lines) is
// appended to the log file when claude exits.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelSettings } from '../../shared/types';
import type { AgentAdapter, AgentInvocation } from '../interfaces';
import { singleQuote } from './shell';

/** The repo's bin/ directory, where claude-step and its Stop hook live. */
const BIN_DIR = fileURLToPath(new URL('../../bin', import.meta.url));

/**
 * Session variables of a Claude Code session the server or the tmux server may have been
 * started from. They would make the step's claude start as that session's SDK child, which
 * has no interactive tool set (no Artifact). User settings (CLAUDE_CONFIG_DIR, ANTHROPIC_*) stay.
 */
const PARENT_SESSION_VARIABLES = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
];

/**
 * Runs a rendered claude command (either driver) in a subshell that has the repo's bin/
 * first on PATH (so config.json can name `claude-step` without a path), CLAUDE_STEP_NODE
 * set to this server's node (the wrapper runs the Stop hook with it), and no variables of
 * a parent Claude Code session. The whole template is inside the subshell, so any bash
 * command list works, every command in it sees the environment, the exit status is the
 * template's, and nothing leaks into the rest of run.sh. The template gets lines of its
 * own, so a trailing comment cannot swallow the closing parenthesis.
 */
export function withClaudeStepEnvironment(command: string): string {
  return [
    '(',
    `unset ${PARENT_SESSION_VARIABLES.join(' ')}`,
    `export PATH=${singleQuote(BIN_DIR)}:"$PATH" CLAUDE_STEP_NODE=${singleQuote(process.execPath)}`,
    command,
    ')',
  ].join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Text of a top-level assistant event or transcript record, or undefined when it has none.
 * Subagent output is skipped: `parent_tool_use_id` in stream-json, `isSidechain` in a transcript.
 */
function assistantText(event: Record<string, unknown>): string | undefined {
  if (event.type !== 'assistant' || event.parent_tool_use_id || event.isSidechain === true) return undefined;
  const content = isRecord(event.message) ? event.message.content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((b): b is { type: 'text'; text: string } => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text);
  return parts.length > 0 ? parts.join('') : undefined;
}

/** The JSON object lines of a log. Non-JSON lines and a partially written trailing line are skipped. */
function jsonEvents(log: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const rawLine of log.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isRecord(event)) events.push(event);
    } catch {
      // Not JSON or a partial line still being written.
    }
  }
  return events;
}

/**
 * Final message from a claude log, either a `claude -p` stream-json log or a session
 * transcript: the `result` string of the last `"type":"result"` event when there is one,
 * otherwise the text of the last top-level assistant message.
 */
export function extractClaudeResult(log: string): string | undefined {
  const events = jsonEvents(log);
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'result') {
      const result = events[i].result;
      if (typeof result === 'string') return result;
      break;
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const text = assistantText(events[i]);
    if (text !== undefined) return text;
  }
  return undefined;
}

/**
 * Session id from a `claude -p` stream-json log: the `session_id` of the last `system/init`
 * or `result` event. A resumed session keeps its id, so the last one is the current one.
 */
export function extractClaudeSession(log: string): string | undefined {
  const events = jsonEvents(log);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const carriesSession = event.type === 'result' || (event.type === 'system' && event.subtype === 'init');
    if (carriesSession && typeof event.session_id === 'string' && event.session_id !== '') return event.session_id;
  }
  return undefined;
}

/** `--model` and `--effort` flags. The effort is passed as given; the catalog only hands over levels claude lists. */
export function claudeModelArgs(settings: ModelSettings): string {
  const args: string[] = [];
  if (settings.model) args.push('--model', singleQuote(settings.model));
  if (settings.effort) args.push('--effort', settings.effort);
  return args.join(' ');
}

/**
 * `templates` render the configured driver templates (see createAgentRegistry); the adapter
 * wraps both in withClaudeStepEnvironment.
 */
export function createClaudeAdapter(templates: Pick<AgentAdapter, 'command' | 'resumeCommand'>): AgentAdapter {
  return {
    id: 'claude',
    command: (inv, settings) => withClaudeStepEnvironment(templates.command(inv, settings)),
    resumeCommand(inv, settings, session) {
      const command = templates.resumeCommand(inv, settings, session);
      return command === undefined ? undefined : withClaudeStepEnvironment(command);
    },
    async readSession(inv) {
      return (await sessionFromStopHook(inv)) ?? (await sessionFromLog(inv));
    },
    async readLastMessage(inv) {
      return (await messageFromStopHook(inv)) ?? (await messageFromLog(inv));
    },
  };
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** What the Stop hook saved from `last_assistant_message`; undefined when missing or blank. */
async function messageFromStopHook(inv: AgentInvocation): Promise<string | undefined> {
  const text = (await readIfExists(inv.lastMessageFile))?.trim();
  return text ? text : undefined;
}

/** Fallback when the hook wrote nothing: the transcript (or an old stream-json log). */
async function messageFromLog(inv: AgentInvocation): Promise<string | undefined> {
  const log = await readIfExists(inv.logFile);
  return log === undefined ? undefined : extractClaudeResult(log);
}

/** What the Stop hook of an interactive step saved from `session_id` in <stepDir>/session; undefined when missing or blank. */
async function sessionFromStopHook(inv: AgentInvocation): Promise<string | undefined> {
  const text = (await readIfExists(path.join(path.dirname(inv.lastMessageFile), 'session')))?.trim();
  return text ? text : undefined;
}

/** A batch step's session: the stream-json log. */
async function sessionFromLog(inv: AgentInvocation): Promise<string | undefined> {
  const log = await readIfExists(inv.logFile);
  return log === undefined ? undefined : extractClaudeSession(log);
}
