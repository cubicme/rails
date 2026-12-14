// The shape of broker.json once loaded (broker/config.ts validates it and returns this).
// Types only. The loader expands a leading `~/` in every path (env values, configDir, authFile,
// dataDir) to the home directory, so everything downstream sees absolute paths.

import type { Audience, Capability, Driver, HarnessKind, HarnessModel, ModelPrice, ProviderId } from '../shared/broker';

/**
 * Bash templates of one driver. Placeholders: {prompt_file} {log_file} {last_message_file} {cwd}
 * {model_args}; `resume` also has {session} and continues a session. Only a resume template may use
 * {session}. Rails renders them; the broker never runs them.
 */
export interface DriverTemplates {
  command: string;
  resume?: string;
}

export interface HarnessConfig {
  kind: HarnessKind;
  label: string;
  /** Non-empty. */
  drivers: Partial<Record<Driver, DriverTemplates>>;
  /** One of `drivers`. */
  defaultDriver: Driver;
  capabilities: Capability[];
  /** Canonical model id -> how this harness runs it. Every key is a model in `models`. */
  models: Record<string, HarnessModel>;
}

export interface ModelConfig {
  /** Canonical id; matches MODEL_ID (letters, digits and . _ : / [ ] -, at most 100 characters). */
  id: string;
  provider: ProviderId;
  label: string;
  /** Each rate >= 0. Absent: the model is not priced. */
  price?: ModelPrice;
  /**
   * Another model in `models`, tried once when no account can run this one. Never followed further,
   * so a pair (opus -> astra -> opus) is fine. Private to the broker: the catalog never shows it.
   */
  fallback?: string;
}

/** Where an account's usage is read from. */
export type UsageConfig =
  /** The Claude OAuth usage endpoint with the keychain token of the login kept under `configDir` (absent: ~/.claude). */
  | { kind: 'claude-oauth'; configDir?: string }
  /** The ChatGPT usage endpoint with the token in `authFile` (absent: ~/.codex/auth.json). */
  | { kind: 'codex'; authFile?: string };

export interface AccountConfig {
  id: string;
  label: string;
  provider: ProviderId;
  /** Non-empty. */
  serves: Audience[];
  /** Non-empty; every entry is a harness in `harnesses` whose models include one of this provider. */
  harnesses: string[];
  /** Environment a command needs to run as this login (CLAUDE_CONFIG_DIR). Keys are [A-Z_][A-Z0-9_]*. */
  env: Record<string, string>;
  usage: UsageConfig;
}

export interface BrokerConfig {
  /** 1..65535; default 3002. The HTTP server binds 127.0.0.1 only. */
  port: number;
  /** How long a usage read is reused; default 300000 (5 min). */
  usageTtlMs: number;
  /** Bound of one usage read, keychain included; default 5000. */
  usageTimeoutMs: number;
  /** Directory of the sqlite database `broker.sqlite`; default `<repo>/data/broker`. */
  dataDir: string;
  /** In preference order. Ids unique. */
  models: ModelConfig[];
  /** In preference order (object key order). */
  harnesses: Record<string, HarnessConfig>;
  /** In preference order. Ids unique. */
  accounts: AccountConfig[];
}
