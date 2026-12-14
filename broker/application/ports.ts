// Ports of the broker. The HTTP layer talks only to the input port. The application service
// talks to the outside world only through the output ports. Infra adapters implement them.
//
//   infra/http ──> BrokerService (input port)
//   BrokerService impl (application/broker.ts) ──> domain (pure) + output ports
//   infra/usage/*, infra/assignments.ts ──> implement UsageSource, AssignmentStore
//
// Idempotency: `requestRunner` with a key seen before returns the stored assignment, before any
// validation. Serialization: the service runs decide+store as one step in a queue, so requests are
// decided one after the other and a key is never stored twice.

import type {
  AccountAvailability,
  Assignment,
  AssignmentRecord,
  AttemptReport,
  Catalog,
  CostReport,
  Runner,
  RunnerRequest,
} from '../../shared/broker';

// ---------------------------------------------------------------------------
// Input port
// ---------------------------------------------------------------------------

export interface BrokerService {
  catalog(): Catalog;
  /**
   * Usage of every account. Served from the cache while it is younger than `usageTtlMs`;
   * `refresh` reads every account again. Accounts are read in parallel, each under its own
   * timeout; one slow account never delays the others. An account whose usage cannot be read
   * gets `error` and empty windows. Never throws.
   */
  availability(options?: { refresh?: boolean }): Promise<AccountAvailability[]>;
  /**
   * Validates the request (400 problems: unknown model, effort the model has no harness for,
   * malformed needs, pin or blocked, blocked with a pin) then decides with the current availability
   * and, when no account can run the model, its fallback model. Stores and returns the
   * assignment. The same key returns the stored assignment without deciding again.
   */
  requestRunner(request: RunnerRequest): Promise<Assignment>;
  /** 404 when unknown. */
  runner(assignmentId: string): Promise<Runner | undefined>;
  /** Stores the report on its assignment; a repeat replaces. False when the assignment is unknown. */
  report(assignmentId: string, report: AttemptReport): Promise<boolean>;
  /** Newest first. */
  assignments(limit: number): Promise<AssignmentRecord[]>;
  /** See CostReport. */
  costs(range: { since: string; until: string }): Promise<CostReport>;
}

// ---------------------------------------------------------------------------
// Output ports
// ---------------------------------------------------------------------------

/**
 * Reads one account's usage from its provider. One implementation per usage kind
 * (claude-oauth, codex). A credential is read, used for one request and dropped; it is never
 * returned, logged or stored.
 */
export interface UsageSource {
  /** Throws with a one-line reason when usage cannot be read. `signal` bounds the read. */
  fetch(signal: AbortSignal): Promise<Omit<AccountAvailability, 'accountId' | 'fetchedAt' | 'error'>>;
}

/**
 * The availability of every configured account, read through the usage cache (infra/usage/cache.ts):
 * served from the cache while young enough, read again on `refresh`, each account under its own
 * timeout. An account whose read failed has `error` and empty windows. Never throws.
 */
export interface UsageReader {
  read(options?: { refresh?: boolean }): Promise<AccountAvailability[]>;
}

/** Thrown by `requestRunner` for a request the broker cannot act on. The HTTP layer answers 400 with the problems. */
export class InvalidRequest extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid runner request: ${problems.join('; ')}`);
    this.name = 'InvalidRequest';
    this.problems = problems;
  }
}

/** Kept assignments. Append-only; a report updates one record. */
export interface AssignmentStore {
  byKey(key: string): Promise<AssignmentRecord | undefined>;
  byId(assignmentId: string): Promise<AssignmentRecord | undefined>;
  /** Refuses (throws) when the key or the assignment id is already stored. */
  add(record: AssignmentRecord): Promise<void>;
  /** False when the assignment is unknown. */
  setReport(assignmentId: string, report: AttemptReport): Promise<boolean>;
  list(limit: number): Promise<AssignmentRecord[]>;
  /** Records whose report finished in [since, until) (ISO times). */
  reportedBetween(since: string, until: string): Promise<AssignmentRecord[]>;
}

export interface Clock {
  now(): Date;
}

export interface Ids {
  /** A new unique assignment id. */
  next(): string;
}
