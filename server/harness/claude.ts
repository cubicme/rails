// Claude Code harness adapter, with two drivers. `batch` runs `claude -p` to completion and tees
// its stream-json output to the log file. `interactive` runs the shipped bin/claude-step wrapper,
// which runs claude in the step's tmux pane (so the agent gets the interactive tool set, Artifact
// above all, that `claude -p` never has). Its Stop hook writes the final message to the
// last-message file and the session id to <stepDir>/session, and ends the session; the session
// transcript (JSON lines) is appended to the log file when claude exits.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Driver, TokenUsage } from '../../shared/broker';
import { sumTokens } from '../../shared/cost';
import type { AgentFailure } from '../../shared/types';
import type { AgentInvocation, HarnessAdapter } from '../interfaces';
import type { RunnerTemplates } from './index';
import { TMUX_CLIENT_VARIABLES, inStepSubshell, singleQuote } from './shell';

/** The repo's bin/ directory, where claude-step and its Stop hook live. */
const BIN_DIR = fileURLToPath(new URL('../../bin', import.meta.url));

/**
 * Session variables of a Claude Code session the server or the tmux server may have been
 * started from. They would make the step's claude start as that session's SDK child, which
 * has no interactive tool set (no Artifact). User settings (ANTHROPIC_BASE_URL and the like) stay.
 * The login variables are not in this list: they are cleared on their own (CLAUDE_ACCOUNT_VARIABLES).
 */
export const PARENT_SESSION_VARIABLES: readonly string[] = [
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

/** What picks or overrides claude's login (the config dir, then credentials that win over it); unset so only the runner's env picks the account. */
export const CLAUDE_ACCOUNT_VARIABLES: readonly string[] = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Runs a rendered claude command (either driver) in the step subshell (see inStepSubshell) with
 * no variables of a parent Claude Code session, no inherited login or credential override
 * (CLAUDE_ACCOUNT_VARIABLES), the repo's bin/ first on PATH (so a template can name `claude-step`
 * without a path) and CLAUDE_STEP_NODE set to this server's node (the wrapper runs the Stop hook
 * with it). The runner's env export line comes after both `unset` lines, so the step runs exactly
 * the runner's login: a personal runner sets CLAUDE_CONFIG_DIR again, a work runner has none.
 * A batch step also loses the tmux client variables (TMUX_CLIENT_VARIABLES). The interactive driver
 * keeps them: claude-step and its Stop hook address the step's own pane.
 */
export function withClaudeStepEnvironment(command: string, driver: Driver): string {
  return inStepSubshell(
    command,
    [PARENT_SESSION_VARIABLES, CLAUDE_ACCOUNT_VARIABLES, ...(driver === 'interactive' ? [] : [TMUX_CLIENT_VARIABLES])],
    [`export PATH=${singleQuote(BIN_DIR)}:"$PATH" CLAUDE_STEP_NODE=${singleQuote(process.execPath)}`],
  );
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

/** The last `"type":"result"` event: `claude -p` ends each wake of the main loop with one. */
function lastResult(events: Record<string, unknown>[]): Record<string, unknown> | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'result') return events[i];
  return undefined;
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
  const result = lastResult(events)?.result;
  if (typeof result === 'string') return result;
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

/** Whether an event belongs to the main loop: a subagent's has `parent_tool_use_id` (stream-json) or `isSidechain` (transcript). */
function isMain(event: Record<string, unknown>): boolean {
  return !event.parent_tool_use_id && event.isSidechain !== true;
}

function resetInstant(seconds: unknown): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const at = new Date(seconds * 1000);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

export function extractClaudeFailure(log: string): AgentFailure | undefined {
  const events = jsonEvents(log).filter(isMain);
  let end = events.length - 1;
  while (end >= 0 && events[end].type !== 'result') end--;
  if (end < 0 || events.slice(end + 1).some((e) => e.type === 'user' || e.type === 'assistant')) return undefined;
  const result = events[end];
  const limit = result.api_error === 'usage_limit_reached' || (result.api_error_status === 429 && result.api_error_type === 'rate_limit_error');
  if (result.is_error !== true || !limit) return undefined;
  const session = (e: Record<string, unknown>) => (typeof e.session_id === 'string' && e.session_id !== '' ? e.session_id : undefined);
  let resetAt: string | undefined;
  for (let i = end - 1; i >= 0 && events[i].type !== 'result'; i--) {
    const event = events[i];
    const info = isRecord(event.rate_limit_info) ? event.rate_limit_info : undefined;
    if (event.type !== 'rate_limit_event' || info?.status !== 'rejected') continue;
    if (session(event) !== undefined && session(result) !== undefined && session(event) !== session(result)) continue;
    resetAt = resetInstant(info.resetsAt);
    break;
  }
  const text = typeof result.result === 'string' ? result.result.trim() : '';
  return { kind: 'usage_limit', message: text || 'Claude usage limit reached', ...(resetAt !== undefined ? { resetAt } : {}) };
}

/** A token count: a finite, non-negative number. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Claude's counts as TokenUsage. Claude counts cache reads and cache writes apart from the fresh
 * input, so `input` is the sum of the three; `cached` is the reads, `cacheWrite` the writes.
 * Undefined when the fresh input or the output is not a count.
 */
function claudeTokens(fresh: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown): TokenUsage | undefined {
  const input = tokenCount(fresh);
  const out = tokenCount(output);
  if (input === undefined || out === undefined) return undefined;
  const cached = tokenCount(cacheRead);
  const written = tokenCount(cacheWrite);
  const tokens: TokenUsage = { input: input + (cached ?? 0) + (written ?? 0), output: out };
  if (cached !== undefined) tokens.cached = cached;
  if (written !== undefined) tokens.cacheWrite = written;
  return tokens;
}

/** A `usage` object of a result event or of a message. */
function usageTokens(usage: unknown): TokenUsage | undefined {
  if (!isRecord(usage)) return undefined;
  return claudeTokens(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
}

/** A result's `modelUsage`, summed over its models. Undefined when one model's counts are not usable. */
function modelUsageTokens(modelUsage: unknown): TokenUsage | undefined {
  if (!isRecord(modelUsage)) return undefined;
  const models: TokenUsage[] = [];
  for (const m of Object.values(modelUsage)) {
    const tokens = isRecord(m) ? claudeTokens(m.inputTokens, m.outputTokens, m.cacheReadInputTokens, m.cacheCreationInputTokens) : undefined;
    if (tokens === undefined) return undefined;
    models.push(tokens);
  }
  return sumTokens(models);
}

/**
 * The assistant records of a session transcript (they carry `isSidechain`; stream-json events do not,
 * and their output counts are placeholders), summed once per `message.id`: every content block of a
 * message is its own record with the message's usage repeated.
 */
function transcriptTokens(events: Record<string, unknown>[]): TokenUsage | undefined {
  const messages = new Map<string, TokenUsage>();
  for (const event of events) {
    if (event.type !== 'assistant' || typeof event.isSidechain !== 'boolean' || !isRecord(event.message)) continue;
    const { id, usage } = event.message;
    if (typeof id !== 'string' || messages.has(id)) continue;
    const tokens = usageTokens(usage);
    if (tokens !== undefined) messages.set(id, tokens);
  }
  return messages.size === 0 ? undefined : sumTokens(messages.values());
}

/**
 * The session total from a log: the last result's `modelUsage` (subagents and earlier attempts are in
 * it; its `usage` on an older claude), or with no result, the transcript's messages. Undefined when not
 * usable, when there is none (a killed `claude -p`) or when it is all zero (a limit or login crash).
 */
export function extractClaudeSessionTokens(log: string): TokenUsage | undefined {
  const events = jsonEvents(log);
  const result = lastResult(events);
  let total: TokenUsage | undefined;
  if (result === undefined) total = transcriptTokens(events);
  else total = result.modelUsage === undefined ? usageTokens(result.usage) : modelUsageTokens(result.modelUsage);
  return total === undefined || (total.input === 0 && total.output === 0) ? undefined : total;
}

/**
 * `templates` render the runner's templates (see createHarnessAdapters); the adapter wraps both
 * in withClaudeStepEnvironment.
 */
export function createClaudeAdapter(templates: RunnerTemplates): HarnessAdapter {
  return {
    kind: 'claude',
    command: (inv, runner) => withClaudeStepEnvironment(templates.command(inv, runner), runner.driver),
    resumeCommand(inv, runner, session) {
      const command = templates.resumeCommand(inv, runner, session);
      return command === undefined ? undefined : withClaudeStepEnvironment(command, runner.driver);
    },
    async readFailure(inv) {
      try {
        return extractClaudeFailure(await readFile(inv.logFile, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },
    async readSession(inv) {
      return (await sessionFromStopHook(inv)) ?? (await sessionFromLog(inv));
    },
    async readLastMessage(inv) {
      return (await messageFromStopHook(inv)) ?? (await messageFromLog(inv));
    },
    async readSessionTokens(inv) {
      const log = await readIfExists(inv.logFile);
      return log === undefined ? undefined : extractClaudeSessionTokens(log);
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

/** Fallback when the hook wrote nothing: the transcript (or a stream-json log). */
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
