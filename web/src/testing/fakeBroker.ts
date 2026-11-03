// The broker as a test sees it: a BrokerPort that answers from memory, and a small catalog.
import type { AccountAvailability, AssignmentRecord, Catalog, Effort } from '../../../shared/broker';
import type { BrokerPort } from '../ports/broker';

const ALL: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Two providers with two models each. The models' efforts differ, so a menu built for the wrong
 * model is plain to see: fable and opus have every effort, gpt-6-astra stops at xhigh, gpt-6-luna at medium.
 */
export const CATALOG: Catalog = {
  models: [
    { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ALL },
    { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ALL },
    { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', efforts: ['low', 'medium'] },
  ],
  harnesses: [
    {
      id: 'claude',
      kind: 'claude',
      label: 'Claude Code',
      drivers: ['batch', 'interactive'],
      defaultDriver: 'batch',
      capabilities: ['interactive', 'resume'],
      models: { fable: { id: 'fable', efforts: ALL }, opus: { id: 'opus', efforts: ALL } },
    },
    {
      id: 'codex',
      kind: 'codex',
      label: 'Codex',
      drivers: ['batch'],
      defaultDriver: 'batch',
      capabilities: ['resume'],
      models: {
        'gpt-6-astra': { id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
        'gpt-6-luna': { id: 'gpt-6-luna', efforts: ['low', 'medium'] },
      },
    },
  ],
  accounts: [
    { id: 'claude-work', label: 'Claude (work)', provider: 'anthropic', serves: ['work'], harnesses: ['claude'] },
    { id: 'claude-personal', label: 'Claude (personal)', provider: 'anthropic', serves: ['personal'], harnesses: ['claude'] },
    { id: 'chatgpt', label: 'ChatGPT', provider: 'openai', serves: ['work', 'personal'], harnesses: ['codex'] },
  ],
};

export interface FakeBroker extends BrokerPort {
  /** How many times the catalog was read. */
  catalogReads(): number;
  /** How many times the availability was asked for, and how many of those asked the broker to read the providers. */
  availabilityReads(): { total: number; refreshes: number };
}

/** A broker that answers `catalog`, `availability` and `assignments` as given. */
export function fakeBroker(
  catalog: Catalog = CATALOG,
  availability: AccountAvailability[] = [],
  assignments: AssignmentRecord[] = [],
): FakeBroker {
  let reads = 0;
  const usage = { total: 0, refreshes: 0 };
  return {
    catalog: async () => {
      reads += 1;
      return catalog;
    },
    availability: async (refresh) => {
      usage.total += 1;
      if (refresh === true) usage.refreshes += 1;
      return availability;
    },
    assignments: async (limit) => assignments.slice(0, limit),
    costs: async (range) => ({ ...range, accounts: [], models: [] }),
    catalogReads: () => reads,
    availabilityReads: () => ({ ...usage }),
  };
}
