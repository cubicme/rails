// Codex CLI adapter, batch driver only. The configured command runs
// `codex exec --json ... -o {last_message_file}`, so the final message is read from that
// file rather than parsed from the log, and the thread id (the resume token) from the
// `thread.started` event of the JSONL log.

import { readFile } from 'node:fs/promises';
import type { AgentFailure, ModelSettings } from '../../shared/types';
import type { AgentAdapter } from '../interfaces';
import { singleQuote } from './shell';

/**
 * `-m` and a `model_reasoning_effort` config override. The effort is passed as given: the
 * catalog only hands codex the levels its config lists, so nothing is mapped here.
 */
export function codexModelArgs(settings: ModelSettings): string {
  const args: string[] = [];
  if (settings.model) args.push('-m', singleQuote(settings.model));
  if (settings.effort) args.push('-c', singleQuote(`model_reasoning_effort="${settings.effort}"`));
  return args.join(' ');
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

/** `templates` render the configured driver templates (see createAgentRegistry). */
export function createCodexAdapter(templates: Pick<AgentAdapter, 'command' | 'resumeCommand'>): AgentAdapter {
  return {
    id: 'codex',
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
  };
}
