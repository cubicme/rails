// The contract of the model broker.
//
// The broker is a separate service. It knows every provider, model, harness and account,
// reads how much of each account is used, and answers one question: "give me a runner for
// this step". The rails server and the web UI are its clients and use only what is in this
// file. Types only, no logic.
//
// Words
//   Provider   who makes the model: anthropic, openai.
//   Model      one model a step can name: fable, opus, gpt-6-astra. Canonical id, same everywhere.
//   Harness    the CLI that runs an agent: claude, codex, pi. A harness runs some models under
//              its own names, offers drivers, and has capabilities.
//   Account    one login. It belongs to a provider and can be used by some harnesses. A login
//              is work or personal (or serves both). Its usage windows say what is left.
//   Window     one usage limit of an account as the provider reports it: a session, a week, a
//              week for one model (Fable). Open-ended: the broker shows whatever it gets.
//   Request    what a step needs: a model, an effort, flags such as personal or interactive.
//   Runner     the broker's answer: harness + account + model + effort + driver, with the env
//              and the command templates rails needs to run it. Rails renders and executes it.
//   Assignment a request answered, kept by the broker. The same request key gives the same
//              assignment again (idempotent). An attempt report closes it with what happened.
//
// HTTP (base path /broker, bound to 127.0.0.1 only; no response ever carries a credential)
//   GET  /catalog                           -> Catalog
//   GET  /availability[?refresh=1]          -> AccountAvailability[]   (cached up to usageTtlMs)
//   POST /runners          RunnerRequest    -> Assignment              (400 with problems when invalid;
//                                                                       the same key returns the same answer)
//   GET  /runners/:assignmentId             -> Runner                  (404 unknown)
//   POST /runners/:assignmentId/report  AttemptReport -> 204           (404 unknown; a repeat replaces)
//   GET  /assignments?limit=<n>             -> AssignmentRecord[]      (newest first; default 50)
//   GET  /costs?since=<iso>&until=<iso>     -> CostReport              (until defaults to now; 400 bad range)
//   GET  /health                            -> { ok: true }
// Errors: { error: string, problems?: string[] } with 400, 404.

// ---------------------------------------------------------------------------
// Shared vocabulary (also used by rails; shared/types.ts re-exports Effort and Driver)
// ---------------------------------------------------------------------------

export type ProviderId = 'anthropic' | 'openai';
export const PROVIDER_IDS: ProviderId[] = ['anthropic', 'openai'];

/** Every effort level the broker knows, ascending. Each harness lists what it accepts per model. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * How a harness runs a step.
 *   batch        runs to completion on a prompt file (`claude -p`, `codex exec`, `pi -p`)
 *   interactive  runs in the step's tmux pane (claude only; needed for the Artifact tool)
 */
export type Driver = 'batch' | 'interactive';
export const DRIVERS: Driver[] = ['batch', 'interactive'];

/**
 * What a step may need from its harness. The broker only picks a harness that has them all.
 *   interactive   the interactive driver (the Artifact tool)
 *   resume        the harness can continue a session (continuations, retries)
 *   skill:<name>  a skill the harness loads, e.g. skill:advanced-team-skills (pi)
 */
export type Capability = 'interactive' | 'resume' | `skill:${string}`;

/** The code family a harness belongs to. Rails keeps one adapter per kind to render commands and read logs. */
export type HarnessKind = 'claude' | 'codex' | 'pi';
export const HARNESS_KINDS: HarnessKind[] = ['claude', 'codex', 'pi'];

/** Whom an account serves. A personal step never runs on an account that serves only work. */
export type Audience = 'work' | 'personal';

// ---------------------------------------------------------------------------
// Catalog: what exists. From broker.json; changes only with a broker restart.
// ---------------------------------------------------------------------------

export interface Model {
  /** Canonical id a step names: fable, opus, sonnet, gpt-6-astra. */
  id: string;
  provider: ProviderId;
  /** Shown in the UI. Also the name a scoped usage window uses ("Fable"). */
  label: string;
  /** Union of the efforts the harnesses accept for this model, ascending. */
  efforts: Effort[];
  /** Absent: not priced in broker.json; its cost is unknown. */
  price?: ModelPrice;
}

/** How one harness runs one model. */
export interface HarnessModel {
  /** The id this harness's CLI wants: `opus` for claude, `anthropic/claude-opus-5-5` for pi. */
  id: string;
  /** Efforts this harness accepts for the model, ascending. */
  efforts: Effort[];
}

export interface Harness {
  id: string;
  kind: HarnessKind;
  label: string;
  drivers: Driver[];
  defaultDriver: Driver;
  capabilities: Capability[];
  /** Canonical model id -> how this harness runs it. */
  models: Record<string, HarnessModel>;
}

export interface Account {
  id: string;
  label: string;
  provider: ProviderId;
  /** Steps this account may serve. ['work'], ['personal'] or both. */
  serves: Audience[];
  /** Harness ids that can run with this login. */
  harnesses: string[];
}

export interface Catalog {
  /** In preference order: the first that fits is picked. */
  models: Model[];
  harnesses: Harness[];
  accounts: Account[];
}

// ---------------------------------------------------------------------------
// Availability: what is left on each account
// ---------------------------------------------------------------------------

export type WindowSeverity = 'normal' | 'warning' | 'critical';

/** One usage limit of an account, as the provider reports it. */
export interface UsageWindow {
  /** Provider's own kind: `session`, `weekly_all`, `weekly_scoped` (claude); `weekly` (codex). */
  kind: string;
  /** Short name for the UI: Session, Week, or the model's name for a week scoped to it (Fable). */
  label: string;
  /** Used share, 0..100. */
  percent: number;
  severity: WindowSeverity;
  /** ISO time the window resets, when the provider says. */
  resetsAt?: string;
  /** The provider refuses requests under this window right now. */
  exhausted: boolean;
  /** When set, the window limits only models with this label (Fable). Absent means every model. */
  scopeModel?: string;
}

export interface AccountAvailability {
  accountId: string;
  /** ISO time the usage was read. */
  fetchedAt: string;
  windows: UsageWindow[];
  /** Canonical model ids the provider reports as not available on this account right now. */
  unavailableModels: string[];
  /**
   * Why usage could not be read, when it could not. The windows are then empty and the account
   * counts as available: the harness itself will refuse if the login is really out.
   */
  error?: string;
}

// ---------------------------------------------------------------------------
// Request and runner
// ---------------------------------------------------------------------------

export interface RunnerRequest {
  /**
   * Idempotency key chosen by the client, e.g. `<runId>/<stepIndex>`. Asking again with the same
   * key returns the same Assignment, whatever changed in between.
   */
  key: string;
  /** Canonical model id. */
  model: string;
  /** Absent means the harness's default effort. */
  effort?: Effort;
  /** A personal step. Only accounts that serve `personal` may run it. Default false (a work step). */
  personal?: boolean;
  needs?: Capability[];
  /**
   * The same runner as an earlier attempt (a continuation or a retry): harness and account are
   * fixed, so a session can be resumed. The broker still refuses when that account is exhausted.
   */
  pin?: { harness: string; account: string };
  /**
   * Accounts that refused an earlier attempt of the step, each until an ISO time. The broker treats
   * each as exhausted until then, whatever its usage says. Only without a pin. Each account at most
   * once; an id that is no longer in broker.json matches nobody.
   */
  blocked?: { account: string; until: string }[];
}

export interface Runner {
  assignmentId: string;
  key: string;
  harness: string;
  kind: HarnessKind;
  account: string;
  /** Canonical model id of the model that runs: the request's, or its fallback in broker.json. */
  model: string;
  /** The id the harness CLI wants, already in `modelArgs`; kept for records and the UI. */
  harnessModel: string;
  effort?: Effort;
  driver: Driver;
  /**
   * Environment the command needs for this account, e.g. CLAUDE_CONFIG_DIR. Plain values; rails
   * single-quotes them. Never a secret: logins stay in the keychain and in the CLI's own files.
   */
  env: Record<string, string>;
  /**
   * Bash templates of the chosen driver with {prompt_file} {log_file} {last_message_file} {cwd}
   * {model_args}, and {session} in `resume`. Rails renders them. `resume` is absent when the
   * harness cannot continue a session with this driver.
   */
  command: { run: string; resume?: string };
  /** The model and effort flags for {model_args}, already quoted for bash. Empty when none. */
  modelArgs: string;
  /** Why this harness and account: preference, a fallback to a personal account, a pin, or a fallback model. */
  reason: string;
  assignedAt: string;
}

export type Assignment =
  | { kind: 'runner'; runner: Runner }
  /**
   * No harness and account can run the request, nor its fallback model. `retryAt`, when present, is the
   * earliest time an account that is out for now has room again, or a check when none says until when
   * (the reason then says so). Absent: nothing to wait for.
   */
  | { kind: 'none'; reason: string; retryAt?: string };

// ---------------------------------------------------------------------------
// Reports: what happened with a runner
// ---------------------------------------------------------------------------

/**
 * Token counts of one attempt: what it added to its session, never the session total. Sums and
 * prices are the client's job (shared/cost.ts).
 */
export interface TokenUsage {
  /** Every input token: fresh ones, cache reads and cache writes. */
  input: number;
  /** The provider's output total; thinking is inside it. */
  output: number;
  /** Part of `input` that was read from cache, when known. */
  cached?: number;
  /** Part of `input` that was written to cache, when known (Claude; Codex reports 0). */
  cacheWrite?: number;
}

/** USD per million tokens, from broker.json. `cached` and `cacheWrite` price the parts of input that hit the cache. */
export interface ModelPrice {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

/** The counted tokens of the attempts that ran on one model (shared/cost.ts countedByModel). */
export interface ModelTokens {
  model: string;
  attempts: number;
  tokens: TokenUsage;
}

/** Tokens counted over a period, per account or per model. `usd` is absent when a model in the line has no price. */
export interface CostLine {
  id: string;
  label: string;
  /** Succeeded attempts in the line. */
  attempts: number;
  tokens: TokenUsage;
  usd?: number;
}

/** Succeeded attempts that finished in [since, until), summed per account and per model at today's prices. */
export interface CostReport {
  since: string;
  until: string;
  accounts: CostLine[];
  models: CostLine[];
}

export interface AttemptReport {
  status: 'succeeded' | 'failed' | 'cancelled';
  exitCode?: number;
  /** `usage_limit`: the provider refused the login for its usage (a session or a week). Only the message is kept. */
  failure?: { kind: 'capacity' | 'usage_limit' | 'auth' | 'other'; message: string };
  tokens?: TokenUsage;
  /** ISO time the attempt ended. */
  finishedAt: string;
}

/** One assignment with its report, as the broker keeps and lists it. */
export interface AssignmentRecord {
  assignment: Assignment;
  key: string;
  request: RunnerRequest;
  requestedAt: string;
  report?: AttemptReport;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface BrokerError {
  error: string;
  problems?: string[];
}
