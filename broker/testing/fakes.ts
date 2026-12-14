// In-memory fakes of the broker's output ports, and a small broker config, for tests only.

import type { AccountAvailability, AssignmentRecord, AttemptReport, UsageWindow } from '../../shared/broker';
import type { AssignmentStore, Clock, Ids, UsageReader, UsageSource } from '../application/ports';
import type { BrokerConfig } from '../config.types';

/** The time every fake starts at. */
export const TEST_NOW = '2026-11-02T09:00:00.000Z';

/**
 * A broker config like broker.json, small: claude and codex, two Claude logins (work and personal)
 * and one ChatGPT login that serves both. Paths are already absolute, as the loader leaves them.
 * A fresh copy on every call, so a test may change it.
 */
export function testConfig(): BrokerConfig {
  return {
    port: 3002,
    usageTtlMs: 300_000,
    usageTimeoutMs: 5_000,
    dataDir: '/tmp/rails-broker-test',
    models: [
      { id: 'fable', provider: 'anthropic', label: 'Fable' },
      { id: 'opus', provider: 'anthropic', label: 'Opus' },
      { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra' },
      { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna' },
    ],
    harnesses: {
      claude: {
        kind: 'claude',
        label: 'Claude Code',
        drivers: {
          batch: {
            command: 'claude -p --output-format stream-json --verbose {model_args} < "{prompt_file}" | tee "{log_file}"',
            resume:
              'claude -p --output-format stream-json --verbose {model_args} --resume "{session}" < "{prompt_file}" | tee "{log_file}"',
          },
          interactive: {
            command: 'claude-step "{prompt_file}" "{last_message_file}" "{log_file}" {model_args}',
            resume: 'claude-step "{prompt_file}" "{last_message_file}" "{log_file}" {model_args} --resume "{session}"',
          },
        },
        defaultDriver: 'batch',
        capabilities: ['interactive', 'resume'],
        models: {
          fable: { id: 'fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          opus: { id: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        },
      },
      codex: {
        kind: 'codex',
        label: 'Codex',
        drivers: {
          batch: {
            command: 'codex exec --json {model_args} -o "{last_message_file}" - < "{prompt_file}" | tee "{log_file}"',
            resume:
              'codex exec resume --json {model_args} -o "{last_message_file}" "{session}" - < "{prompt_file}" | tee "{log_file}"',
          },
        },
        defaultDriver: 'batch',
        capabilities: ['resume'],
        models: {
          'gpt-6-astra': { id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
          'gpt-6-luna': { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high'] },
        },
      },
    },
    accounts: [
      {
        id: 'claude-work',
        label: 'Claude (work)',
        provider: 'anthropic',
        serves: ['work'],
        harnesses: ['claude'],
        env: {},
        usage: { kind: 'claude-oauth' },
      },
      {
        id: 'claude-personal',
        label: 'Claude (personal)',
        provider: 'anthropic',
        serves: ['personal'],
        harnesses: ['claude'],
        env: { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' },
        usage: { kind: 'claude-oauth', configDir: '/Users/test/.claude-personal' },
      },
      {
        id: 'chatgpt',
        label: 'ChatGPT',
        provider: 'openai',
        serves: ['work', 'personal'],
        harnesses: ['codex'],
        env: {},
        usage: { kind: 'codex', authFile: '/Users/test/.codex/auth.json' },
      },
    ],
  };
}

export function fallbackConfig(): BrokerConfig {
  const config = testConfig();
  const targets: Record<string, string> = { fable: 'gpt-6-astra', opus: 'gpt-6-astra', 'gpt-6-astra': 'opus' };
  for (const model of config.models) if (targets[model.id]) model.fallback = targets[model.id];
  return config;
}

/** An exhausted window; the Session limit unless `overrides` say otherwise. */
export function exhaustedWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return { kind: 'session', label: 'Session', percent: 100, severity: 'critical', exhausted: true, ...overrides };
}

/** The scoped Fable week of a Claude login, exhausted. */
export function fableWeek(resetsAt?: string): UsageWindow {
  return exhaustedWindow({
    kind: 'weekly_scoped',
    label: 'Fable',
    scopeModel: 'Fable',
    ...(resetsAt ? { resetsAt } : {}),
  });
}

/** One account's availability: room everywhere unless `overrides` say otherwise. */
export function availabilityOf(
  accountId: string,
  overrides: Partial<Omit<AccountAvailability, 'accountId'>> = {},
): AccountAvailability {
  return { accountId, fetchedAt: TEST_NOW, windows: [], unavailableModels: [], ...overrides };
}

/** Lets a test hold a call until it says so. */
class Gate {
  private readonly waiting: (() => void)[] = [];
  get size(): number {
    return this.waiting.length;
  }
  wait(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  /** Removes a waiter that gave up (an aborted read). */
  drop(resolve: () => void): void {
    const i = this.waiting.indexOf(resolve);
    if (i >= 0) this.waiting.splice(i, 1);
  }
  push(resolve: () => void): void {
    this.waiting.push(resolve);
  }
  /** Lets the oldest held call go on. */
  release(): void {
    const next = this.waiting.shift();
    if (!next) throw new Error('nothing is waiting');
    next();
  }
}

/**
 * The availability of every account, set by the test. Every account starts with room. Counts reads
 * and keeps the `refresh` flag of each. With `hold`, each read waits for `release()`, so a test can
 * keep a request in the middle of its decision; the read returns the availability as it is then.
 */
export class FakeUsageReader implements UsageReader {
  readonly accounts = new Map<string, AccountAvailability>();
  reads = 0;
  /** The `refresh` flag of every read, in order. */
  readonly refreshes: boolean[] = [];
  hold = false;
  private readonly gate = new Gate();

  constructor(accountIds: string[] = testConfig().accounts.map((a) => a.id)) {
    for (const id of accountIds) this.accounts.set(id, availabilityOf(id));
  }

  /** Replaces one account's availability; fields not given mean room and no error. */
  set(accountId: string, overrides: Partial<Omit<AccountAvailability, 'accountId'>> = {}): this {
    this.accounts.set(accountId, availabilityOf(accountId, overrides));
    return this;
  }

  /** Adds an exhausted window to one account (the Session limit by default). */
  exhaust(accountId: string, window: UsageWindow = exhaustedWindow()): this {
    const current = this.accounts.get(accountId) ?? availabilityOf(accountId);
    this.accounts.set(accountId, { ...current, windows: [...current.windows, window] });
    return this;
  }

  /** Reads held right now. */
  get waiting(): number {
    return this.gate.size;
  }

  release(): void {
    this.gate.release();
  }

  async read(options?: { refresh?: boolean }): Promise<AccountAvailability[]> {
    this.reads += 1;
    this.refreshes.push(options?.refresh === true);
    if (this.hold) await this.gate.wait();
    return structuredClone([...this.accounts.values()]);
  }
}

type UsageResult = Awaited<ReturnType<UsageSource['fetch']>>;

/**
 * One account's usage source. Returns `result`, or throws `failure`. With `hold`, each fetch waits
 * for `release()` or for its signal to abort, like a keychain prompt nobody answers.
 */
export class FakeUsageSource implements UsageSource {
  result: UsageResult;
  failure?: string;
  hold = false;
  fetches = 0;
  readonly signals: AbortSignal[] = [];
  private readonly gate = new Gate();

  constructor(result: UsageResult = { windows: [], unavailableModels: [] }) {
    this.result = result;
  }

  /** Fetches held right now. */
  get waiting(): number {
    return this.gate.size;
  }

  release(): void {
    this.gate.release();
  }

  async fetch(signal: AbortSignal): Promise<UsageResult> {
    this.fetches += 1;
    this.signals.push(signal);
    if (this.hold) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error('usage read aborted'));
        const go = () => {
          signal.removeEventListener('abort', stop);
          resolve();
        };
        const stop = () => {
          this.gate.drop(go);
          reject(new Error('usage read aborted'));
        };
        signal.addEventListener('abort', stop, { once: true });
        this.gate.push(go);
      });
    }
    if (this.failure !== undefined) throw new Error(this.failure);
    return structuredClone(this.result);
  }
}

/** Assignments in memory, in the order they were added. Refuses a key or an id seen before, like the real store. */
export class MemoryAssignmentStore implements AssignmentStore {
  readonly records: AssignmentRecord[] = [];

  async byKey(key: string): Promise<AssignmentRecord | undefined> {
    const found = this.records.find((r) => r.key === key);
    return found && structuredClone(found);
  }

  async byId(assignmentId: string): Promise<AssignmentRecord | undefined> {
    const found = this.records.find((r) => idOf(r) === assignmentId);
    return found && structuredClone(found);
  }

  async add(record: AssignmentRecord): Promise<void> {
    if (this.records.some((r) => r.key === record.key)) {
      throw new Error(`an assignment with key ${record.key} is already stored`);
    }
    const id = idOf(record);
    if (id !== undefined && this.records.some((r) => idOf(r) === id)) {
      throw new Error(`an assignment with id ${id} is already stored`);
    }
    this.records.push(structuredClone(record));
  }

  async setReport(assignmentId: string, report: AttemptReport): Promise<boolean> {
    const found = this.records.find((r) => idOf(r) === assignmentId);
    if (!found) return false;
    found.report = structuredClone(report);
    return true;
  }

  /** Newest first. */
  async list(limit: number): Promise<AssignmentRecord[]> {
    return structuredClone([...this.records].reverse().slice(0, Math.max(0, limit)));
  }

  async reportedBetween(since: string, until: string): Promise<AssignmentRecord[]> {
    return structuredClone(
      this.records.filter((r) => r.report !== undefined && r.report.finishedAt >= since && r.report.finishedAt < until),
    );
  }
}

/** Only a runner has an id; a `none` answer is found by its key. */
function idOf(record: AssignmentRecord): string | undefined {
  return record.assignment.kind === 'runner' ? record.assignment.runner.assignmentId : undefined;
}

/** A clock that stands still until the test moves it. */
export class FixedClock implements Clock {
  current: Date;

  constructor(now: string | Date = TEST_NOW) {
    this.current = new Date(now);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(now: string | Date): void {
    this.current = new Date(now);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Ids a-1, a-2, ... in order. */
export class SequenceIds implements Ids {
  private count = 0;
  private readonly prefix: string;

  constructor(prefix = 'a-') {
    this.prefix = prefix;
  }

  next(): string {
    this.count += 1;
    return `${this.prefix}${this.count}`;
  }
}
