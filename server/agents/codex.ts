// Codex CLI adapter. The configured command runs `codex exec ... -o {last_message_file}`,
// so the final message is read from that file rather than parsed from the log.

import { readFile } from 'node:fs/promises';
import type { ModelSettings } from '../../shared/types';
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

/** `command` renders the configured template (see createAgentRegistry). */
export function createCodexAdapter(command: AgentAdapter['command']): AgentAdapter {
  return {
    id: 'codex',
    command,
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
