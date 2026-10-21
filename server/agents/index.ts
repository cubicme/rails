import { AGENT_IDS } from '../../shared/types';
import type { AgentId, ModelSettings } from '../../shared/types';
import type { AgentAdapter, AgentInvocation, AgentRegistry, AppConfig } from '../interfaces';
import { claudeModelArgs, createClaudeAdapter } from './claude';
import { codexModelArgs, createCodexAdapter } from './codex';

export { createScriptRunner } from './script';

const PLACEHOLDER = /\{(prompt_file|log_file|last_message_file|cwd|model_args|session)\}/g;
const MODEL_ARGS = '{model_args}';

/** A resume token goes into the command line inside double quotes, so only these characters are let through. */
const SESSION_TOKEN = /^[A-Za-z0-9_-]+$/;

/**
 * Replaces every {prompt_file} {log_file} {last_message_file} {cwd} {model_args} in a
 * command template, and {session} when a session is given (otherwise it is left as is).
 * Values are inserted verbatim (the template owns the quoting of paths; `modelArgs` is
 * already quoted) in a single pass, so placeholder-like text inside a value is never
 * expanded again.
 */
export function renderCommand(template: string, inv: AgentInvocation, modelArgs = '', session?: string): string {
  const values: Record<string, string | undefined> = {
    prompt_file: inv.promptFile,
    log_file: inv.logFile,
    last_message_file: inv.lastMessageFile,
    cwd: inv.cwd,
    model_args: modelArgs,
    session,
  };
  return template.replace(PLACEHOLDER, (match, key: string) => values[key] ?? match);
}

type Templates = Pick<AgentAdapter, 'command' | 'resumeCommand'>;

export function createAgentRegistry(config: AppConfig): AgentRegistry {
  /** The `command` and `resumeCommand` of agent `id`: the driver's templates, rendered with its model args. */
  const templatesFor = (id: AgentId, modelArgsFor: (settings: ModelSettings) => string): Templates => {
    /** The driver the settings name, else the agent's default, and its templates when the agent has it. */
    const driverOf = (settings: ModelSettings) => {
      const agent = config.agents?.[id];
      const driver = settings.driver ?? agent?.defaultDriver;
      return { driver, templates: driver === undefined ? undefined : agent?.drivers?.[driver] };
    };
    const render = (where: string, template: string, inv: AgentInvocation, settings: ModelSettings, session?: string) => {
      const modelArgs = modelArgsFor(settings);
      if (modelArgs !== '' && !template.includes(MODEL_ARGS)) {
        throw new Error(`${where} has no ${MODEL_ARGS} placeholder, so the step's model and effort cannot be applied`);
      }
      return renderCommand(template, inv, modelArgs, session);
    };
    return {
      command(inv, settings) {
        const { driver, templates } = driverOf(settings);
        if (templates === undefined) throw new Error(`agents.${id} has no ${driver ?? 'default'} driver`);
        return render(`agents.${id}.drivers.${driver}.command`, templates.command, inv, settings);
      },
      resumeCommand(inv, settings, session) {
        const { driver, templates } = driverOf(settings);
        if (templates?.resume === undefined || !SESSION_TOKEN.test(session)) return undefined;
        return render(`agents.${id}.drivers.${driver}.resume`, templates.resume, inv, settings, session);
      },
    };
  };

  const adapters: Record<AgentId, AgentAdapter> = {
    claude: createClaudeAdapter(templatesFor('claude', claudeModelArgs)),
    codex: createCodexAdapter(templatesFor('codex', codexModelArgs)),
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
