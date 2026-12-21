// The lifecycle of one attempt at a step. These functions are the only ones that make or change an
// Attempt. They are pure: the caller gives them what it learned and the time, saves what they return, and
// then performs dueEffects. The saved attempt is the list of what is left to do, so a crash after any
// save repeats an effect that is safe to repeat.
//
// The rules that must hold whatever arrives, and in whatever order:
// - An attempt is launched only while nothing is known to have claimed it and Rails wants it to run.
// - An attempt ends by a permanent fact (completed, dead, never-started), or by the owner's word where
//   Rails cannot tell about work that was claimed. Never by silence, a failed check or the passing of time. An end is final.
// - A permanent fact counts at any revision of its attempt. A launch answer, a doubt or an obstacle counts only
//   at the revision it was asked for: later knowledge must not be undone by a late message.

import type { Attempt, End, EndingSoFar, Knowledge, LaunchAnswer, Lifecycle, Observation, StopReason, Wait } from '../../shared/attempt';

/** How long a launch gets to be claimed before it is sent again. The last one gets as long as the one before it. */
const LAUNCH_PATIENCE_MS = [5_000, 10_000, 20_000, 40_000, 40_000] as const;
export const MAX_SENDS = LAUNCH_PATIENCE_MS.length;
const FIRST_CHECK_MS = 2_000, LAST_CHECK_MS = 60_000;
/** How long the supervisor gets to stop the work before Rails does it. */
const STOP_PATIENCE_MS = 10_000;

/**
 * Something to do outside the domain. All of them may be repeated. `launch` is answered with
 * launchAnswered, the others with observeAttempt, both with this `attemptId` and `revision`.
 */
export type Effect = { attemptId: string; revision: number } & ({ kind: 'launch' | 'observe' | 'stop' | 'forceStop' } | { kind: 'revoke'; why: string });

/** What an effect was performed for. */
export type Correlation = Pick<Effect, 'attemptId' | 'revision'>;

/** `changed`: the most important difference. The attempt is the same object when nothing changed, and needs no save. */
export interface Change { attempt: Attempt; changed: 'nothing' | 'knowledge' | 'launch' | 'intent' | 'started' | 'ended' }

export interface Refused { refused: string }

const iso = (ms: number) => new Date(ms).toISOString();
const due = (at: string, now: number) => Date.parse(at) <= now;
const unchanged = (attempt: Attempt): Change => ({ attempt, changed: 'nothing' });
const KNOWN: Knowledge = { kind: 'known' };

function change(attempt: Attempt, changed: Change['changed'], to: Partial<Pick<Attempt, 'intent' | 'lifecycle' | 'knowledge'>>): Change {
  return { attempt: { ...attempt, ...to, revision: attempt.revision + 1 }, changed };
}
function end(attempt: Attempt, at: string, claimedAt: string | undefined, how: End): Change {
  return change(attempt, 'ended', { lifecycle: { kind: 'ended', at, ...(claimedAt === undefined ? {} : { claimedAt }), end: how }, knowledge: KNOWN });
}

export const waitOf = (knowledge: Knowledge): Wait | undefined => (knowledge.kind === 'unknown' ? knowledge : knowledge.blocked);

/** Another look that found something in the way: the next one comes later. */
function waitLonger(knowledge: Knowledge, reason: string, now: number): Wait {
  const before = waitOf(knowledge);
  const checks = (before?.checks ?? 0) + 1;
  return { reason, since: before?.since ?? iso(now), checks, nextCheckAt: iso(now + Math.min(FIRST_CHECK_MS * 2 ** (checks - 1), LAST_CHECK_MS)) };
}

/** The wait without its backoff: someone decided something, so look at once. */
function lookNow(knowledge: Knowledge, now: number): Knowledge {
  const wait = waitOf(knowledge);
  if (!wait) return knowledge;
  const soon: Wait = { reason: wait.reason, since: wait.since, checks: 0, nextCheckAt: iso(now) };
  return knowledge.kind === 'unknown' ? { ...knowledge, ...soon } : { kind: 'known', blocked: soon };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/**
 * Allows a new attempt. `replaces`: every earlier attempt whose work it would repeat or continue. Only this
 * creates an attempt, so no second writer can be allowed beside one that may still run.
 */
export function authorizeAttempt({ id, replaces }: { id: string; replaces: readonly Attempt[] }, now: number): Attempt | Refused {
  const replay = mayReplay(replaces);
  if (!replay.ok) return { refused: replay.reason };
  if (replaces.some((a) => a.id === id)) return { refused: `attempt ${id} was used before` };
  return { id, revision: 1, host: 'supervised', intent: { kind: 'run' }, lifecycle: { kind: 'launching', sends: 0, nextSendAt: iso(now) }, knowledge: KNOWN };
}

/** Adopt already dispatched work. It can never be launched or revoked by this host. */
export function adoptLegacy(id: string, claimedAt: string): Attempt {
  return { id, revision: 1, host: 'legacy', intent: { kind: 'run' },
    lifecycle: { kind: 'running', claimedAt, orphaned: false }, knowledge: KNOWN };
}

/** Says yes only when every one of these attempts has ended. Whether repeating ended work is wise is for someone else to decide. */
export function mayReplay(attempts: readonly Attempt[]): { ok: true } | { ok: false; reason: string } {
  const open = attempts.find((a) => a.lifecycle.kind !== 'ended');
  if (!open) return { ok: true };
  const { knowledge, lifecycle } = open;
  if (knowledge.kind === 'unknown') return { ok: false, reason: `Rails cannot tell whether an earlier attempt still runs: ${knowledge.reason}` };
  if (lifecycle.kind === 'launching') return { ok: false, reason: 'an earlier attempt was launched and may still start' };
  return { ok: false, reason: `an earlier attempt still runs${knowledge.blocked ? `: ${knowledge.blocked.reason}` : ''}` };
}

/** Wants the attempt to end. The first reason stands, and nothing takes it back. */
export function requestStop(attempt: Attempt, why: StopReason, now: number): Change {
  if (attempt.lifecycle.kind === 'ended' || attempt.intent.kind === 'stop') return unchanged(attempt);
  return change(attempt, 'intent', { intent: { kind: 'stop', why, at: iso(now) }, knowledge: lookNow(attempt.knowledge, now) });
}

/** Sends no more launches. The attempt ends once Rails made sure that none of those it sent can start it. */
export function giveUpLaunch(attempt: Attempt, { attemptId, revision, why }: Correlation & { why: string }, now: number): Change {
  const { lifecycle } = attempt;
  if (attempt.id !== attemptId || attempt.revision !== revision || lifecycle.kind !== 'launching' || lifecycle.givenUp !== undefined) return unchanged(attempt);
  return change(attempt, 'launch', { lifecycle: { ...lifecycle, givenUp: why }, knowledge: lookNow(attempt.knowledge, now) });
}

/**
 * The owner confirms that nothing of the attempt runs, after checking it themselves. Accepted only for claimed work of which
 * Rails cannot tell, and for exactly the state that the owner was shown. The fresh observation may reveal a survivor or the real result.
 */
export function attestEnded(attempt: Attempt, { attemptId, revision }: Correlation, now: number, seen: Observation): Change | Refused {
  const { lifecycle, knowledge } = attempt;
  if (attempt.id !== attemptId || attempt.revision !== revision) return { refused: 'this attempt changed since you looked at it' };
  if (lifecycle.kind === 'ended') return { refused: 'this attempt has already ended' };
  if (lifecycle.kind === 'launching') {
    // A launch can still wait in a terminal server, where no look at processes shows it. Only its withdrawal rules it out.
    const open = 'a launch of this attempt may still arrive, even if nothing of it runs now';
    if (withdrawal(attempt, now) === undefined) return { refused: `${open}. Cancel the run, so that Rails withdraws it` };
    return { refused: `${open}. Rails goes on trying to withdraw it${knowledge.kind === 'unknown' ? `: ${knowledge.reason}` : ''}` };
  }
  if (knowledge.kind !== 'unknown') return { refused: knowledge.blocked ? `this attempt still runs: ${knowledge.blocked.reason}` : 'this attempt has not ended, as far as Rails can see' };
  if (seen.kind === 'alive') return { refused: seen.reason ?? 'this attempt still runs' };
  // Nothing runs, but whether Rails stopped it can no longer be read. The owner can end it with that left open.
  if (seen.kind === 'dead' && lifecycle.ended && !isSettled(lifecycle.ended)) {
    return end(attempt, lifecycle.ended.at, lifecycle.claimedAt, { kind: 'exited', confirmedBy: 'operator', ...resultOf(lifecycle.ended) });
  }
  if (seen.kind !== 'unknown') {
    const observed = observeAttempt(attempt, { attemptId, revision, by: 'observe', seen }, now);
    return observed.changed === 'ended' ? observed : { refused: 'Rails could not verify the work of this attempt' };
  }
  if (!seen.noSurvivorsSeen) return { refused: seen.reason };
  const { claimedAt } = lifecycle;
  const ended = keptResult(lifecycle.ended, seen.ended, true);
  if (!ended) return end(attempt, iso(now), claimedAt, { kind: 'lost', evidence: 'operator' });
  return end(attempt, ended.at, claimedAt, { kind: 'exited', confirmedBy: 'operator', ...resultOf(ended) });
}

// ---------------------------------------------------------------------------
// What came back
// ---------------------------------------------------------------------------

/** Counts a launch that was sent, or may have been. It says nothing about whether the attempt runs. */
export function launchAnswered(attempt: Attempt, { attemptId, revision, answer }: Correlation & { answer: LaunchAnswer }, now: number): Change {
  const { lifecycle } = attempt;
  if (attempt.id !== attemptId || attempt.revision !== revision || lifecycle.kind !== 'launching' || attempt.intent.kind === 'stop') return unchanged(attempt);
  if (answer.kind === 'refused') return giveUpLaunch(attempt, { attemptId, revision, why: answer.why }, now);
  const sends = lifecycle.sends + 1;
  const nextSendAt = iso(now + LAUNCH_PATIENCE_MS[Math.min(sends, MAX_SENDS) - 1]);
  const { problem: _, ...rest } = lifecycle;
  return change(attempt, 'launch', { lifecycle: { ...rest, sends, nextSendAt, ...(answer.kind === 'unknown' ? { problem: answer.why } : {}) } });
}

/** `by`: the effect that looked. */
export function observeAttempt(attempt: Attempt, { attemptId, revision, by, seen }: Correlation & { by: Exclude<Effect['kind'], 'launch'>; seen: Observation }, now: number): Change {
  const { lifecycle } = attempt;
  if (attempt.id !== attemptId || lifecycle.kind === 'ended') return unchanged(attempt);
  const current = attempt.revision === revision;
  const known = lifecycle.kind === 'running' ? lifecycle : undefined;

  switch (seen.kind) {
    case 'completed':
      return end(attempt, seen.at, seen.claimedAt, { kind: 'exited', ...resultOf(seen) });
    case 'dead': {
      const { ended } = known ?? {};
      if (!ended) return end(attempt, iso(now), seen.claimedAt, { kind: 'lost', evidence: seen.evidence });
      // Its result was read before and cannot be any more. It is still how the command ended.
      if (isSettled(ended)) return end(attempt, ended.at, seen.claimedAt, { kind: 'exited', ...resultOf(ended) });
      return doubt(attempt, current, 'nothing of this attempt runs any more, but its records no longer say whether Rails stopped it', now, attempt.lifecycle, true);
    }
    case 'never-started':
      if (known?.ended) return doubt(attempt, current, `this attempt ended with exit ${known.ended.code}, but its records now say that it never started: ${seen.why}`, now);
      return end(attempt, iso(now), undefined, { kind: 'never-started', why: seen.why });
    case 'unclaimed':
      // Before the claim, that is what is expected. After it, the claim cannot become undone.
      if (known) return doubt(attempt, current, 'the claim of this attempt was read before, but is missing now', now);
      return current && waitOf(attempt.knowledge) ? change(attempt, 'knowledge', { knowledge: KNOWN }) : unchanged(attempt);
    case 'unknown':
      if (!current) return unchanged(attempt);
      return doubt(attempt, true, seen.reason, now, seen.claimedAt === undefined ? lifecycle
        : running(known, { current, claimedAt: seen.claimedAt, ended: seen.ended, asked: by === 'stop' && attempt.intent.kind === 'stop', now }), seen.noSurvivorsSeen === true);
    case 'alive':
      return alive(attempt, current, by, seen, now);
  }
}

function alive(attempt: Attempt, current: boolean, by: Effect['kind'], seen: Observation & { kind: 'alive' }, now: number): Change {
  const { lifecycle, intent, knowledge } = attempt;
  const known = lifecycle.kind === 'running' ? lifecycle : undefined;
  const asked = current && by === 'stop' && intent.kind === 'stop';
  // A late look still proves the claim and the result. What was in the way then says nothing about now.
  const next = running(known, { current, claimedAt: seen.claimedAt, orphaned: current ? seen.orphaned : undefined, ended: seen.ended, asked, now });
  const started = lifecycle.kind === 'launching';
  if (!current) return next === known ? unchanged(attempt) : change(attempt, started ? 'started' : 'knowledge', { lifecycle: next });

  const reason = seen.reason ?? (isOverdue(next, now) ? 'Rails asked this step to stop, but it still runs' : undefined);
  if (reason === undefined) {
    return next === known && !waitOf(knowledge) ? unchanged(attempt) : change(attempt, started ? 'started' : 'knowledge', { lifecycle: next, knowledge: KNOWN });
  }
  return change(attempt, started ? 'started' : 'knowledge', { lifecycle: next, knowledge: { kind: 'known', blocked: waitLonger(knowledge, reason, now) } });
}

type Running = Extract<Lifecycle, { kind: 'running' }>;

/** What is known of claimed work, with what a look adds. The same object when it adds nothing. */
function running(before: Running | undefined, seen: { current: boolean; claimedAt: string; orphaned?: boolean; ended?: EndingSoFar; asked: boolean; now: number }): Running {
  const orphaned = seen.orphaned ?? before?.orphaned ?? false;
  const ended = keptResult(before?.ended, seen.ended, seen.current);
  const stopAskedAt = before?.stopAskedAt ?? (seen.asked ? iso(seen.now) : undefined);
  if (before && before.orphaned === orphaned && before.ended === ended && before.stopAskedAt === stopAskedAt) return before;
  return { kind: 'running', claimedAt: before?.claimedAt ?? seen.claimedAt, orphaned, ...(ended ? { ended } : {}), ...(stopAskedAt === undefined ? {} : { stopAskedAt }) };
}

/**
 * The first result that was seen stays, whatever a later look can read. Only whether Rails stopped it can
 * still change: an accepted signal is a fact, and for the rest the current look knows best.
 */
function keptResult(before: EndingSoFar | undefined, seen: EndingSoFar | undefined, current: boolean): EndingSoFar | undefined {
  if (!before || !seen) return before ?? seen;
  return before.stopped === seen.stopped || before.stopped === true || !(current || seen.stopped === true) ? before : { ...before, stopped: seen.stopped };
}

/**
 * Keeps everything that is known and looks again later. Says nothing when it was asked for another revision. `clear`: the look found
 * no surviving work, so the owner may confirm the end of claimed work.
 */
function doubt(attempt: Attempt, current: boolean, reason: string, now: number, lifecycle = attempt.lifecycle, clear = false): Change {
  if (!current) return unchanged(attempt);
  const started = attempt.lifecycle.kind === 'launching' && lifecycle.kind === 'running';
  const confirmable = clear && lifecycle.kind === 'running';
  return change(attempt, started ? 'started' : 'knowledge', { lifecycle, knowledge: { kind: 'unknown', ...waitLonger(attempt.knowledge, reason, now), ...(confirmable ? { confirmable } : {}) } });
}

/**
 * Whether the owner is offered to confirm that the attempt ended: claimed work of which Rails cannot tell, whose last look found no
 * survivor. attestEnded still looks again first, and a survivor or the real result found then wins.
 */
export const mayAttest = ({ lifecycle, knowledge }: Attempt): boolean =>
  lifecycle.kind === 'running' && knowledge.kind === 'unknown' && knowledge.confirmable === true;

const isSettled = (ended: EndingSoFar): ended is EndingSoFar & { stopped: boolean } => ended.stopped !== 'unresolved';
function resultOf<S>({ code, signal, stopped }: { code: number; signal?: string; stopped: S }) {
  return { code, ...(signal === undefined ? {} : { signal }), stopped };
}

// ---------------------------------------------------------------------------
// What is left to do
// ---------------------------------------------------------------------------

const STOP_TEXT: Record<StopReason, string> = { cancelled: 'the run was cancelled', 'run-failed': 'the run failed' };

type Launching = Extract<Lifecycle, { kind: 'launching' }>;

/**
 * How many more times Rails sends this launch by itself. 0: none. Once the last one sent has had its time (nextSendAt) without a claim,
 * Rails withdraws the attempt, and it ends as never started unless one that was sent starts it first.
 */
export const sendsLeft = ({ sends, givenUp }: Launching): number => (givenUp !== undefined ? 0 : Math.max(MAX_SENDS - sends, 0));

/** Why an attempt that is not claimed must never start, or undefined while it may. */
function withdrawal({ intent, lifecycle }: Attempt, now: number): string | undefined {
  if (lifecycle.kind !== 'launching') return undefined;
  if (lifecycle.givenUp !== undefined) return lifecycle.givenUp;
  if (intent.kind === 'stop') return STOP_TEXT[intent.why];
  if (sendsLeft(lifecycle) > 0 || !due(lifecycle.nextSendAt, now)) return undefined;
  return `no terminal started it after ${lifecycle.sends} tries${lifecycle.problem === undefined ? '' : `. The last one: ${lifecycle.problem}`}`;
}

const isOverdue = ({ orphaned, stopAskedAt }: Running, now: number) => !orphaned && stopAskedAt !== undefined && now - Date.parse(stopAskedAt) >= STOP_PATIENCE_MS;

/** Everything that should be done for this attempt now. Nothing else starts, stops, withdraws or looks at it. */
export function dueEffects(attempt: Attempt, now: number): Effect[] {
  const { lifecycle, intent, knowledge } = attempt;
  const effect = (what: { kind: 'launch' | 'observe' | 'stop' | 'forceStop' } | { kind: 'revoke'; why: string }): Effect[] =>
    [{ attemptId: attempt.id, revision: attempt.revision, ...what }];
  const wait = waitOf(knowledge);
  if (lifecycle.kind === 'ended' || (wait && !due(wait.nextCheckAt, now))) return [];
  if (lifecycle.kind === 'running') {
    if (intent.kind === 'run') return effect({ kind: 'observe' });
    // Without a supervisor there is nobody to ask.
    return effect({ kind: lifecycle.orphaned || isOverdue(lifecycle, now) ? 'forceStop' : 'stop' });
  }
  const why = withdrawal(attempt, now);
  if (why !== undefined) return effect({ kind: 'revoke', why });
  // In doubt whether it was claimed, only look.
  if (knowledge.kind === 'known' && due(lifecycle.nextSendAt, now)) return effect({ kind: 'launch' });
  return lifecycle.sends > 0 || knowledge.kind === 'unknown' ? effect({ kind: 'observe' }) : [];
}
