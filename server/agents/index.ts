import { AGENT_IDS } from '../../shared/types';
import type { AgentId } from '../../shared/types';
import type { AgentAdapter, AgentInvocation, AgentRegistry, AppConfig } from '../interfaces';
import { createClaudeAdapter } from './claude';
import { createCodexAdapter } from './codex';

export { createScriptRunner } from './script';

const PLACEHOLDER = /\{(prompt_file|log_file|last_message_file|cwd)\}/g;

/**
 * Replaces every {prompt_file} {log_file} {last_message_file} {cwd} in a command
 * template. Values are inserted verbatim (the template owns the quoting) in a single
 * pass, so placeholder-like text inside a value is never expanded again.
 */
export function renderCommand(template: string, inv: AgentInvocation): string {
  const values: Record<string, string> = {
    prompt_file: inv.promptFile,
    log_file: inv.logFile,
    last_message_file: inv.lastMessageFile,
    cwd: inv.cwd,
  };
  return template.replace(PLACEHOLDER, (_match, key: string) => values[key]);
}

export function createAgentRegistry(config: AppConfig): AgentRegistry {
  const commandFor =
    (id: AgentId) =>
    (inv: AgentInvocation): string => {
      const template = config.agents?.[id]?.command;
      if (typeof template !== 'string' || template.trim() === '') {
        throw new Error(`No command configured for agent ${id}`);
      }
      return renderCommand(template, inv);
    };

  const adapters: Record<AgentId, AgentAdapter> = {
    claude: createClaudeAdapter(commandFor('claude')),
    codex: createCodexAdapter(commandFor('codex')),
  };

  return {
    get(id) {
      if (!Object.hasOwn(adapters, id)) throw new Error(`Unknown agent: ${String(id)}`);
      return adapters[id];
    },
    ids() {
      return [...AGENT_IDS];
    },
  };
}
