// What Rails knows about a run's terminal, and what follows from what it sees there. Pure. Nothing here says whether work runs, and
// nothing here changes a run: a terminal that cannot be reached, was replaced or ended leaves the steps as they are.
//
// - The binding is the session that the run's latest launch goes to (TerminalSession). Each launch saves it here before it opens
//   anything there, so neither the order of the steps nor an answer of the terminal has to tell which session is the current one.
//   For a run from before bindings it is found once, by name. What was seen of one binding says nothing about the next.
// - Replacement is final for that binding. Keep the fact across restarts and binding changes so the terminal view, launch and
//   interactive close agree even if the original server returns.
// - The name the owner asks for is saved first, with a revision. An answer counts only for the revision it was asked with.

import { MAX_RUN_NAME, type TerminalAction, type TerminalState, type TerminalView, type WaitingClose } from '../../shared/api';
import type { CloseAction, CloseState } from '../../shared/close';
import type { LaunchPlace, RenameAnswer, TerminalAccess, TerminalServer, TerminalSession } from '../interfaces';

const CONNECTED_CHECK_MS = 10_000, FIRST_CHECK_MS = 2_000, LAST_CHECK_MS = 60_000;

/** What Rails saw last at the binding. */
export interface AccessSeen {
  state: Exclude<TerminalState, 'none'>;
  reason?: string;
  /** Only for `disconnected`: repair() may help. */
  repairable?: boolean;
  since: string;
  checkedAt: string;
  /** Absent once nothing can change any more. */
  nextCheckAt?: string;
  /** Checks in a row that did not reach the server. */
  tries: number;
}

/** `<runDir>/terminal.json`. */
export interface TerminalRecord {
  /**
   * One more with each saved change of this record (TerminalRecords.decide), whatever changed: the name, an answer to it, the binding or
   * what was seen there. Absent in records from before it, which counts as 0. Not the revision of the name, which counts requests.
   */
  revision?: number;
  name?: { text: string; revision: number; at: string };
  /** The highest revision of the name that the terminal took. */
  applied: number;
  /** Why the latest name is not shown yet. */
  nameProblem?: string;
  binding?: TerminalSession;
  access?: AccessSeen;
  /** Why no binding could be found yet, and when Rails looks again. */
  search?: { reason: string; checkedAt: string; nextCheckAt: string; tries: number };
  /** Bindings for which Rails has seen another server at the original path. */
  replaced?: ReplacedBinding[];
}

interface ReplacedBinding { binding: TerminalSession; why: string; since: string }

export const emptyRecord = (): TerminalRecord => ({ applied: 0 });

const iso = (ms: number) => new Date(ms).toISOString();
const backOff = (tries: number) => Math.min(FIRST_CHECK_MS * 2 ** (tries - 1), LAST_CHECK_MS);
const sameServer = (a: TerminalServer, b: TerminalServer) => a.path === b.path && a.boot === b.boot && a.pid === b.pid && a.startedAt === b.startedAt;
export const sameBinding = (a: TerminalSession, b: TerminalSession) => sameServer(a.server, b.server) && a.session === b.session;

/** The name as it is kept: trimmed, at most MAX_RUN_NAME characters, no control characters. */
export function validName(input: unknown): { ok: true; text: string } | { ok: false; why: string } {
  if (typeof input !== 'string') return { ok: false, why: 'name must be a string' };
  const text = input.trim();
  if (!text) return { ok: false, why: 'name must not be blank' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) return { ok: false, why: 'name must not contain control characters or line breaks' };
  if ([...text].length > MAX_RUN_NAME) return { ok: false, why: `name must be at most ${MAX_RUN_NAME} characters` };
  return { ok: true, text };
}

/** The owner asks for a name. It is kept whatever the terminal does, and applied when it can be. */
export function nameRequested(record: TerminalRecord, text: string, now: number): TerminalRecord {
  const revision = (record.name?.revision ?? 0) + 1;
  const { nameProblem: _gone, ...rest } = record;
  return { ...rest, name: { text, revision, at: iso(now) } };
}

/** The name that is still to be shown, with its revision. */
export function nameDue(record: TerminalRecord): { text: string; revision: number } | undefined {
  const { name } = record;
  return name && name.revision > record.applied ? { text: name.text, revision: name.revision } : undefined;
}

/** What the terminal said to the name of `revision`. A late answer for an older one leaves the latest one due. */
export function nameAnswered(record: TerminalRecord, revision: number, answer: RenameAnswer): TerminalRecord {
  const latest = record.name?.revision ?? 0;
  switch (answer.kind) {
    // A later name is shown already, which only a later answer can tell.
    case 'superseded': return record;
    case 'applied': {
      const applied = Math.max(record.applied, revision);
      if (applied === record.applied) return record;
      const { nameProblem: _gone, ...rest } = record;
      return applied >= latest ? { ...rest, applied } : { ...record, applied };
    }
    case 'gone': return revision === latest ? { ...record, nameProblem: 'the session of this run is gone, so its name is kept here only' } : record;
    case 'failed': return revision === latest ? { ...record, nameProblem: `not shown yet: ${answer.why}. Rails tries again` } : record;
  }
}

/** A new session replaces the binding and what was seen of the one before. It is checked before anything is shown or sent there. */
export function bindingFound(record: TerminalRecord, binding: TerminalSession, now: number): TerminalRecord {
  if (record.binding && sameBinding(record.binding, binding)) return record;
  const { search: _done, access: _other, ...rest } = record;
  // The close path may already have seen a replacement before the first view.
  const found: TerminalRecord = { ...rest, ...(record.binding ? { applied: 0 } : {}), binding };
  const known = replacementOf(record, binding);
  return known ? replacementSeen(found, binding, known.why, now) : found;
}

/** No binding was found. `reason` says why, for the owner. */
export function searched(record: TerminalRecord, reason: string, now: number): TerminalRecord {
  const tries = (record.search?.tries ?? 0) + 1;
  return { ...record, search: { reason, checkedAt: iso(now), nextCheckAt: iso(now + backOff(tries)), tries } };
}

export const replacementOf = (record: TerminalRecord, binding: TerminalSession): ReplacedBinding | undefined =>
  record.replaced?.find((r) => sameBinding(r.binding, binding));

/**
 * Where a launch goes: to the attempt's own session, else to the one that the run's latest launch went to.
 *
 * The server on the run's socket can also be brought back without any of them, as the one that Rails used last there. So the refusal
 * is asked by server. Of a session that is known there it is exact. Without one, any replacement that this run saw there counts.
 */
export function launchPlace(record: TerminalRecord, own: TerminalSession | undefined): LaunchPlace {
  const binding = own ?? record.binding;
  return {
    ...(binding ? { binding } : {}),
    ...(record.binding ? { current: record.binding } : {}),
    repairRefusal(server) {
      const known = [binding, record.binding].find((b) => b && sameServer(b.server, server));
      const fact = known ? replacementOf(record, known) : record.replaced?.find((r) => sameServer(r.binding.server, server));
      return fact && `the original terminal is unreachable, and Rails does not bring it back for this run: ${fact.why}`;
    },
  };
}

/**
 * The launch that was given `place` goes to `terminal`, and the run with it. Undefined if another launch has taken the run elsewhere
 * since: this one may have found a server that ended meanwhile, and would hide the session that works.
 */
export function launchBound(record: TerminalRecord, terminal: TerminalSession, { current }: Pick<LaunchPlace, 'current'>, now: number): TerminalRecord | undefined {
  const { binding } = record;
  const moved = binding && !sameBinding(binding, terminal) && !(current && sameBinding(binding, current));
  return moved ? undefined : bindingFound(record, terminal, now);
}

const replacedAccess = (why: string, since: string, now: number): AccessSeen => ({
  state: 'replaced', since, checkedAt: iso(now), nextCheckAt: iso(now + LAST_CHECK_MS), tries: 0,
  reason: `${why}. That other server is not repaired, renamed or typed into. The steps go on, but nobody can attach to them, and an interactive agent cannot be closed by Rails`,
});

/** Keep the first observation, even if the run has since moved to another binding. */
export function replacementSeen(record: TerminalRecord, binding: TerminalSession, why: string, now: number): TerminalRecord {
  const known = replacementOf(record, binding);
  const fact = known ?? { binding, why, since: iso(now) };
  const saved = known ? record : { ...record, replaced: [...(record.replaced ?? []), fact] };
  if (!record.binding || !sameBinding(record.binding, binding) || isFinal(record)) return saved;
  return { ...saved, access: replacedAccess(fact.why, fact.since, now) };
}

/** What a probe or repair found. Only a replacement matters beyond the current binding. */
export function accessSeen(record: TerminalRecord, seen: TerminalAccess, now: number, binding = record.binding): TerminalRecord {
  const before = record.access;
  if (!binding) return record;
  if (seen.kind === 'replaced') return replacementSeen(record, binding, seen.why, now);
  if (!record.binding || !sameBinding(record.binding, binding)) return record;
  if (before?.state === 'ended') return record;
  if (before?.state === 'replaced' && seen.kind !== 'ended') return { ...record, access: { ...before, checkedAt: iso(now), nextCheckAt: iso(now + LAST_CHECK_MS) } };
  const at = iso(now);
  const since = before?.state === seen.kind ? before.since : at;
  switch (seen.kind) {
    case 'connected': return { ...record, access: { state: 'connected', since, checkedAt: at, nextCheckAt: iso(now + CONNECTED_CHECK_MS), tries: 0 } };
    case 'disconnected': {
      const tries = (before?.state === 'disconnected' ? before.tries : 0) + 1;
      return { ...record, access: {
        state: 'disconnected', since, checkedAt: at, nextCheckAt: iso(now + backOff(tries)), tries, repairable: seen.repairable,
        reason: `The terminal cannot be reached, so attach and rename wait. The steps go on: ${seen.why}${seen.repairable ? '. Reconnect makes this very server listen again' : ''}`,
      } };
    }
    case 'ended': return { ...record, access: { state: 'ended', since, checkedAt: at, tries: 0, reason: `${seen.why}. Its windows are gone. A step that is started again gets a new terminal` } };
  }
}

/** A server that did not take a name is looked at again at the next sync. */
export function checkSoon(record: TerminalRecord, now: number): TerminalRecord {
  const { access } = record;
  return access?.nextCheckAt === undefined ? record : { ...record, access: { ...access, nextCheckAt: iso(now) } };
}

/** Whether a check is due. One that was asked for by the owner always is, unless nothing can change. */
export function checkDue(record: TerminalRecord, now: number): boolean {
  if (record.binding && !record.access) return true;
  const next = record.binding ? record.access?.nextCheckAt : record.search?.nextCheckAt;
  // Without a binding there is always something to look for; with one that ended, nothing.
  return next === undefined ? !record.binding : Date.parse(next) <= now;
}

/** `replaced` and `ended` are final for the binding: nothing is asked of its server any more. */
export const isFinal = (record: TerminalRecord): boolean =>
  record.access?.state === 'replaced' || record.access?.state === 'ended';

/** What the owner sees of the record, apart from the attach command and the closes, which need the terminal and the attempts. */
export function accessView(record: TerminalRecord): Pick<TerminalView, 'state' | 'reason' | 'since' | 'checkedAt' | 'nextCheckAt' | 'actions'> {
  const { binding, access, search } = record;
  if (!binding) return search
    ? { state: 'none', reason: search.reason, checkedAt: search.checkedAt, nextCheckAt: search.nextCheckAt, actions: [] }
    : { state: 'none', reason: 'No step of this run has opened a terminal yet', actions: [] };
  if (!access) return { state: 'disconnected', reason: 'Rails has not looked at this terminal yet', actions: ['reconnect'] };
  const actions: TerminalAction[] = access.state === 'connected' ? ['attach'] : access.state === 'disconnected' ? ['reconnect'] : [];
  const { state, reason, since, checkedAt, nextCheckAt } = access;
  return { state, since, checkedAt, actions, ...(reason === undefined ? {} : { reason }), ...(nextCheckAt === undefined ? {} : { nextCheckAt }) };
}

/**
 * A close that waits, as the owner sees it: not one that waits for its own delay, or for the keys that are being typed now. Cancel is
 * always safe; a repair only while the terminal may come back. `bound`: the session that the step was started in, if known.
 *
 * Once that session's server was replaced (R7), whatever the delivery is doing, nothing is offered that types into the terminal or
 * repairs it: a new attach or a repair reaches the other server. A replacement of another known binding of the run says nothing about
 * it. Without the step's binding (its record is missing or damaged, or the step is older than bindings), a replacement that this run
 * saw at any of its bindings may be the step's: then too only Cancel is offered, with `mayBeReplaced` and not `replaced`, since
 * nothing proves which session was replaced. Without any replacement the close keeps its own advice.
 * The message counts as saved only when the hook of the request being delivered said so: not while the request cannot be read, since
 * the agent may have ended another turn.
 */
export function waitingClose(close: CloseState | undefined, record: TerminalRecord, bound?: TerminalSession): Omit<WaitingClose, 'index' | 'stepName' | 'attemptId'> | undefined {
  if (!close || close.reason === undefined || close.state === 'sending') return undefined;
  const replaced = close.state === 'refused' || (bound !== undefined && replacementOf(record, bound) !== undefined);
  const mayBeReplaced = !replaced && bound === undefined && (record.replaced?.length ?? 0) > 0;
  // Reconnect repairs the run's current binding: that helps only a step that was started there.
  const elsewhere = bound !== undefined && record.binding !== undefined && !sameBinding(record.binding, bound);
  const repairable = record.access?.state === 'disconnected' && record.access.repairable === true && !elsewhere;
  const safe = !replaced && !mayBeReplaced;
  const extra: CloseAction[] = safe && close.action && close.action !== 'cancel' && (close.action !== 'repair' || repairable) ? [close.action] : [];
  return {
    state: close.state, since: close.since, reason: close.reason, ...(close.nextTryAt === undefined ? {} : { nextTryAt: close.nextTryAt }), actions: [...extra, 'cancel'],
    ...(close.state !== 'unreadable' && close.messageSaved ? { messageSaved: true } : {}), ...(replaced ? { replaced: true } : {}),
    ...(mayBeReplaced ? { mayBeReplaced: true } : {}),
  };
}

/** Whether a check found the server again after it could not be reached. */
export const reconnected = (before: TerminalRecord, after: TerminalRecord): boolean =>
  after.access?.state === 'connected' && before.access?.state !== 'connected';
