// The selection policy: which harness and account run a step now. Pure: the same request, catalog
// and availability always give the same decision, so it is tested without I/O. Every skip keeps
// its reason, so the answer says why a runner was picked, or why none was.

import type { Account, AccountAvailability, Catalog, Harness, Model, RunnerRequest } from '../../shared/broker';
import { exhaustedFor, exhaustingWindows } from './availability';
import { harnessesFor } from './catalog';
import type { RunnerDecision } from './events';

interface Candidate {
  harness: Harness;
  account: Account;
}

/** Why an account was not used. `freeAt` is when it has room again, when it was exhausted and that is known. */
interface Skip {
  why: string;
  exhausted: boolean;
  freeAt?: { time: number; iso: string };
}

export function decideRunner(input: {
  request: RunnerRequest;
  catalog: Catalog;
  availability: AccountAvailability[];
}): RunnerDecision {
  const { request, catalog, availability } = input;
  const model = catalog.models.find((m) => m.id === request.model);
  if (!model) return { kind: 'none', reason: `unknown model ${request.model}` };

  // 1. The harnesses that can run the step at all.
  const { fit, skipped } = harnessesFor(catalog, request);
  if (fit.length === 0) {
    return { kind: 'none', reason: `no harness runs ${model.id}${conditions(request)} (${skipped.join('; ')})` };
  }

  // 2. Their accounts, in preference order. A work step tries every work account, on every harness,
  //    before any personal-only account, so "work accounts exhausted" is true when the reason says it.
  const personal = request.personal === true;
  const skips = new Map<string, Skip>(); // by account id; an account skipped twice keeps its first reason
  const note = (account: Account, skip: Skip) => {
    if (!skips.has(account.id)) skips.set(account.id, skip);
  };
  const first: Candidate[] = [];
  const fallback: Candidate[] = [];
  for (const harness of fit) {
    for (const account of catalog.accounts) {
      if (account.provider !== model.provider || !account.harnesses.includes(harness.id)) continue;
      if (request.pin && account.id !== request.pin.account) continue;
      // The personal rule holds even for a pin: a personal step never runs on a work-only login.
      if (personal && !account.serves.includes('personal')) note(account, { why: 'serves only work steps', exhausted: false });
      else if (personal || account.serves.includes('work')) first.push({ harness, account });
      else fallback.push({ harness, account });
    }
  }

  // 3. The first account with room for the model runs the step.
  const usageOf = new Map(availability.map((a) => [a.accountId, a]));
  const hasRoom = (candidate: Candidate): boolean => {
    const usage = usageOf.get(candidate.account.id);
    // An account the usage reader does not list is unknown, and unknown counts as room.
    if (!usage) return true;
    const why = exhaustedFor(usage, model);
    if (why === undefined) return true;
    note(candidate.account, { why, exhausted: true, freeAt: freeAt(usage, model) });
    return false;
  };
  const runner = (candidate: Candidate, reason: string): RunnerDecision => ({
    kind: 'runner',
    harness: candidate.harness,
    account: candidate.account,
    model,
    driver: request.needs?.includes('interactive') ? 'interactive' : candidate.harness.defaultDriver,
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
    reason: reason + exhaustedNote(catalog, skips),
  });
  const pinned = (c: Candidate) => `pinned: ${c.harness.id} on ${c.account.id}, as the earlier attempt`;

  for (const c of first) {
    if (!hasRoom(c)) continue;
    if (request.pin) return runner(c, pinned(c));
    if (personal) return runner(c, `personal step: ${c.harness.id} on ${c.account.id}, the first personal account with room for ${model.id}`);
    return runner(c, `preferred: ${c.harness.id} on work account ${c.account.id}, the first with room for ${model.id}`);
  }
  for (const c of fallback) {
    if (!hasRoom(c)) continue;
    if (request.pin) return runner(c, pinned(c));
    if (first.length === 0) return runner(c, `no work account runs ${model.id}; using personal account ${c.account.id}`);
    return runner(c, `work accounts exhausted; using personal account ${c.account.id}`);
  }

  // 4. Nothing left: say why for each account, and when the first blocked one has room again.
  const scope = request.pin ? ` on pinned account ${request.pin.account}` : personal ? ' for a personal step' : '';
  if (skips.size === 0) {
    return { kind: 'none', reason: `no account runs ${model.id} with ${fit.map((h) => h.id).join(' or ')}${scope}` };
  }
  const list = inCatalogOrder(catalog, skips).map(([id, skip]) => `${id}: ${skip.why}`);
  let retryAt: { time: number; iso: string } | undefined;
  for (const skip of skips.values()) {
    if (skip.freeAt && (!retryAt || skip.freeAt.time < retryAt.time)) retryAt = skip.freeAt;
  }
  return {
    kind: 'none',
    reason: `no account can run ${model.id}${scope} now (${list.join('; ')})`,
    ...(retryAt ? { retryAt: retryAt.iso } : {}),
  };
}

/** " with effort max and needs skill:x", for a `none` that no harness can run. */
function conditions(request: RunnerRequest): string {
  const parts: string[] = [];
  if (request.effort !== undefined) parts.push(`effort ${request.effort}`);
  if (request.needs && request.needs.length > 0) parts.push(`needs ${request.needs.join(', ')}`);
  if (request.pin) parts.push(`pinned harness ${request.pin.harness}`);
  return parts.length > 0 ? ` with ${parts.join(' and ')}` : '';
}

function inCatalogOrder(catalog: Catalog, skips: Map<string, Skip>): [string, Skip][] {
  return catalog.accounts.flatMap((a): [string, Skip][] => {
    const skip = skips.get(a.id);
    return skip ? [[a.id, skip]] : [];
  });
}

/** " (claude-work: Session is exhausted ...)" naming the better accounts that were out, or "". */
function exhaustedNote(catalog: Catalog, skips: Map<string, Skip>): string {
  const list = inCatalogOrder(catalog, skips)
    .filter(([, skip]) => skip.exhausted)
    .map(([id, skip]) => `${id}: ${skip.why}`);
  return list.length > 0 ? ` (${list.join('; ')})` : '';
}

/**
 * When the account has room for the model again: when the last of its blocking windows resets.
 * Unknown when a blocking window has no reset time, or the provider calls the model unavailable.
 */
function freeAt(usage: AccountAvailability, model: Model): { time: number; iso: string } | undefined {
  if (usage.unavailableModels.includes(model.id)) return undefined;
  let latest: { time: number; iso: string } | undefined;
  for (const window of exhaustingWindows(usage, model)) {
    if (window.resetsAt === undefined) return undefined;
    const time = Date.parse(window.resetsAt);
    if (Number.isNaN(time)) return undefined;
    if (!latest || time > latest.time) latest = { time, iso: window.resetsAt };
  }
  return latest;
}
