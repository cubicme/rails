import { useEffect, useState } from 'react';
import type { Agent } from '../../../shared/types';
import { api, errorMessage } from '../api';

/** The catalog comes from config.json and only changes with a server restart, so it is fetched once per page load. */
let cached: Promise<Agent[]> | undefined;

function loadAgents(): Promise<Agent[]> {
  cached ??= api.listAgents().catch((err: unknown) => {
    cached = undefined; // let the next mount retry
    throw err;
  });
  return cached;
}

export interface AgentsState {
  /** Undefined while loading or after a failure. */
  agents: Agent[] | undefined;
  error: string | undefined;
}

/** `GET /agents`, shared by every component on the page. */
export function useAgents(): AgentsState {
  const [state, setState] = useState<AgentsState>({ agents: undefined, error: undefined });

  useEffect(() => {
    let cancelled = false;
    loadAgents().then(
      (agents) => !cancelled && setState({ agents, error: undefined }),
      (err) => !cancelled && setState({ agents: undefined, error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
