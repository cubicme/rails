// Codex CLI harness adapter, batch driver only. The runner's command runs in a subshell of its
// own and runs `codex exec --json ... -o {last_message_file}`, so the final message is read from that file
// rather than parsed from the log, the thread id (the resume token) from the `thread.started`
// event of the JSONL log, and the thread's token total from its last `turn.completed` event.

import { readFile } from 'node:fs/promises';
import type { TokenUsage } from '../../shared/broker';
import type { AgentFailure } from '../../shared/types';
import type { HarnessAdapter } from '../interfaces';
import type { RunnerTemplates } from './index';
import { TMUX_CLIENT_VARIABLES, inStepSubshell } from './shell';

/** What picks or overrides codex's login (its home with auth.json, then API keys that win over it); unset so only the runner's env picks the account. */
export const CODEX_ACCOUNT_VARIABLES: readonly string[] = ['CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY'];

/**
 * Runs a rendered codex command (run or resume) in the step subshell (see inStepSubshell) with no
 * inherited login or credential override (CODEX_ACCOUNT_VARIABLES). The runner's env export line
 * comes after the `unset`, so the step runs exactly the runner's login. The tmux client variables
 * (TMUX_CLIENT_VARIABLES) go too: codex has only the batch driver, which never needs its pane.
 */
export function withCodexStepEnvironment(command: string): string {
  return inStepSubshell(command, [CODEX_ACCOUNT_VARIABLES, TMUX_CLIENT_VARIABLES]);
}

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
 * The thread's token total at the end of an attempt, from `codex exec --json` output: the `usage` of
 * the last `turn.completed` event, which covers every earlier turn of a resumed thread. Codex's
 * `input_tokens` already include the cache reads (`cached_input_tokens`) and writes
 * (`cache_write_input_tokens`). Undefined when no turn completed (a failed or killed turn) or its
 * usage is not usable. A turn that fails after an earlier one completed leaves that earlier total:
 * it is a true total of the thread, so the failed attempt keeps it and the next resume takes it away.
 */
export function extractCodexSessionTokens(log: string): TokenUsage | undefined {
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
  const tokens: TokenUsage = { input, output };
  const cached = tokenCount(usage.cached_input_tokens);
  if (cached !== undefined) tokens.cached = cached;
  const cacheWrite = tokenCount(usage.cache_write_input_tokens);
  if (cacheWrite !== undefined) tokens.cacheWrite = cacheWrite;
  return tokens;
}

/**
 * `templates` render the runner's templates (see createHarnessAdapters); the adapter wraps both
 * in withCodexStepEnvironment.
 */
export function createCodexAdapter(templates: RunnerTemplates): HarnessAdapter {
  return {
    kind: 'codex',
    command: (inv, runner) => withCodexStepEnvironment(templates.command(inv, runner)),
    resumeCommand(inv, runner, session) {
      const command = templates.resumeCommand(inv, runner, session);
      return command === undefined ? undefined : withCodexStepEnvironment(command);
    },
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
    async readSessionTokens(inv) {
      try {
        return extractCodexSessionTokens(await readFile(inv.logFile, 'utf8'));
      } catch {
        return undefined;
      }
    },
  };
}
