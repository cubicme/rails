// The selection policy: which harness and account run a step now. Pure: the same request, catalog,
// availability and time always give the same decision, so it is tested without I/O. Every skip keeps
// its reason, so the answer says why a runner was picked, or why none was.

import type { Account, AccountAvailability, Catalog, Harness, Model, RunnerRequest } from '../../shared/broker';
import { exhaustedFor, exhaustingWindows } from './availability';
import { harnessesFor } from './catalog';
import type { NoRunnerAvailable, RunnerDecided, RunnerDecision } from './events';

export const RECHECK_MS = 300_000;

interface Candidate {
  harness: Harness;
  account: Account;
}

interface Skip {
  why: string;
  exhausted: boolean;
  temporary: boolean;
  opening?: number;
}

interface Refusal {
  kind: 'none';
  reason: string;
  skips: Skip[];
}

export function decideRunner(input: {
  request: RunnerRequest;
  catalog: Catalog;
  availability: AccountAvailability[];
  fallback?: string;
  now: Date;
}): RunnerDecision {
  const { request, catalog, availability, fallback } = input;
  const now = input.now.getTime();
  const first = decideModel(request, catalog, availability, now);
  if (first.kind === 'runner') return first;
  if (request.pin || fallback === undefined) return refused(first.reason, [first], now);

  const second = decideModel({ ...request, model: fallback }, catalog, availability, now);
  if (second.kind === 'runner') return { ...second, reason: `fallback to ${fallback}: ${second.reason}; ${first.reason}` };
  return refused(`${first.reason}; fallback to ${fallback}: ${second.reason}`, [first, second], now);
}

function refused(reason: string, refusals: Refusal[], now: number): NoRunnerAvailable {
  const temporary = refusals.flatMap((r) => r.skips).filter((s) => s.temporary);
  const openings = temporary.flatMap((s) => (s.opening === undefined ? [] : [s.opening]));
  if (openings.length > 0) return { kind: 'none', reason, retryAt: new Date(Math.min(...openings)).toISOString() };
  if (temporary.length === 0) return { kind: 'none', reason };
  const check = new Date(now + RECHECK_MS).toISOString();
  return { kind: 'none', reason: `${reason}; no reset time is known, so check again at ${check}`, retryAt: check };
}

function decideModel(request: RunnerRequest, catalog: Catalog, availability: AccountAvailability[], now: number): RunnerDecided | Refusal {
  const model = catalog.models.find((m) => m.id === request.model);
  if (!model) return { kind: 'none', reason: `unknown model ${request.model}`, skips: [] };

  // 1. The harnesses that can run the step at all.
  const { fit, skipped } = harnessesFor(catalog, request);
  if (fit.length === 0) {
    return { kind: 'none', reason: `no harness runs ${model.id}${conditions(request)} (${skipped.join('; ')})`, skips: [] };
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
      if (personal && !account.serves.includes('personal')) {
        note(account, { why: 'serves only work steps', exhausted: false, temporary: false });
      } else if (personal || account.serves.includes('work')) first.push({ harness, account });
      else fallback.push({ harness, account });
    }
  }

  // 3. The first account with room for the model runs the step.
  const usageOf = new Map(availability.map((a) => [a.accountId, a]));
  const blockOf = new Map<string, number>();
  for (const block of request.blocked ?? []) {
    const until = Date.parse(block.until);
    if (until > now) blockOf.set(block.account, until);
  }
  const hasRoom = (candidate: Candidate): boolean => {
    const usage = usageOf.get(candidate.account.id);
    const block = blockOf.get(candidate.account.id);
    const reasons: string[] = [];
    if (block !== undefined) reasons.push(`refused an earlier attempt, blocked until ${new Date(block).toISOString()}`);
    // An account the usage reader does not list is unknown, and unknown counts as room.
    const out = usage && exhaustedFor(usage, model);
    if (out !== undefined) reasons.push(out);
    if (reasons.length === 0) return true;
    note(candidate.account, { why: reasons.join(', '), exhausted: true, ...opening(usage, model, block, now) });
    return false;
  };
  const runner = (candidate: Candidate, reason: string): RunnerDecided => ({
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

  // 4. Nothing left: say why for each account.
  const scope = request.pin ? ` on pinned account ${request.pin.account}` : personal ? ' for a personal step' : '';
  if (skips.size === 0) {
    return { kind: 'none', reason: `no account runs ${model.id} with ${fit.map((h) => h.id).join(' or ')}${scope}`, skips: [] };
  }
  const list = inCatalogOrder(catalog, skips).map(([id, skip]) => `${id}: ${skip.why}`);
  return { kind: 'none', reason: `no account can run ${model.id}${scope} now (${list.join('; ')})`, skips: [...skips.values()] };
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

function opening(
  usage: AccountAvailability | undefined,
  model: Model,
  block: number | undefined,
  now: number,
): { temporary: boolean; opening?: number } {
  const ends: (number | undefined)[] = block !== undefined ? [block] : [];
  for (const window of usage ? exhaustingWindows(usage, model) : []) {
    const reset = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
    ends.push(reset > now ? reset : undefined);
  }
  if (ends.length === 0) return { temporary: false };
  const unavailable = usage !== undefined && usage.error === undefined && usage.unavailableModels.includes(model.id);
  if (unavailable || ends.includes(undefined)) return { temporary: true };
  return { temporary: true, opening: Math.max(...(ends as number[])) };
}
