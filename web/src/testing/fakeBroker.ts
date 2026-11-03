// The broker as a test sees it: a BrokerPort that answers from memory, and a small catalog.
import type { AccountAvailability, AssignmentRecord, Catalog, CostReport, Effort } from '../../../shared/broker';
import type { BrokerPort } from '../ports/broker';

const ALL: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Two providers with two models each. The models' efforts differ, so a menu built for the wrong
 * model is plain to see: fable and opus have every effort, gpt-6-astra stops at xhigh, gpt-6-luna at medium.
 * Every model but gpt-6-luna has a list price (USD per million tokens): gpt-6-luna's cost is unknown.
 */
export const CATALOG: Catalog = {
  models: [
    { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ALL, price: { input: 10, cached: 0.25, cacheWrite: 20, output: 50 } },
    { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ALL, price: { input: 5, cached: 0.5, cacheWrite: 10, output: 25 } },
    {
      id: 'gpt-6-astra',
      provider: 'openai',
      label: 'GPT-6 Astra',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      price: { input: 1, cached: 0.05, cacheWrite: 0, output: 5 },
    },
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
  /** How many times the costs were asked for. */
  costReads(): number;
}

export interface FakeBrokerOptions {
  /** Answers `costs`; it may fail or wait. Default: nothing counted in the range. */
  costs?: BrokerPort['costs'];
}

/**
 * A broker that answers `catalog`, `availability`, `assignments` and `costs` as given. Each
 * availability answer is a new array, as each HTTP answer is.
 */
export function fakeBroker(
  catalog: Catalog = CATALOG,
  availability: AccountAvailability[] = [],
  assignments: AssignmentRecord[] = [],
  { costs = async (range): Promise<CostReport> => ({ ...range, accounts: [], models: [] }) }: FakeBrokerOptions = {},
): FakeBroker {
  let reads = 0;
  const usage = { total: 0, refreshes: 0 };
  let costReads = 0;
  return {
    catalog: async () => {
      reads += 1;
      return catalog;
    },
    availability: async (refresh) => {
      usage.total += 1;
      if (refresh === true) usage.refreshes += 1;
      return [...availability];
    },
    assignments: async (limit) => assignments.slice(0, limit),
    costs: (range) => {
      costReads += 1;
      return costs(range);
    },
    catalogReads: () => reads,
    availabilityReads: () => ({ ...usage }),
    costReads: () => costReads,
  };
}
