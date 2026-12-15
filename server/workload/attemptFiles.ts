// One attempt's directory, `<stepDir>/attempt-<attemptId>/`, and what it says about the attempt. This
// is Rails' side of attemptProtocol.mjs; bin/attempt-supervisor.mjs is the other. It returns facts. What
// to do about them is decided elsewhere.

import { closeSync, fstatSync, openSync, statSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Ending, Observation } from '../../shared/attempt';
import {
  closeClaim, codeOf, completeClosure, fileId, FILES, hasStarted, PROBE_LOCK, replaceFile, syncDirectory,
  type Claim, type ClosedClaim, type Completion, type Exited, type Note, type StartedClaim,
} from './attemptProtocol.mjs';
import * as macProcesses from './processes.mjs';
import { idOf, isBootSession, signal, workOf, type Process } from './processes.mjs';

export interface AttemptRef {
  /** The WF_STEP_DIR of the step's processes, spelled the same way. */
  stepDir: string;
  attemptId: string;
}

export interface AttemptFiles {
  /** Writes the script the supervisor will run. Call it before the first launch. Returns the attempt's directory. */
  prepare(ref: AttemptRef, script: string): Promise<string>;
  /** Does not change anything. Costs a process listing once no lock shows the work alive. */
  observe(ref: AttemptRef): Promise<Observation>;
  /**
   * Makes sure an unclaimed attempt never starts. A claim that came first stands, and is what this
   * returns. Repeat it on `unknown`: it finishes a withdrawal that was cut short.
   */
  revoke(ref: AttemptRef, why: string): Promise<Observation>;
  /** Asks the supervisor to stop the command. Repeating it changes nothing. */
  requestStop(ref: AttemptRef): Promise<void>;
  /**
   * Kills the work that provably belongs to the attempt, for when its supervisor is gone or does not
   * act. Never the supervisor: it may be the only one that knows the result. Returns what is left to
   * see, at the latest after a few seconds.
   */
  forceStop(ref: AttemptRef): Promise<Observation>;
}

/** The process lookups, so that tests can make one fail or take its moment. */
export type ProcessLookups = Pick<typeof macProcesses, 'bootSession' | 'listProcesses' | 'lockHoldersOf'>;

const ATTEMPT_ID = /^[A-Za-z0-9_-]+$/;
const FORCE_STOP_MS = 5000;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const unknown = (reason: string, ended?: Ending): Observation => ({ kind: 'unknown', reason, ...(ended ? { ended } : {}) });

export function attemptDir({ stepDir, attemptId }: AttemptRef): string {
  if (!ATTEMPT_ID.test(attemptId)) throw new Error(`invalid attempt id: ${JSON.stringify(attemptId)}`);
  return path.join(stepDir, `attempt-${attemptId}`);
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isTime = (v: unknown): v is string => isText(v) && !Number.isNaN(Date.parse(v));

function isClaim(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'refused' || v.kind === 'revoked') return isText(v.why);
  return v.kind === 'started' && Number.isSafeInteger(v.pid) && Number(v.pid) > 1 && isBootSession(v.boot) && isText(v.mark) &&
    isText(v.treeLock) && isText(v.supervisorLock) && (v.pane === undefined || isText(v.pane));
}
function isCompletion(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'never-ran') return isText(v.why);
  return v.kind === 'exited' && Number.isSafeInteger(v.code) && typeof v.stopped === 'boolean' && (v.signal === undefined || isText(v.signal));
}

function isNote(v: Partial<Record<string, unknown>>): boolean {
  return (v.why === undefined || isText(v.why)) && (v.ended === undefined || (typeof v.ended === 'object' && v.ended !== null && isCompletion(v.ended)));
}

/** Undefined when the file does not exist or says nothing. Throws when it cannot be read or is not about this attempt. */
async function readRecord<T>(dir: string, name: string, attempt: string, valid: (v: Record<string, unknown>) => boolean): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(dir, name), 'utf8');
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return undefined;
    throw new Error(`${name} cannot be read: ${messageOf(err)}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new IncompleteRecord(`${name} is incomplete or damaged`); }
  if (typeof value !== 'object' || value === null) throw new Error(`${name} is damaged`);
  const record = value as Record<string, unknown>;
  if (record.attempt !== attempt) throw new Error(`${name} is about another attempt`);
  if (!valid(record) || !isTime(record.at)) throw new Error(`${name} is damaged`);
  return record as T;
}
class IncompleteRecord extends Error {}

/** `gone`: the file is not the one the claim names, so it says nothing. Throws when it cannot be checked. */
function probe(file: string, id: string): 'held' | 'free' | 'gone' {
  try {
    let state: 'held' | 'free' = 'free';
    let found: string;
    try {
      // Opened and closed in one go: nothing this process starts can inherit the probe's own lock.
      const fd = openSync(file, PROBE_LOCK);
      try { found = fileId(fstatSync(fd, { bigint: true })); } finally { closeSync(fd); }
    } catch (err) {
      if (codeOf(err) !== 'EAGAIN') throw err;
      state = 'held';
      found = fileId(statSync(file, { bigint: true }));
    }
    return found === id ? state : 'gone';
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return 'gone';
    throw new Error(`${path.basename(file)} cannot be checked: ${messageOf(err)}`);
  }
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
  if (closed) return closed;
  // Without its directory there is no telling whether a claim was ever made.
  if (!(await stat(dir).catch(() => undefined))) throw new Error(`the attempt's directory is missing: ${dir}`);
  return { kind: 'unclaimed' };
}

const toEnding = ({ at, code, signal: name, stopped }: Exited): Ending => ({ at, code, ...(name === undefined ? {} : { signal: name }), stopped });
const describe = (processes: Process[]) => `process ${processes.slice(0, 5).map((p) => p.pid).join(', ')}${processes.length > 5 ? ` and ${processes.length - 5} more` : ''}`;

/** What can be seen of the work. `over` only if nothing can. */
type Signs =
  | { kind: 'over'; evidence: 'reboot' | 'released'; /** Why that is no proof of an end when there is no result either. */ doubts: string[] }
  | { kind: 'alive'; orphaned: boolean; reason?: string }
  | { kind: 'unsure'; reason: string };

export function createAttemptFiles(lookups: ProcessLookups = macProcesses): AttemptFiles {
  let boot: Promise<string> | undefined;
  /** It cannot change while this process lives. A failed lookup is tried again. */
  function currentBoot(): Promise<string> {
    boot ??= lookups.bootSession().catch((err) => { boot = undefined; throw err; });
    return boot;
  }

  async function lookForWork(dir: string, { stepDir }: AttemptRef, claim: StartedClaim): Promise<Signs> {
    const doubts: string[] = [];
    let rebooted = false;
    try {
      const current = await currentBoot();
      if (!isBootSession(current)) throw new Error('the boot session could not be read');
      rebooted = current !== claim.boot;
    } catch (err) { doubts.push(messageOf(err)); }
    try {
      const own = probe(path.join(dir, FILES.supervisorLock), claim.supervisorLock);
      const tree = probe(path.join(dir, FILES.treeLock), claim.treeLock);
      const held = own === 'held' || tree === 'held';
      if (held && !rebooted) return { kind: 'alive', orphaned: own === 'free' };
      if (tree === 'gone') doubts.push('tree.lock is missing or was replaced');

      const work = workOf(await lookups.listProcesses(), {
        ...(rebooted ? {} : { leader: claim.pid }), claimedAt: Date.parse(claim.at), mark: claim.mark, stepDir,
      });
      // Nothing outlives a reboot, so one of the two is wrong.
      if (rebooted) {
        return held || work.ours.length
          ? { kind: 'unsure', reason: 'its claim was made before the last restart of this Mac, but its work still runs' }
          : { kind: 'over', evidence: 'reboot', doubts: [] };
      }
      if (work.supervisor || work.ours.length) {
        return { kind: 'alive', orphaned: !work.supervisor, ...(!work.supervisor ? { reason: `${describe(work.ours)} that this step started still runs` } : {}) };
      }
      if (work.orphans.length) {
        return { kind: 'alive', orphaned: true, reason: `${describe(work.orphans)} seems to be left over from this step, but that cannot be proven, so Rails does not stop it. If it is, end it yourself` };
      }
      if (work.mentions.length) {
        return { kind: 'unsure', reason: `${describe(work.mentions)} names this step, but may have nothing to do with it, so Rails does not stop it. Check it, and end it if it works for this step` };
      }
    } catch (err) {
      return { kind: 'unsure', reason: [...doubts, messageOf(err)].join('. ') };
    }
    return { kind: 'over', evidence: 'released', doubts };
  }

  async function observe(ref: AttemptRef): Promise<Observation> {
    const dir = attemptDir(ref);
    try {
      const start = await readStart(dir, ref.attemptId);
      if (start.kind === 'unclaimed') return start;
      if (start.kind !== 'started') return { kind: 'never-started', why: start.why };
      const { claim } = start;
      const signs = await lookForWork(dir, ref, claim);

      // Read last: the supervisor saves the result before it lets a lock go, so if its locks were free
      // and there still is none, it died.
      let result: Completion | undefined, damage: string | undefined;
      try { result = await readRecord<Completion>(dir, FILES.completion, ref.attemptId, isCompletion); } catch (err) { damage = messageOf(err); }
      if (result?.kind === 'never-ran') return { kind: 'never-started', why: result.why };
      const note = await readRecord<Note>(dir, FILES.supervisorLock, ref.attemptId, isNote).catch(() => undefined); // it can be half written
      const exited = result ?? note?.ended;
      const ended = exited && toEnding(exited);

      if (signs.kind === 'alive') {
        const { orphaned } = signs;
        const reason = (orphaned ? undefined : note?.why) ?? signs.reason ?? (ended && 'something that this step started still runs');
        return {
          kind: 'alive', claimedAt: claim.at, orphaned, ...(claim.pane === undefined ? {} : { pane: claim.pane }), ...(ended ? { ended } : {}), ...(reason ? { reason } : {}),
        };
      }
      if (signs.kind === 'unsure') return unknown(signs.reason, ended);
      if (ended) return { kind: 'completed', claimedAt: claim.at, ...ended };
      const doubts = [start.doubt, ...signs.doubts, damage].filter((v) => v !== undefined);
      return doubts.length ? unknown(doubts.join('. ')) : { kind: 'dead', claimedAt: claim.at, evidence: signs.evidence };
    } catch (err) {
      return unknown(messageOf(err));
    }
  }

  return {
    async prepare(ref, script) {
      const dir = attemptDir(ref);
      await mkdir(dir, { recursive: true });
      await syncDirectory(ref.stepDir);
      await replaceFile(path.join(dir, FILES.script), script, 0o755);
      return dir;
    },

    observe,

    async revoke(ref, why) {
      const dir = attemptDir(ref);
      const closed: ClosedClaim = { attempt: ref.attemptId, kind: 'revoked', why, at: new Date().toISOString() };
      try {
        // A missing claim.json must not let started work pass for withdrawn.
        if (!hasStarted(dir) && !(await closeClaim(dir, closed)) && (await isLeftOpen(dir, ref))) await completeClosure(dir, closed);
      } catch (err) {
        return unknown(`the launch could not be withdrawn: ${messageOf(err)}`);
      }
      return observe(ref);
    },

    async requestStop(ref) {
      await replaceFile(path.join(attemptDir(ref), FILES.stop), JSON.stringify({ attempt: ref.attemptId, at: new Date().toISOString() }));
    },

    async forceStop(ref) {
      const dir = attemptDir(ref);
      const seen = new Set<string>();
      let announced = false;
      for (const deadline = Date.now() + FORCE_STOP_MS; ; await sleep(50)) {
        const found = await observe(ref);
        if (found.kind !== 'alive' && found.kind !== 'unknown') return found;
        const start = await readStart(dir, ref.attemptId).catch(() => undefined);
        // The PIDs of another boot name strangers.
        if (start?.kind !== 'started' || (await currentBoot().catch(() => undefined)) !== start.claim.boot) return found;
        if (Date.now() >= deadline) return found;
        // Looked up again each time: a looping shell's current command changes faster than one look.
        const work = await provenWork(dir, ref, start.claim, seen).catch(() => undefined);
        if (!work) continue;
        if (work.pids.length && !announced) {
          // So that the supervisor, if it wakes up to record the result, does not take our signal for the command's own ending.
          await replaceFile(path.join(dir, FILES.stop), JSON.stringify({ attempt: ref.attemptId, at: new Date().toISOString(), forced: true })).catch(() => {});
          announced = true;
        }
        for (const pid of work.pids) signal(pid, 'SIGKILL');
        if (work.supervisor) signal(work.supervisor.pid, 'SIGCONT'); // suspended, it could not record the result
        else if (!work.pids.length) return observe(ref);
      }
    },
  };

  /** The work that may be signalled. `seen` keeps it known once orphaned. Rejects when processes cannot be listed. */
  async function provenWork(dir: string, { stepDir }: AttemptRef, claim: StartedClaim, seen: Set<string>) {
    const lock = path.join(dir, FILES.treeLock);
    const processes = await lookups.listProcesses();
    let holders: number[] = [];
    // After the listing, so that a PID given out in between is that of a holder. A failure leaves the other proof.
    try { if (probe(lock, claim.treeLock) === 'held') holders = await lookups.lockHoldersOf(lock); } catch { /* as above */ }
    const { supervisor, ours } = workOf(processes, { leader: claim.pid, claimedAt: Date.parse(claim.at), mark: claim.mark, stepDir },
      (p) => seen.has(idOf(p)) || holders.includes(p.pid));
    for (const p of ours) seen.add(idOf(p));
    return { supervisor, pids: ours.map((p) => p.pid).filter((pid) => pid !== process.pid) };
  }

  /** Whether a closer took the name but could not say so. Nothing had started, and nobody is about to. */
  async function isLeftOpen(dir: string, ref: AttemptRef): Promise<boolean> {
    try {
      await readRecord<Claim>(dir, FILES.claim, ref.attemptId, isClaim);
      return false;
    } catch (err) {
      if (!(err instanceof IncompleteRecord)) return false;
    }
    for (const name of [FILES.treeLock, FILES.supervisorLock]) {
      try { closeSync(openSync(path.join(dir, name), PROBE_LOCK)); } catch (err) { if (codeOf(err) !== 'ENOENT') return false; }
    }
    return !hasStarted(dir);
  }
}
