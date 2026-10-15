// Codex CLI adapter. The configured command runs `codex exec ... -o {last_message_file}`,
// so the final message is read from that file rather than parsed from the log.

import { readFile } from 'node:fs/promises';
import type { AgentAdapter, AgentInvocation } from '../interfaces';

/** `command` renders the configured template (see createAgentRegistry). */
export function createCodexAdapter(command: (inv: AgentInvocation) => string): AgentAdapter {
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
