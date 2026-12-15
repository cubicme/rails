// The broker service. It checks a request, decides it with the current usage, and keeps the answer.
// Requests are decided one at a time, so they are answered in order and a key is never stored twice.
// There is no local quota, so the provider's usage, not the queue, decides how much room is left.
// The domain picks the harness and the account; this file adds what
// rails needs to run them: the login's env, the driver's command templates and the model flags.

import { EFFORT_LEVELS } from '../../shared/broker';
import type { Assignment, Catalog, Runner, RunnerRequest } from '../../shared/broker';
import { priceLookup } from '../../shared/cost';
import type { BrokerConfig } from '../config.types';
import { buildCatalog } from '../domain/catalog';
import { costLines } from '../domain/costs';
import type { RunnerDecided } from '../domain/events';
import { decideRunner } from '../domain/selection';
import { modelArgs } from './commands';
import { ISO_HINT, isoTimeOf } from './isoTime';
import { InvalidRequest } from './ports';
import type { AssignmentStore, BrokerService, Clock, Ids, UsageReader } from './ports';

function withIsoRetryAt(assignment: Assignment): Assignment {
  if (assignment.kind !== 'none' || assignment.retryAt === undefined) return assignment;
  return { ...assignment, retryAt: new Date(assignment.retryAt).toISOString() };
}

export function createBroker(deps: {
  config: BrokerConfig;
  usage: UsageReader;
  assignments: AssignmentStore;
  clock: Clock;
  ids: Ids;
}): BrokerService {
  const { config, usage, assignments, clock, ids } = deps;
  const catalog = buildCatalog(config);
  const priceOf = priceLookup(catalog.models);
  const fallbackOf = new Map(config.models.flatMap((m) => (m.fallback !== undefined ? [[m.id, m.fallback] as const] : [])));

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
        if (stored) return withIsoRetryAt(stored.assignment);
        const problems = problemsOf(input, config, catalog);
        if (problems.length > 0) throw new InvalidRequest(problems);
        const request = contractFields(input);
        const availability = await usage.read();
        const decision = decideRunner({ request, catalog, availability, fallback: fallbackOf.get(request.model), now: clock.now() });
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
      const records = (await assignments.reportedBetween(range.since, range.until)).flatMap((record) => {
        if (record.assignment.kind !== 'runner' || !record.report) return [];
        const { account, model } = record.assignment.runner;
        return [{ account, model, status: record.report.status, tokens: record.report.tokens }];
      });
      return {
        ...range,
        accounts: costLines(catalog.accounts, records, (r) => r.account, priceOf),
        models: costLines(catalog.models, records, (r) => r.model, priceOf),
      };
    },
  };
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
  const { key, model, effort, personal, needs, pin, blocked } = request;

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

  if (blocked !== undefined) problems.push(...blockedProblems(blocked, pin !== undefined));
  return problems;
}

function blockedProblems(blocked: unknown, pinned: boolean): string[] {
  if (!Array.isArray(blocked)) return ['blocked must be a list of { account, until }'];
  const problems: string[] = [];
  const seen = new Set<string>();
  blocked.forEach((entry: unknown, i) => {
    if (!isObject(entry)) {
      problems.push(`blocked[${i}] must be { account, until }`);
      return;
    }
    const { account, until } = entry;
    if (!isKey(account)) problems.push(`blocked[${i}].account must be a non-blank account id`);
    else if (seen.has(account)) problems.push(`blocked lists account ${JSON.stringify(account)} more than once`);
    else seen.add(account);
    if (isoTimeOf(until) === undefined) problems.push(`blocked[${i}].until must be ${ISO_HINT}`);
  });
  if (pinned && blocked.length > 0) problems.push('blocked accounts cannot go with a pin: a pinned attempt keeps its account');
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
    ...(request.blocked !== undefined
      ? { blocked: request.blocked.map((b) => ({ account: b.account, until: isoTimeOf(b.until) as string })) }
      : {}),
  };
}
