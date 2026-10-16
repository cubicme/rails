// Per-step model and effort: which settings a dispatch gets, and which model names are safe.

import type { AgentId, ModelSettings, Step } from '../shared/types';

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;

/** Model aliases and ids such as `opus`, `claude-opus-5-5[1m]` or `gpt-5.5`. No spaces or shell syntax. */
export function isModelName(value: string): boolean {
  return MODEL_NAME.test(value);
}

/**
 * Settings for the agent that serves `step`. A model name belongs to the step's
 * preferred agent, so a fallback agent runs its own default model. Effort is portable.
 */
export function settingsForAgent(step: Step, agent: AgentId): ModelSettings {
  const settings: ModelSettings = {};
  if (step.model && agent === step.agent) settings.model = step.model;
  if (step.effort) settings.effort = step.effort;
  return settings;
}
