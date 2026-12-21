// One attempt's directory, `<stepDir>/attempt-<attemptId>/`, and what it says about the attempt. This
// is Rails' side of attemptProtocol.mjs; bin/attempt-supervisor.mjs is the other. It returns facts. What
// to do about them is decided elsewhere.

import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Ending, EndingSoFar, Observation } from '../../shared/attempt';
import type { AttemptRef, TerminalServer, TerminalSession } from '../interfaces';
import {
  closeClaim, codeOf, completeClosure, FILES, fillDurably, hasStarted, lockState, messageOf, PROBE_LOCK, replaceFile, syncDirectory, tick, writeWhole,
  type Claim, type ClosedClaim, type Completion, type Exited, type Note, type SignalRecord, type StartedClaim,
} from './attemptProtocol.mjs';
import * as macProcesses from './processes.mjs';
import { isBootSession, signal, workOf, type Process } from './processes.mjs';
import { lookForWork, signalTarget } from './remaining.mjs';

export interface AttemptFiles {
  /** Writes the script the supervisor will run, and the directory it must run in. Call it before the first launch. Returns the attempt's directory. */
  prepare(ref: AttemptRef, work: { script: string; cwd: string }): Promise<string>;
  /** Saves where the attempt is about to be launched, on disk before this returns. Throws otherwise. */
  bindTerminal(ref: AttemptRef, terminal: TerminalSession): Promise<void>;
  /** What was saved last. Undefined if nothing was. Throws when that cannot be told. */
  terminalOf(ref: AttemptRef): Promise<TerminalSession | undefined>;
  /** Does not change anything. Costs a process listing once no lock shows a living supervisor. */
  observe(ref: AttemptRef): Promise<Observation>;
  /**
   * Makes sure an unclaimed attempt never starts. A claim that came first stands, and is what this
   * returns. Repeat it on `unknown`: it finishes a withdrawal that was cut short, and a supervisor
   * that was about to start may still be finishing.
   */
  revoke(ref: AttemptRef, why: string): Promise<Observation>;
  /** Asks the supervisor to stop the command. The first request is kept: repeating it changes nothing. */
  requestStop(ref: AttemptRef): Promise<void>;
  /**
   * Kills the work that provably belongs to the attempt and has stayed in its process group, for when
   * its supervisor is gone or does not act. Never the supervisor: it may be the only one that knows the
   * result. Never what left the group: it may serve other work. Every signal is recorded in
   * signals.log before it is sent, and its outcome after. Returns what is left to see, at the latest
   * after a few seconds.
   */
  forceStop(ref: AttemptRef): Promise<Observation>;
}

/** The process lookups and the signal of a forced stop, so that tests can make one fail or take its moment. */
export interface ProcessLookups extends Pick<typeof macProcesses, 'bootSession' | 'isUnchanged' | 'listProcesses' | 'lockHoldersOf'> {
  /** Whether the system accepted the signal. A sender that is cut short rejects or never settles. */
  signal(pid: number, name: NodeJS.Signals): boolean | Promise<boolean>;
}

const ATTEMPT_ID = /^[A-Za-z0-9_-]+$/;
const FORCE_STOP_MS = 5000;
/** How often the outcome of a signal is written again when that fails: only the sender knows it. */
const OUTCOME_TRIES = 5;

const unknown = (reason: string, claim?: StartedClaim, ended?: EndingSoFar, clear = false): Observation =>
  (claim ? { kind: 'unknown', reason, claimedAt: claim.at, ...(clear ? { noSurvivorsSeen: true } : {}), ...(ended ? { ended } : {}) } : { kind: 'unknown', reason });

export function attemptDir({ stepDir, attemptId }: AttemptRef): string {
  if (!ATTEMPT_ID.test(attemptId)) throw new Error(`invalid attempt id: ${JSON.stringify(attemptId)}`);
  return path.join(stepDir, `attempt-${attemptId}`);
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isTime = (v: unknown): v is string => isText(v) && !Number.isNaN(Date.parse(v));
const isPid = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 1;

function isClaim(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'refused' || v.kind === 'revoked') return isText(v.why);
  return v.kind === 'started' && isPid(v.pid) && isBootSession(v.boot) && isText(v.mark) && isText(v.treeLock) &&
    Number.isSafeInteger(v.treePosition) && Number(v.treePosition) > 0 && isText(v.supervisorLock) && (v.pane === undefined || isText(v.pane));
}
function isCompletion(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'never-ran') return isText(v.why);
  return v.kind === 'exited' && Number.isSafeInteger(v.code) && Number.isSafeInteger(v.tick) && typeof v.stopped === 'boolean' && (v.signal === undefined || isText(v.signal));
}
function isTerminal(v: Partial<Record<string, unknown>>): boolean {
  const server = v.server as Partial<Record<keyof TerminalServer, unknown>> | null | undefined;
  return isText(v.session) && typeof server === 'object' && server !== null && isText(server.path) && isBootSession(server.boot) && isPid(server.pid) && Number.isSafeInteger(server.startedAt);
}
const isNote = (v: Partial<Record<string, unknown>>) => v.why === undefined || isText(v.why);
function isSignalRecord(v: Partial<Record<string, unknown>>): boolean {
  return isText(v.send) && (v.state === 'failed' || ((v.state === 'sending' || v.state === 'accepted') && Number.isSafeInteger(v.tick))) && isPid(v.pid) &&
    Number.isSafeInteger(v.startedAt) && v.signal === 'SIGKILL' && isTime(v.at);
}

/**
 * Undefined when the file does not exist, or when it is empty and `empty` says that this means "not yet".
 * Throws when it cannot be read or is not about this attempt.
 */
async function readRecord<T>(dir: string, name: string, attempt: string, valid: (v: Record<string, unknown>) => boolean, empty = false): Promise<T | undefined> {
  const text = await readText(dir, name);
  if (text === undefined || (empty && text === '')) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new IncompleteRecord(`${name} is incomplete or damaged`); }
  if (typeof value !== 'object' || value === null) throw new Error(`${name} is damaged`);
  const record = value as Record<string, unknown>;
  if (record.attempt !== attempt) throw new Error(`${name} is about another attempt`);
  if (!valid(record) || !isTime(record.at)) throw new Error(`${name} is damaged`);
  return record as T;
}
class IncompleteRecord extends Error {}

/** Undefined when the file does not exist. */
async function readText(dir: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(dir, name), 'utf8');
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return undefined;
    throw new Error(`${name} cannot be read: ${messageOf(err)}`);
  }
}

/** Rails' stop signals for this attempt. A line that was cut short is left out: no signal is sent before its line is whole. */
async function readSignals(dir: string, attempt: string): Promise<SignalRecord[]> {
  const records: SignalRecord[] = [];
  for (const line of (await readText(dir, FILES.signals) ?? '').split('\n')) {
    let value: Record<string, unknown>;
    try { value = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (typeof value === 'object' && value !== null && value.attempt === attempt && isSignalRecord(value)) records.push(value as unknown as SignalRecord);
  }
  return records;
}

/** Whether a supervisor may be at work in `dir`, going by its locks. Throws when that cannot be told. */
function locksHeld(dir: string): boolean {
  return [FILES.treeLock, FILES.supervisorLock].some((name) => {
    try {
      closeSync(openSync(path.join(dir, name), PROBE_LOCK));
      return false;
    } catch (err) {
      if (codeOf(err) === 'EAGAIN') return true;
      if (codeOf(err) === 'ENOENT') return false;
      throw new Error(`${name} cannot be checked: ${messageOf(err)}`);
    }
  });
}

/** What an attempt's records say of its start. */
type Start =
  | { kind: 'unclaimed' }
  | ClosedClaim
  /** `doubt`: claim.json does not say so, only the copy in the lock file. */
  | { kind: 'started'; claim: StartedClaim; doubt?: string };

async function readStart(dir: string, attempt: string): Promise<Start> {
  // Before claim.json, which the supervisor writes first: what is found here must be there too.
  const started = hasStarted(dir);
  const copy = await readRecord<Claim>(dir, FILES.treeLock, attempt, isClaim).catch(() => undefined);
  let closed: ClosedClaim | undefined, doubt: string;
  try {
    const claim = await readRecord<Claim>(dir, FILES.claim, attempt, isClaim);
    if (claim?.kind === 'started') return { kind: 'started', claim };
    closed = claim;
    doubt = claim ? `claim.json says that this attempt was ${claim.kind}, but its work was started` : 'claim.json is missing, but this attempt was started';
  } catch (err) {
    if (copy?.kind !== 'started') throw err;
    doubt = messageOf(err);
  }
  if (copy?.kind === 'started') return { kind: 'started', claim: copy, doubt };
  if (started) throw new Error(doubt);
  // A supervisor holds the locks from before it claims until after it has started the work or
  // recorded why not, so the claim it won may have been moved away since. Asked in this order: once
  // the locks are free, whatever it did shows.
  if (locksHeld(dir) || hasStarted(dir)) {
    throw new Error(`${closed ? `claim.json says that this attempt was ${closed.kind}` : 'this attempt has no claim'}, but a supervisor holds its locks and may be about to start it. Look again`);
  }
  if (closed) return closed;
  // Without its directory there is no telling whether a claim was ever made.
  if (!(await stat(dir).catch(() => undefined))) throw new Error(`the attempt's directory is missing: ${dir}`);
  return { kind: 'unclaimed' };
}

/** Whether Rails sent a kill that was accepted before the recorded ending. That is no proof of what ended the command. */
interface Attribution { stopped: boolean | 'unresolved'; why?: string }
/**
 * Only the moment of the send counts. One that was prepared before the ending can have been sent after
 * it, to a worker that was left, and the outcome of an earlier one can be recorded after it. A send in
 * the recorded moment of the ending could be either, so it settles nothing.
 * `processes`, listed after `records` were read, settles a send with no outcome: SIGKILL has not
 * reached a process that still runs, and that process cannot have ended the command, whose exit came first.
 */
function attribute(exited: Exited, records: SignalRecord[], processes?: Process[]): Attribution {
  const settled = new Set<string>();
  let tied: SignalRecord | undefined;
  for (const r of records) {
    if (r.state === 'sending') continue;
    if (r.state === 'accepted' && r.tick < exited.tick) return { stopped: true };
    if (r.state === 'accepted' && r.tick === exited.tick) tied ??= r;
    settled.add(r.send);
  }
  if (tied) {
    return { stopped: 'unresolved', why: `Rails sent ${tied.signal} to process ${tied.pid} in the same moment in which this step ended (exit ${exited.code}), and cannot tell which came first. So it stays open whether this step was stopped` };
  }
  let open: SignalRecord | undefined;
  for (const r of records) {
    if (r.state !== 'sending' || r.tick > exited.tick || settled.has(r.send)) continue;
    if (processes?.some((p) => p.pid === r.pid && p.startedAt === r.startedAt)) continue;
    open ??= r;
  }
  return open
    ? { stopped: 'unresolved', why: `Rails began to send ${open.signal} to process ${open.pid} at ${open.at}, before this step ended (exit ${exited.code}), but did not learn whether it arrived. So it cannot tell whether its stop ended the step` }
    : { stopped: false };
}

const toEnding = ({ at, code, signal: name }: Exited, stopped: EndingSoFar['stopped']): EndingSoFar => ({ at, code, ...(name === undefined ? {} : { signal: name }), stopped });
const isSettled = (ended: EndingSoFar): ended is Ending => ended.stopped !== 'unresolved';

/** What can be seen of the work. `over` only if nothing can. */
type Signs =
  | { kind: 'over'; evidence: 'reboot' | 'released'; /** Why that is no proof of an end when there is no result either. */ doubts: string[] }
  | { kind: 'alive'; orphaned: boolean; reason?: string }
  | { kind: 'unsure'; reason: string; noSurvivorsSeen?: boolean };

export function createAttemptFiles(lookups: ProcessLookups = macProcesses): AttemptFiles {
  let boot: Promise<string> | undefined;
  /** It cannot change while this process lives. A failed lookup is tried again. */
  function currentBoot(): Promise<string> {
    boot ??= lookups.bootSession().catch((err) => { boot = undefined; throw err; });
    return boot;
  }

  async function look(dir: string, { stepDir }: AttemptRef, claim: StartedClaim): Promise<Signs> {
    const doubts: string[] = [];
    let rebooted = false;
    try {
      const current = await currentBoot();
      if (!isBootSession(current)) throw new Error('the boot session could not be read');
      rebooted = current !== claim.boot;
    } catch (err) { doubts.push(messageOf(err)); }
    try {
      // By the identities in the claim: a lock file that was moved or replaced still answers.
      const own = lockState(path.join(dir, FILES.supervisorLock), claim.supervisorLock);
      if (rebooted) {
        const tree = lockState(path.join(dir, FILES.treeLock), claim.treeLock);
        const work = workOf(await lookups.listProcesses(), { claimedAt: Date.parse(claim.at), mark: claim.mark, stepDir });
        // Nothing outlives a restart, so one of the two is wrong.
        return own === 'held' || tree === 'held' || work.detached.length
          ? { kind: 'unsure', reason: 'its claim was made before the last restart of this Mac, but its work still runs' }
          : { kind: 'over', evidence: 'reboot', doubts: [] };
      }
      if (own === 'held') return { kind: 'alive', orphaned: false };

      const { supervisor, drain } = await lookForWork(dir, { claim, stepDir }, lookups);
      // The supervisor's own lock file was moved or deleted.
      if (supervisor) return { kind: 'alive', orphaned: false };
      if (drain.kind === 'remains') return { kind: 'alive', orphaned: true, reason: drain.why };
      if (drain.kind !== 'over') return { kind: 'unsure', reason: drain.why, noSurvivorsSeen: drain.kind === 'unprovable' };
    } catch (err) {
      return { kind: 'unsure', reason: [...doubts, messageOf(err)].join('. ') };
    }
    return { kind: 'over', evidence: 'released', doubts };
  }

  /** The command's ending with what Rails' own stop signals say about it. */
  async function endingOf(dir: string, attempt: string, exited: Exited): Promise<{ ended: EndingSoFar; why?: string }> {
    // The supervisor's own stop settles it.
    if (exited.stopped) return { ended: toEnding(exited, true) };
    let attribution: Attribution;
    try {
      const records = await readSignals(dir, attempt);
      attribution = attribute(exited, records);
      if (attribution.stopped === 'unresolved') {
        const processes = await lookups.listProcesses().catch(() => undefined);
        if (processes) attribution = attribute(exited, records, processes);
      }
    } catch (err) {
      attribution = { stopped: 'unresolved', why: messageOf(err) };
    }
    return { ended: toEnding(exited, attribution.stopped), ...(attribution.why === undefined ? {} : { why: attribution.why }) };
  }

  async function observe(ref: AttemptRef): Promise<Observation> {
    const dir = attemptDir(ref);
    try {
      const start = await readStart(dir, ref.attemptId);
      if (start.kind === 'unclaimed') return start;
      if (start.kind !== 'started') return { kind: 'never-started', why: start.why };
      const { claim } = start;
      const signs = await look(dir, ref, claim);

      // Read last: the supervisor writes the result before it lets the tree lock go, so if its locks
      // were free and there still is none, it died.
      let result: Completion | undefined, damage: string | undefined;
      try { result = await readRecord<Completion>(dir, FILES.completion, ref.attemptId, isCompletion, true); } catch (err) { damage = messageOf(err); }
      if (result?.kind === 'never-ran') return { kind: 'never-started', why: result.why };
      const { ended, why } = result ? await endingOf(dir, ref.attemptId, result) : { ended: undefined, why: undefined };

      if (signs.kind === 'alive') {
        const { orphaned } = signs;
        const note = orphaned ? undefined : await readRecord<Note>(dir, FILES.supervisorLock, ref.attemptId, isNote).catch(() => undefined); // it can be half written
        const reason = note?.why ?? signs.reason ?? (ended && 'something that this step started still runs');
        return {
          kind: 'alive', claimedAt: claim.at, orphaned, ...(claim.pane === undefined ? {} : { pane: { id: claim.pane, pid: claim.pid } }), ...(ended ? { ended } : {}), ...(reason ? { reason } : {}),
        };
      }
      if (signs.kind === 'unsure') return unknown(signs.reason, claim, ended, signs.noSurvivorsSeen);
      if (ended) return isSettled(ended) ? { kind: 'completed', claimedAt: claim.at, ...ended } : unknown(why ?? 'how this step ended is not settled', claim, ended, true);
      const doubts = [start.doubt, ...signs.doubts, damage].filter((v) => v !== undefined);
      return doubts.length ? unknown(doubts.join('. '), claim, undefined, true) : { kind: 'dead', claimedAt: claim.at, evidence: signs.evidence };
    } catch (err) {
      return unknown(messageOf(err));
    }
  }

  return {
    async prepare(ref, { script, cwd }) {
      if (!path.isAbsolute(cwd)) throw new Error(`working directory is not absolute: ${cwd}`);
      const dir = attemptDir(ref);
      await mkdir(dir, { recursive: true });
      await syncDirectory(ref.stepDir);
      // So that recording a stop signal never needs a new name in the directory. Made durable with the script.
      closeSync(openSync(path.join(dir, FILES.signals), 'a', 0o600));
      await replaceFile(path.join(dir, FILES.workdir), JSON.stringify({ attempt: ref.attemptId, cwd }));
      await replaceFile(path.join(dir, FILES.script), script, 0o755);
      return dir;
    },

    async bindTerminal(ref, { server, session }) {
      await replaceFile(path.join(attemptDir(ref), FILES.terminal), JSON.stringify({ attempt: ref.attemptId, server, session, at: new Date().toISOString() }));
    },

    async terminalOf(ref) {
      const dir = attemptDir(ref);
      const saved = await readRecord<TerminalSession>(dir, FILES.terminal, ref.attemptId, isTerminal);
      if (saved) return { server: saved.server, session: saved.session };
      await stat(dir); // without its directory there is no telling
      return undefined;
    },

    observe,

    async revoke(ref, why) {
      const dir = attemptDir(ref);
      const closed: ClosedClaim = { attempt: ref.attemptId, kind: 'revoked', why, at: new Date().toISOString() };
      try {
        // A missing claim.json must not let started work pass for withdrawn.
        if (!hasStarted(dir) && !(await closeClaim(dir, closed)) && (await isLeftOpen(dir, ref))) await completeClosure(dir, closed);
      } catch (err) {
        return unknown(`the launch could not be withdrawn: ${messageOf(err)}. ${openWithdrawal(dir)}`);
      }
      const found = await observe(ref);
      return found.kind === 'unknown' && found.claimedAt === undefined ? unknown(`${found.reason}. ${openWithdrawal(dir)}`) : found;
    },

    async requestStop(ref) {
      await askToStop(attemptDir(ref), ref.attemptId);
    },

    async forceStop(ref) {
      const dir = attemptDir(ref);
      // So that the supervisor, if it wakes up, stops the work as well.
      await askToStop(dir, ref.attemptId).catch(() => {});
      const seen = new Set<string>();
      for (const deadline = Date.now() + FORCE_STOP_MS; ; await sleep(50)) {
        const found = await observe(ref);
        if (found.kind !== 'alive' && found.kind !== 'unknown') return found;
        const start = await readStart(dir, ref.attemptId).catch(() => undefined);
        // The PIDs of another boot name strangers.
        if (start?.kind !== 'started' || (await currentBoot().catch(() => undefined)) !== start.claim.boot) return found;
        if (Date.now() >= deadline) return found;
        // Looked up again each time: a looping shell's current command changes faster than one look.
        const work = await lookForWork(dir, { claim: start.claim, stepDir: ref.stepDir, seen }, lookups).catch(() => undefined);
        if (!work?.listed) continue;
        const targets = work.targets.filter((p) => p.pid !== process.pid);
        for (const target of targets) {
          const why = await kill(dir, ref, target);
          if (why) return { ...found, reason: why };
        }
        if (work.supervisor) signal(work.supervisor.pid, 'SIGCONT'); // suspended, it could not record the result
        else if (!targets.length) return observe(ref);
      }
    },
  };

  /** Sends SIGKILL, recorded before and after. Returns what kept it from doing so, if anything did. */
  async function kill(dir: string, { attemptId }: AttemptRef, target: Process): Promise<string | undefined> {
    const send = { attempt: attemptId, send: randomUUID(), pid: target.pid, startedAt: target.startedAt, signal: 'SIGKILL' as const };
    const note = (what: { state: 'sending' | 'accepted'; tick: number } | { state: 'failed' }) => record(dir, { ...send, ...what, at: new Date().toISOString() });
    try { note({ state: 'sending', tick: tick() }); } catch (err) {
      // It can be in the file all the same, and must then not pass for a signal.
      try { note({ state: 'failed' }); } catch { /* as above */ }
      return `process ${target.pid} is not stopped, because Rails cannot record the signal in ${FILES.signals}: ${messageOf(err)}`;
    }
    const { sent, why } = await signalTarget(target, ['SIGKILL'], lookups);
    for (let tries = 1; ; tries++) {
      try { note(sent === undefined ? { state: 'failed' } : { state: 'accepted', tick: sent }); break; } catch {
        if (tries === OUTCOME_TRIES) break; // The send stays without an outcome, which readers allow for.
        await sleep(100);
      }
    }
    return why;
  }

  /** Whether a closer took the name but could not say so. Nothing had started, and nobody is about to. */
  async function isLeftOpen(dir: string, ref: AttemptRef): Promise<boolean> {
    try {
      await readRecord<Claim>(dir, FILES.claim, ref.attemptId, isClaim);
      return false;
    } catch (err) {
      if (!(err instanceof IncompleteRecord)) return false;
    }
    try { if (locksHeld(dir)) return false; } catch { return false; }
    return !hasStarted(dir);
  }
}

/**
 * What the owner can do about a withdrawal that did not succeed. A launch can arrive between any look at what runs and
 * what is done about it, and giving back the access can be what lets it start. The files then are the only sign of it, so
 * nothing that loses one of them is safe to advise.
 */
export const openWithdrawal = (dir: string): string =>
  `Rails tries again by itself, and must be able to read and write ${dir} for that. Restore this access in place and keep every original file there: a launch may still arrive, even if nothing of this step runs now, and only these files can show it. ` +
  'If they are lost, keep this run blocked until they are recovered, or until a waiting launch and surviving work are both ruled out in another way';

/** Adds one line to signals.log, whole and on disk before this returns. Throws otherwise. */
function record(dir: string, entry: SignalRecord) {
  const fd = openSync(path.join(dir, FILES.signals), 'a', 0o600);
  try { writeWhole(fd, `\n${JSON.stringify(entry)}`, null); } finally { closeSync(fd); }
}

/** Creates stop.json unless it exists: the first request stands. */
async function askToStop(dir: string, attempt: string) {
  try {
    await fillDurably(await open(path.join(dir, FILES.stop), 'wx', 0o600), JSON.stringify({ attempt, at: new Date().toISOString() }));
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw err;
  }
  await syncDirectory(dir);
}
