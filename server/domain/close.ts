// When Rails types /exit for an interactive agent whose turn is over, and what it does about a terminal that is in the way. Pure.
// Typing twice is harmless to the agent that was meant, and typing once into another one is not: so a doubt is tried again, but only
// in the very pane that the attempt started in, while its server can be reached.

import type { CloseAction, CloseDelivery, CloseRequest, CloseState, CloseUnreadable } from '../../shared/close';
import type { StepRecord } from '../../shared/types';

const FIRST_TRY_MS = 2_000, LAST_TRY_MS = 60_000;
/** How long keys that were typed, or may have been, get to end the agent. */
const SETTLE_MS = 10_000;

/** What was found where the attempt was started. */
export type CloseAccess =
  | { kind: 'ready' }
  | { kind: 'unreachable'; why: string; repairable: boolean }
  /** Another server has its place, for good. */
  | { kind: 'replaced'; why: string };

export type ExitAnswer = { kind: 'sent' } | { kind: 'not-sent' | 'unknown'; why: string };

const iso = (ms: number) => new Date(ms).toISOString();

const backOff = (tries: number) => Math.min(FIRST_TRY_MS * 2 ** (tries - 1), LAST_TRY_MS);

/**
 * The delivery of this request: the one that is under way, or a new one when the agent has ended another turn since. After the
 * request could not be read, the one that was under way goes on as it was, with a new revision.
 */
export function deliveryOf(request: CloseRequest, before: CloseState | undefined): CloseDelivery {
  const last = before?.state === 'unreadable' ? before.held : before;
  if (last && last.attempt === request.attempt && last.request === request.id) return last === before ? last : { ...last, revision: before!.revision + 1 };
  return {
    attempt: request.attempt, request: request.id, revision: (before?.revision ?? 0) + 1, state: 'waiting', since: request.at, tries: 0, nextTryAt: request.notBefore,
    ...(request.messageSaved === true ? { messageSaved: true } : {}),
  };
}

export const isCloseDue = ({ nextTryAt }: CloseState, now: number): boolean => nextTryAt !== undefined && Date.parse(nextTryAt) <= now;

/**
 * Due now, or `woken`: its own terminal was found again. That brings forward only a delivery that waits after a try: a new one waits
 * for the hook's own delay, one that was typed waits for the agent, and an unreadable request for its file.
 */
export const isDeliveryDue = (delivery: CloseDelivery, now: number, woken: boolean): boolean =>
  isCloseDue(delivery, now) || (woken && delivery.state === 'waiting' && delivery.tries > 0);

/** The attempts whose agent Rails closes after its turn: interactive, supervised, meant to run and running. */
export const isClosable = (rec: StepRecord): boolean =>
  rec.status === 'running' && rec.runner?.driver === 'interactive' && rec.attempt?.host === 'supervised' && rec.attempt.intent.kind === 'run' && rec.attempt.lifecycle.kind === 'running';

/**
 * The request cannot be read (`why`, with the file in it). `saved`: what is saved now. `held`: the delivery to go on with once it
 * can be read again; by default the one that is saved.
 */
export function requestUnreadable({ attempt, saved, held = saved?.state === 'unreadable' ? saved.held : saved }: { attempt: string; saved: CloseState | undefined; held?: CloseDelivery }, why: string, now: number): CloseUnreadable {
  const again = saved?.state === 'unreadable' ? saved : undefined;
  const tries = (again?.tries ?? 0) + 1;
  return {
    attempt, state: 'unreadable', revision: (saved?.revision ?? 0) + 1, since: again?.since ?? iso(now), tries, nextTryAt: iso(now + backOff(tries)),
    reason: `The agent's Stop hook asked to close it, but Rails cannot read that request, so it types nothing: ${why}. Rails goes on by itself once the file can be read`,
    action: 'exit-by-hand', ...(held ? { held } : {}),
  };
}

function change(delivery: CloseDelivery, state: CloseDelivery['state'], next: { at?: number; reason?: string; action?: CloseAction; tries?: number }): CloseDelivery {
  const { attempt, request, since, messageSaved } = delivery;
  return {
    attempt, request, since, state, revision: delivery.revision + 1, tries: next.tries ?? delivery.tries, ...(messageSaved ? { messageSaved } : {}),
    ...(next.at === undefined ? {} : { nextTryAt: iso(next.at) }), ...(next.reason === undefined ? {} : { reason: next.reason }), ...(next.action ? { action: next.action } : {}),
  };
}

function tryLater(delivery: CloseDelivery, now: number, reason: string, action?: CloseAction): CloseDelivery {
  const tries = delivery.tries + 1;
  return change(delivery, 'waiting', { tries, at: now + backOff(tries), reason, action });
}

/** For a due delivery. `type`: save the delivery, ask whether the step may still be closed, then type. */
export function decideClose(delivery: CloseDelivery, access: CloseAccess, now: number): { type: boolean; delivery: CloseDelivery } {
  if (delivery.state === 'sent') {
    return { type: false, delivery: change(delivery, 'sent', { reason: 'Rails typed /exit in this step\'s terminal, but its agent still runs', action: 'exit-by-hand' }) };
  }
  switch (access.kind) {
    case 'ready': return { type: true, delivery: change(delivery, 'sending', { at: now + SETTLE_MS, ...(delivery.reason === undefined ? {} : { reason: delivery.reason }) }) };
    case 'unreachable': return { type: false, delivery: tryLater(delivery, now, `The agent finished its turn and waits to be closed, but its terminal cannot be reached: ${access.why}`, access.repairable ? 'repair' : undefined) };
    case 'replaced': return { type: false, delivery: change(delivery, 'refused', {
      reason: `The agent finished its turn and still runs, but Rails cannot close it: ${access.why}`, action: 'cancel',
    }) };
  }
}

/** Takes in what became of the keys. Nothing when the answer is for an earlier state: the agent ended another turn, or Rails tried again. */
export function exitAnswered(delivery: CloseState, { request, revision, answer }: { request: string; revision: number; answer: ExitAnswer }, now: number): CloseDelivery | undefined {
  if (delivery.state !== 'sending' || delivery.request !== request || delivery.revision !== revision) return undefined;
  if (answer.kind === 'sent') return change(delivery, 'sent', { tries: delivery.tries + 1, at: now + SETTLE_MS });
  return tryLater(delivery, now, answer.kind === 'unknown'
    ? `Rails typed /exit in this step's terminal, but cannot tell whether it arrived: ${answer.why}`
    : `The agent finished its turn and waits to be closed, but /exit could not be typed in its terminal: ${answer.why}`, answer.kind === 'not-sent' ? 'exit-by-hand' : undefined);
}
