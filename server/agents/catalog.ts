// The agents and models the runner can use, served from config.json. Owns the rule for
// which of a step's settings (model, effort, driver) reach the agent that actually serves it.

import { AGENT_IDS, DRIVERS, EFFORT_LEVELS } from '../../shared/types';
import type { Agent, AgentId, Model, ModelSettings } from '../../shared/types';
import type { AgentCatalog, AgentConfig, AppConfig } from '../interfaces';

function toModel(entry: AgentConfig['models'][number]): Model {
  if (typeof entry === 'string') return { id: entry };
  return entry.label ? { id: entry.id, label: entry.label } : { id: entry.id };
}

function toAgent(id: AgentId, cfg: AgentConfig): Agent {
  const listed = cfg.efforts ?? [];
  return {
    id,
    label: cfg.label || id,
    // Ascending, whatever order config.json lists them in; unknown levels are dropped.
    efforts: EFFORT_LEVELS.filter((effort) => listed.includes(effort)),
    models: (cfg.models ?? []).map(toModel),
    // In DRIVERS order, whatever order config.json lists them in.
    drivers: DRIVERS.filter((driver) => cfg.drivers?.[driver] !== undefined),
    defaultDriver: cfg.defaultDriver,
  };
}

function copy(agent: Agent): Agent {
  return { ...agent, efforts: [...agent.efforts], models: agent.models.map((m) => ({ ...m })), drivers: [...agent.drivers] };
}

export function createCatalog(config: AppConfig): AgentCatalog {
  const agents = AGENT_IDS.filter((id) => config.agents?.[id] !== undefined).map((id) => toAgent(id, config.agents[id]));
  const byId = new Map(agents.map((agent) => [agent.id, agent]));

  return {
    all() {
      return agents.map(copy);
    },

    get(id) {
      const agent = byId.get(id);
      return agent && copy(agent);
    },

    /**
     * A model id belongs to the step's preferred agent, so a fallback agent runs its own
     * default model. An effort travels to whichever agent serves the step, if that agent
     * lists it; otherwise the agent runs at its default effort. A driver travels the same
     * way, but is always set: the serving agent's default when it does not offer the step's.
     */
    settingsFor(step, agent) {
      const settings: ModelSettings = {};
      if (step.kind === 'script') return settings;
      const served = byId.get(agent);
      if (step.model && agent === step.agent) settings.model = step.model;
      if (step.effort && served?.efforts.includes(step.effort)) settings.effort = step.effort;
      const driver = step.driver && served?.drivers.includes(step.driver) ? step.driver : served?.defaultDriver;
      if (driver) settings.driver = driver;
      return settings;
    },
  };
}
