// When Rails types /exit for an interactive agent whose turn is over, and what it does about a terminal that is in the way. Pure.
// Typing twice is harmless to the agent that was meant, and typing once into another one is not: so a doubt is tried again, but only
// in the very pane that the attempt started in, while its server can be reached.

import type { CloseAction, CloseDelivery, CloseRequest } from '../../shared/close';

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

/** The delivery of this request: the one that is under way, or a new one when the agent has ended another turn since. */
export function deliveryOf(request: CloseRequest, before: CloseDelivery | undefined): CloseDelivery {
  if (before && before.attempt === request.attempt && before.request === request.id) return before;
  return { attempt: request.attempt, request: request.id, revision: (before?.revision ?? 0) + 1, state: 'waiting', since: request.at, tries: 0, nextTryAt: request.notBefore };
}

export const isCloseDue = ({ nextTryAt }: CloseDelivery, now: number): boolean => nextTryAt !== undefined && Date.parse(nextTryAt) <= now;

function change(delivery: CloseDelivery, state: CloseDelivery['state'], next: { at?: number; reason?: string; action?: CloseAction; tries?: number }): CloseDelivery {
  const { attempt, request, since } = delivery;
  return {
    attempt, request, since, state, revision: delivery.revision + 1, tries: next.tries ?? delivery.tries,
    ...(next.at === undefined ? {} : { nextTryAt: iso(next.at) }), ...(next.reason === undefined ? {} : { reason: next.reason }), ...(next.action ? { action: next.action } : {}),
  };
}

function tryLater(delivery: CloseDelivery, now: number, reason: string, action?: CloseAction): CloseDelivery {
  const tries = delivery.tries + 1;
  return change(delivery, 'waiting', { tries, at: now + Math.min(FIRST_TRY_MS * 2 ** (tries - 1), LAST_TRY_MS), reason, action });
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
      reason: `The agent finished its turn and still runs, but Rails cannot close it: ${access.why}. Its message is saved`, action: 'cancel',
    }) };
  }
}

/** Takes in what became of the keys. Nothing when the answer is for an earlier state: the agent ended another turn, or Rails tried again. */
export function exitAnswered(delivery: CloseDelivery, { request, revision, answer }: { request: string; revision: number; answer: ExitAnswer }, now: number): CloseDelivery | undefined {
  if (delivery.request !== request || delivery.revision !== revision || delivery.state !== 'sending') return undefined;
  if (answer.kind === 'sent') return change(delivery, 'sent', { tries: delivery.tries + 1, at: now + SETTLE_MS });
  return tryLater(delivery, now, answer.kind === 'unknown'
    ? `Rails typed /exit in this step's terminal, but cannot tell whether it arrived: ${answer.why}`
    : `The agent finished its turn and waits to be closed, but /exit could not be typed in its terminal: ${answer.why}`, answer.kind === 'not-sent' ? 'exit-by-hand' : undefined);
}
