// Harness adapters: one per HarnessKind. The broker hands rails a Runner (command templates, model
// flags, the account's env); an adapter renders it for one step's files and reads what the harness
// wrote. Adapters know nothing about tmux, the engine, the store or the broker, and never log.

import type { HarnessKind, Runner } from '../../shared/broker';
import type { AgentInvocation, HarnessAdapter, HarnessAdapters } from '../interfaces';
import { createClaudeAdapter } from './claude';
import { createCodexAdapter } from './codex';
import { singleQuote } from './shell';

const PLACEHOLDER = /\{(prompt_file|log_file|last_message_file|cwd|model_args|session)\}/g;
const MODEL_ARGS = '{model_args}';

/** A resume token goes into the command line inside double quotes, so only these characters are let through. */
const SESSION_TOKEN = /^[A-Za-z0-9_-]+$/;

/** A plain environment variable name. The broker checks it too; an export line never takes anything else. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Replaces every {prompt_file} {log_file} {last_message_file} {cwd} {model_args} in a command
 * template, and {session} when a session is given (otherwise it is left as is). Values are
 * inserted verbatim (the template owns the quoting of paths; `modelArgs` is already quoted) in a
 * single pass, so placeholder-like text inside a value is never expanded again.
 *
 * When `env` has keys, the command is preceded by one line `export K='v' K2='v2'`. Values are
 * single-quoted, so a value can never add a command; a key that is not a plain variable name throws.
 */
export function renderCommand(
  template: string,
  inv: AgentInvocation,
  modelArgs: string,
  env: Record<string, string>,
  session?: string,
): string {
  const values: Record<string, string | undefined> = {
    prompt_file: inv.promptFile,
    log_file: inv.logFile,
    last_message_file: inv.lastMessageFile,
    cwd: inv.cwd,
    model_args: modelArgs,
    session,
  };
  const command = template.replace(PLACEHOLDER, (match, key: string) => values[key] ?? match);
  const entries = Object.entries(env);
  if (entries.length === 0) return command;
  const assignments = entries.map(([key, value]) => {
    if (!ENV_NAME.test(key)) throw new Error(`runner env has an invalid variable name: ${JSON.stringify(key)}`);
    return `${key}=${singleQuote(value)}`;
  });
  return `export ${assignments.join(' ')}\n${command}`;
}

/** The runner's own templates, rendered. Every kind starts here; the claude adapter wraps the result. */
export type RunnerTemplates = Pick<HarnessAdapter, 'command' | 'resumeCommand'>;

/**
 * Renders one of the runner's templates. The broker always passes a model, so a template without
 * {model_args} is refused rather than silently running the CLI's default model.
 */
function renderRunner(which: 'command' | 'resume command', template: string, inv: AgentInvocation, runner: Runner, session?: string): string {
  if (runner.modelArgs !== '' && !template.includes(MODEL_ARGS)) {
    throw new Error(`${runner.harness} ${runner.driver} ${which} has no ${MODEL_ARGS} placeholder, so the runner's model cannot be applied`);
  }
  return renderCommand(template, inv, runner.modelArgs, runner.env, session);
}

const runnerTemplates: RunnerTemplates = {
  command: (inv, runner) => renderRunner('command', runner.command.run, inv, runner),
  resumeCommand(inv, runner, session) {
    const template = runner.command.resume;
    if (template === undefined || !SESSION_TOKEN.test(session)) return undefined;
    return renderRunner('resume command', template, inv, runner, session);
  },
};

export function createHarnessAdapters(): HarnessAdapters {
  const adapters: Partial<Record<HarnessKind, HarnessAdapter>> = {
    claude: createClaudeAdapter(runnerTemplates),
    codex: createCodexAdapter(runnerTemplates),
  };
  return {
    get(kind) {
      const adapter = Object.hasOwn(adapters, kind) ? adapters[kind] : undefined;
      if (adapter !== undefined) return adapter;
      if (kind === 'pi') throw new Error('harness kind pi has no adapter yet');
      throw new Error(`Unknown harness kind: ${String(kind)}`);
    },
  };
}
