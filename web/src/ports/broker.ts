// The web's input port to the broker (shared/broker.ts). Components reach it through useBroker();
// only main.tsx picks the adapter (adapters/brokerHttp.ts), and tests hand in a fake.
import type { AccountAvailability, AssignmentRecord, Catalog, CostReport } from '../../../shared/broker';

export interface BrokerPort {
  /** The models, harnesses and accounts the broker knows. Changes only with a broker restart. */
  catalog(): Promise<Catalog>;
  /** What is left on each account. `refresh` reads the providers again instead of the broker's cache. */
  availability(refresh?: boolean): Promise<AccountAvailability[]>;
  /** The latest assignments with their reports, newest first. */
  assignments(limit: number): Promise<AssignmentRecord[]>;
  /** See CostReport: succeeded attempts that finished in the range, at today's prices. */
  costs(range: { since: string; until: string }): Promise<CostReport>;
}
