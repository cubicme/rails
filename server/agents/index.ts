import { AGENT_IDS } from '../../shared/types';
import type { AgentId, ModelSettings } from '../../shared/types';
import type { AgentAdapter, AgentInvocation, AgentRegistry, AppConfig } from '../interfaces';
import { claudeModelArgs, createClaudeAdapter } from './claude';
import { codexModelArgs, createCodexAdapter } from './codex';

export { createScriptRunner } from './script';

const PLACEHOLDER = /\{(prompt_file|log_file|last_message_file|cwd|model_args)\}/g;
const MODEL_ARGS = '{model_args}';

/**
 * Replaces every {prompt_file} {log_file} {last_message_file} {cwd} {model_args} in a
 * command template. Values are inserted verbatim (the template owns the quoting of paths;
 * `modelArgs` is already quoted) in a single pass, so placeholder-like text inside a value
 * is never expanded again.
 */
export function renderCommand(template: string, inv: AgentInvocation, modelArgs = ''): string {
  const values: Record<string, string> = {
    prompt_file: inv.promptFile,
    log_file: inv.logFile,
    last_message_file: inv.lastMessageFile,
    cwd: inv.cwd,
    model_args: modelArgs,
  };
  return template.replace(PLACEHOLDER, (_match, key: string) => values[key]);
}

export function createAgentRegistry(config: AppConfig): AgentRegistry {
  const commandFor =
    (id: AgentId, modelArgsFor: (settings: ModelSettings) => string) =>
    (inv: AgentInvocation, settings: ModelSettings): string => {
      const template = config.agents?.[id]?.command;
      if (typeof template !== 'string' || template.trim() === '') {
        throw new Error(`No command configured for agent ${id}`);
      }
      const modelArgs = modelArgsFor(settings);
      if (modelArgs !== '' && !template.includes(MODEL_ARGS)) {
        throw new Error(`agents.${id}.command has no ${MODEL_ARGS} placeholder, so the step's model and effort cannot be applied`);
      }
      return renderCommand(template, inv, modelArgs);
    };

  const adapters: Record<AgentId, AgentAdapter> = {
    claude: createClaudeAdapter(commandFor('claude', claudeModelArgs)),
    codex: createCodexAdapter(commandFor('codex', codexModelArgs)),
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
