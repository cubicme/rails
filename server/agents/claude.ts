// Claude Code CLI adapter. The configured command runs
//   claude -p --output-format stream-json --verbose
// and tees the JSON-lines stream to the log file.

import { readFile } from 'node:fs/promises';
import type { ModelSettings } from '../../shared/types';
import type { AgentAdapter } from '../interfaces';
import { singleQuote } from './shell';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text of a top-level assistant event (not a subagent's), or undefined when it has none. */
function assistantText(event: Record<string, unknown>): string | undefined {
  if (event.type !== 'assistant' || event.parent_tool_use_id) return undefined;
  const content = isRecord(event.message) ? event.message.content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((b): b is { type: 'text'; text: string } => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text);
  return parts.length > 0 ? parts.join('') : undefined;
}

/**
 * Final message from a stream-json log: the `result` string of the last
 * `"type":"result"` event. Non-JSON lines and a partially written trailing line
 * are skipped. If the run ended without a usable result event (e.g. the process
 * was killed), falls back to the text of the last top-level assistant message.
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

/** `command` renders the configured template (see createAgentRegistry). */
export function createClaudeAdapter(command: AgentAdapter['command']): AgentAdapter {
  return {
    id: 'claude',
    command,
    async readLastMessage(inv) {
      let log: string;
      try {
        log = await readFile(inv.logFile, 'utf8');
      } catch {
        return undefined;
      }
      return extractClaudeResult(log);
    },
  };
}
