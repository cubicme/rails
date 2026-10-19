// Claude Code CLI adapter. The configured command runs the shipped bin/claude-step
// wrapper, which runs claude interactively in the step's tmux pane (so the agent gets
// the interactive tool set, Artifact above all, that `claude -p` never has). Its Stop
// hook writes the final message to the last-message file and ends the session; the
// session transcript (JSON lines) is appended to the log file when claude exits.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ModelSettings } from '../../shared/types';
import type { AgentAdapter, AgentInvocation } from '../interfaces';
import { singleQuote } from './shell';

/** The repo's bin/ directory, where claude-step and its Stop hook live. */
const BIN_DIR = fileURLToPath(new URL('../../bin', import.meta.url));

/**
 * Runs a rendered claude command in a subshell that has the repo's bin/ first on PATH (so
 * config.json can name `claude-step` without a path) and CLAUDE_STEP_NODE set to this
 * server's node (the wrapper runs the Stop hook with it). The whole template is inside the
 * subshell, so any bash command list works, every command in it sees the environment, the
 * exit status is the template's, and nothing leaks into the rest of run.sh. The template
 * gets lines of its own, so a trailing comment cannot swallow the closing parenthesis.
 */
export function withClaudeStepEnvironment(command: string): string {
  return `(\nexport PATH=${singleQuote(BIN_DIR)}:"$PATH" CLAUDE_STEP_NODE=${singleQuote(process.execPath)}\n${command}\n)`;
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

/**
 * Final message from a claude log, either a `claude -p` stream-json log or a session
 * transcript: the `result` string of the last `"type":"result"` event when there is one,
 * otherwise the text of the last top-level assistant message. Non-JSON lines and a
 * partially written trailing line are skipped.
 */
export function extractClaudeResult(log: string): string | undefined {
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

/** `--model` and `--effort` flags. The effort is passed as given; the catalog only hands over levels claude lists. */
export function claudeModelArgs(settings: ModelSettings): string {
  const args: string[] = [];
  if (settings.model) args.push('--model', singleQuote(settings.model));
  if (settings.effort) args.push('--effort', settings.effort);
  return args.join(' ');
}

/** `command` renders the configured template (see createAgentRegistry); the adapter wraps it in withClaudeStepEnvironment. */
export function createClaudeAdapter(command: AgentAdapter['command']): AgentAdapter {
  return {
    id: 'claude',
    command: (inv, settings) => withClaudeStepEnvironment(command(inv, settings)),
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
