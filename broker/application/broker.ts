// The broker service. It checks a request, decides it with the current usage, and keeps the answer.
// Requests are decided one at a time, so they are answered in order and a key is never stored twice.
// There is no local quota, so the provider's usage, not the queue, decides how much room is left.
// The domain picks the harness and the account; this file adds what
// rails needs to run them: the login's env, the driver's command templates and the model flags.

import { EFFORT_LEVELS } from '../../shared/broker';
import type { Assignment, Catalog, CostLine, Runner, RunnerRequest, TokenUsage } from '../../shared/broker';
import { costUsd, countedTokens, sumTokens } from '../../shared/cost';
import type { BrokerConfig } from '../config.types';
import { buildCatalog } from '../domain/catalog';
import type { RunnerDecided } from '../domain/events';
import { decideRunner } from '../domain/selection';
import { modelArgs } from './commands';
import { InvalidRequest } from './ports';
import type { AssignmentStore, BrokerService, Clock, Ids, UsageReader } from './ports';

export function createBroker(deps: {
  config: BrokerConfig;
  usage: UsageReader;
  assignments: AssignmentStore;
  clock: Clock;
  ids: Ids;
}): BrokerService {
  const { config, usage, assignments, clock, ids } = deps;
  const catalog = buildCatalog(config);
  const prices = new Map(catalog.models.map((m) => [m.id, m.price]));

  // One queue for every request: each one reads the store, decides and writes before the next starts.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }

  function toRunner(request: RunnerRequest, decision: RunnerDecided): Runner {
    const harness = decision.harness;
    const templates = config.harnesses[harness.id]?.drivers[decision.driver];
    const account = config.accounts.find((a) => a.id === decision.account.id);
    // Both come from the config the catalog was built from; a miss is a broken broker.json.
    if (!templates) throw new Error(`harness ${harness.id} has no ${decision.driver} driver in broker.json`);
    if (!account) throw new Error(`account ${decision.account.id} is not in broker.json`);
    const harnessModel = harness.models[decision.model.id].id;
    return {
      assignmentId: ids.next(),
      key: request.key,
      harness: harness.id,
      kind: harness.kind,
      account: account.id,
      model: decision.model.id,
      harnessModel,
      ...(decision.effort !== undefined ? { effort: decision.effort } : {}),
      driver: decision.driver,
      env: { ...account.env },
      command: { run: templates.command, ...(templates.resume !== undefined ? { resume: templates.resume } : {}) },
      modelArgs: modelArgs(harness.kind, harnessModel, decision.effort),
      reason: decision.reason,
      assignedAt: clock.now().toISOString(),
    };
  }

  return {
    catalog() {
      // A copy, so a caller can never change what later requests are decided against.
      return structuredClone(catalog);
    },

    availability(options) {
      return usage.read(options);
    },

    async requestRunner(input) {
      // Without a key there is nothing to look up, so every problem is reported at once.
      if (!isObject(input) || !isKey(input.key)) throw new InvalidRequest(problemsOf(input, config, catalog));
      const key = input.key;
      const requestedAt = clock.now().toISOString();
      return serial(async () => {
        // The same key gets the same answer, whatever changed since: even when broker.json changed
        // and the stored request would no longer be valid. So the lookup comes before the checks.
        const stored = await assignments.byKey(key);
        if (stored) return stored.assignment;
        const problems = problemsOf(input, config, catalog);
        if (problems.length > 0) throw new InvalidRequest(problems);
        const request = contractFields(input);
        const decision = decideRunner({ request, catalog, availability: await usage.read() });
        const assignment: Assignment =
          decision.kind === 'runner'
            ? { kind: 'runner', runner: toRunner(request, decision) }
            : { kind: 'none', reason: decision.reason, ...(decision.retryAt !== undefined ? { retryAt: decision.retryAt } : {}) };
        await assignments.add({ assignment, key: request.key, request, requestedAt });
        return assignment;
      });
    },

    async runner(assignmentId) {
      const record = await assignments.byId(assignmentId);
      return record?.assignment.kind === 'runner' ? record.assignment.runner : undefined;
    },

    report(assignmentId, report) {
      return assignments.setReport(assignmentId, report);
    },

    assignments(limit) {
      return assignments.list(limit);
    },

    async costs(range) {
      const accounts = talliesOf(catalog.accounts);
      const models = talliesOf(catalog.models);
      for (const record of await assignments.reportedBetween(range.since, range.until)) {
        if (record.assignment.kind !== 'runner' || !record.report) continue;
        // countedTokens holds the rule: only a succeeded attempt with counts adds to a cost.
        const tokens = countedTokens([record.report]);
        if (!tokens) continue;
        const { account, model } = record.assignment.runner;
        // Today's price, every time: money is never stored, so a new price moves old reports too.
        const price = prices.get(model);
        const usd = price ? costUsd(tokens, price) : undefined;
        tally(accounts, account, tokens, usd);
        tally(models, model, tokens, usd);
      }
      return { since: range.since, until: range.until, accounts: linesOf(accounts), models: linesOf(models) };
    },
  };
}

/** One line of a cost report while it is summed. `usd` is undefined once an attempt has no price. */
interface Tally {
  label: string;
  tokens: TokenUsage[];
  usd: number | undefined;
}

function emptyTally(label: string): Tally {
  return { label, tokens: [], usd: 0 };
}

/** An empty tally per catalog entry, so the lines come out in catalog order. */
function talliesOf(entries: { id: string; label: string }[]): Map<string, Tally> {
  return new Map(entries.map((e) => [e.id, emptyTally(e.label)]));
}

/** An id that left broker.json still counts: its tally comes after the catalog's, labelled by the id. */
function tally(tallies: Map<string, Tally>, id: string, tokens: TokenUsage, usd: number | undefined): void {
  let line = tallies.get(id);
  if (!line) tallies.set(id, (line = emptyTally(id)));
  line.tokens.push(tokens);
  line.usd = line.usd === undefined || usd === undefined ? undefined : line.usd + usd;
}

/** The tallies that counted an attempt, as cost lines. */
function linesOf(tallies: Map<string, Tally>): CostLine[] {
  return [...tallies]
    .filter(([, t]) => t.tokens.length > 0)
    .map(([id, t]) => ({
      id,
      label: t.label,
      attempts: t.tokens.length,
      tokens: sumTokens(t.tokens),
      ...(t.usd !== undefined ? { usd: t.usd } : {}),
    }));
}

const NEED_HINT = 'a need is interactive, resume or skill:<name>';

function isNeed(value: unknown): boolean {
  return (
    value === 'interactive' ||
    value === 'resume' ||
    (typeof value === 'string' && value.startsWith('skill:') && value.slice('skill:'.length).trim() !== '')
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Every problem with the request, all at once, so a client fixes them in one go. The request comes
 * from HTTP, so nothing about its shape is trusted. A need no harness has is not a problem here:
 * the request is fine, and the answer is `none` with the reason.
 */
function problemsOf(request: unknown, config: BrokerConfig, catalog: Catalog): string[] {
  if (!isObject(request)) return ['the request must be an object'];
  const problems: string[] = [];
  const { key, model, effort, personal, needs, pin } = request;

  if (!isKey(key)) problems.push('key must be a non-blank string');

  const known = typeof model === 'string' ? catalog.models.find((m) => m.id === model) : undefined;
  if (typeof model !== 'string') problems.push('model must be a string');
  else if (!known) problems.push(`unknown model ${JSON.stringify(model)}`);

  if (effort !== undefined) {
    if (!(EFFORT_LEVELS as unknown[]).includes(effort)) problems.push(`effort must be one of ${EFFORT_LEVELS.join(', ')}`);
    else if (known && !(known.efforts as unknown[]).includes(effort)) {
      problems.push(`no harness accepts effort ${String(effort)} for ${known.id}`);
    }
  }

  if (personal !== undefined && typeof personal !== 'boolean') problems.push('personal must be true or false');

  if (needs !== undefined) {
    if (!Array.isArray(needs)) problems.push('needs must be a list');
    else for (const need of needs) if (!isNeed(need)) problems.push(`unknown need ${JSON.stringify(need)}; ${NEED_HINT}`);
  }

  if (pin !== undefined) {
    if (!isObject(pin) || typeof pin.harness !== 'string' || typeof pin.account !== 'string') {
      problems.push('pin must be { harness, account }');
    } else {
      if (!Object.hasOwn(config.harnesses, pin.harness)) problems.push(`unknown pinned harness ${JSON.stringify(pin.harness)}`);
      if (!config.accounts.some((a) => a.id === pin.account)) problems.push(`unknown pinned account ${JSON.stringify(pin.account)}`);
    }
  }
  return problems;
}

/** Only the fields the contract knows, so what is stored is what was decided on. Call after `problemsOf`. */
function contractFields(request: RunnerRequest): RunnerRequest {
  return {
    key: request.key,
    model: request.model,
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
    ...(request.personal !== undefined ? { personal: request.personal } : {}),
    ...(request.needs !== undefined ? { needs: [...request.needs] } : {}),
    ...(request.pin !== undefined ? { pin: { harness: request.pin.harness, account: request.pin.account } } : {}),
  };
}
