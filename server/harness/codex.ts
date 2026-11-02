// Codex CLI harness adapter, batch driver only. The runner's command runs
// `codex exec --json ... -o {last_message_file}`, so the final message is read from that file
// rather than parsed from the log, the thread id (the resume token) from the `thread.started`
// event of the JSONL log, and the token counts from its `turn.completed` event.

import { readFile } from 'node:fs/promises';
import type { TokenUsage } from '../../shared/broker';
import type { AgentFailure } from '../../shared/types';
import type { HarnessAdapter } from '../interfaces';
import type { RunnerTemplates } from './index';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Thread id from `codex exec --json` output: the `thread_id` of the first `thread.started`
 * event. A resumed thread starts with the same id. Undefined for plain-text output.
 */
export function extractCodexThread(log: string): string | undefined {
  for (const rawLine of log.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // Not JSON or a partial line still being written.
    }
    const { type, thread_id: threadId } = (event ?? {}) as Record<string, unknown>;
    if (type === 'thread.started' && typeof threadId === 'string' && threadId !== '') return threadId;
  }
  return undefined;
}

/** Only the latest turn's terminal failure counts; warnings and tool output do not. */
export function extractCodexFailure(log: string): AgentFailure | undefined {
  let failure: AgentFailure | undefined;
  for (const line of log.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    const { type, error } = event as Record<string, unknown>;
    if (type === 'turn.started' || type === 'turn.completed') failure = undefined;
    if (type !== 'turn.failed') continue;
    failure = undefined;
    if (!error || typeof error !== 'object' || Array.isArray(error)) continue;
    const { message: rawMessage, codex_error_info: code } = error as Record<string, unknown>;
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (code === 'server_overloaded' || message === 'Selected model is at capacity. Please try a different model.') {
      failure = { kind: 'capacity', message: message || 'Selected model is at capacity.' };
    }
  }
  return failure;
}

/** A token count: a finite, non-negative number. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Token counts from `codex exec --json` output: the `usage` of the last `turn.completed` event.
 * Codex's `input_tokens` already include the cached ones (`cached_input_tokens`). Undefined when
 * no turn completed (a failed or killed turn) or its usage is not usable.
 */
export function extractCodexTokenUsage(log: string): TokenUsage | undefined {
  let usage: unknown;
  for (const rawLine of log.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // Not JSON or a partial line still being written.
    }
    if (isRecord(event) && event.type === 'turn.completed') usage = event.usage;
  }
  if (!isRecord(usage)) return undefined;
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cached = tokenCount(usage.cached_input_tokens);
  return cached === undefined ? { input, output } : { input, output, cached };
}

/** `templates` render the runner's templates (see createHarnessAdapters); codex needs no wrapper. */
export function createCodexAdapter(templates: RunnerTemplates): HarnessAdapter {
  return {
    kind: 'codex',
    command: templates.command,
    resumeCommand: templates.resumeCommand,
    async readFailure(inv) {
      try {
        return extractCodexFailure(await readFile(inv.logFile, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },
    async readSession(inv) {
      try {
        return extractCodexThread(await readFile(inv.logFile, 'utf8'));
      } catch {
        return undefined;
      }
    },
    async readLastMessage(inv) {
      let text: string;
      try {
        text = await readFile(inv.lastMessageFile, 'utf8');
      } catch {
        return undefined;
      }
      const trimmed = text.trim();
      return trimmed === '' ? undefined : trimmed;
    },
    async readTokenUsage(inv) {
      try {
        return extractCodexTokenUsage(await readFile(inv.logFile, 'utf8'));
      } catch {
        return undefined;
      }
    },
  };
}
