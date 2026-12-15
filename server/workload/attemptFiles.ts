// One attempt's directory, `<stepDir>/attempt-<attemptId>/`, and what it says about the attempt. This
// is Rails' side of attemptProtocol.mjs; bin/attempt-supervisor.mjs is the other. It returns facts. What
// to do about them is decided elsewhere.

import { closeSync, fstatSync, openSync, statSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Observation } from '../../shared/attempt';
import {
  closeClaim, codeOf, fileId, FILES, PROBE_LOCK, replaceFile, syncDirectory, type Claim, type Completion, type StartedClaim,
} from './attemptProtocol.mjs';
import * as macProcesses from './processes.mjs';
import { belongsToStep, groupOf, mayBelongToStep, signal, treeOf, type Process } from './processes.mjs';

export interface AttemptRef {
  /** The WF_STEP_DIR of the step's processes, spelled the same way. */
  stepDir: string;
  attemptId: string;
}

export interface AttemptFiles {
  /** Writes the script the supervisor will run. Call it before the first launch. Returns the attempt's directory. */
  prepare(ref: AttemptRef, script: string): Promise<string>;
  /** Does not change anything. Costs a process listing only when the lock cannot tell. */
  observe(ref: AttemptRef): Promise<Observation>;
  /** Makes sure an unclaimed attempt never starts. A claim that came first stands, and is what this returns. */
  revoke(ref: AttemptRef, why: string): Promise<Observation>;
  /** Asks the supervisor to stop the command. Repeating it changes nothing. */
  requestStop(ref: AttemptRef): Promise<void>;
  /**
   * Kills what verifiably belongs to the attempt, its supervisor included, for when that supervisor is
   * gone or does not act. Returns what is left to see, at the latest after a few seconds.
   */
  forceStop(ref: AttemptRef): Promise<Observation>;
}

/** The process lookups, so that tests can make one fail or take its moment. */
export type ProcessLookups = Pick<typeof macProcesses, 'bootSession' | 'listProcesses' | 'writersOf'>;

const ATTEMPT_ID = /^[A-Za-z0-9_-]+$/;
const FORCE_STOP_MS = 5000;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const unknown = (reason: string): Observation => ({ kind: 'unknown', reason });

export function attemptDir({ stepDir, attemptId }: AttemptRef): string {
  if (!ATTEMPT_ID.test(attemptId)) throw new Error(`invalid attempt id: ${JSON.stringify(attemptId)}`);
  return path.join(stepDir, `attempt-${attemptId}`);
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isTime = (v: unknown): v is string => isText(v) && !Number.isNaN(Date.parse(v));

function isClaim(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'refused' || v.kind === 'revoked') return isText(v.why);
  return v.kind === 'started' && Number.isSafeInteger(v.pid) && Number(v.pid) > 1 && isText(v.boot) &&
    isText(v.treeLock) && isText(v.supervisorLock) && (v.pane === undefined || isText(v.pane));
}
function isCompletion(v: Partial<Record<string, unknown>>): boolean {
  if (v.kind === 'never-ran') return isText(v.why);
  return v.kind === 'exited' && Number.isSafeInteger(v.code) && typeof v.stopped === 'boolean' && (v.signal === undefined || isText(v.signal));
}

/** Undefined when the file does not exist. Throws when it cannot be read or is not about this attempt. */
async function readRecord<T>(dir: string, name: string, attempt: string, valid: (v: Record<string, unknown>) => boolean): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(dir, name), 'utf8');
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return undefined;
    throw new Error(`${name} cannot be read: ${messageOf(err)}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${name} is incomplete or damaged`); }
  if (typeof value !== 'object' || value === null) throw new Error(`${name} is damaged`);
  const record = value as Record<string, unknown>;
  if (record.attempt !== attempt) throw new Error(`${name} is about another attempt`);
  if (!valid(record) || !isTime(record.at)) throw new Error(`${name} is damaged`);
  return record as T;
}

/** Whether someone holds the lock file the claim names. Throws when the file is not that one. */
function isHeld(file: string, id: string): boolean {
  const name = path.basename(file);
  let held = false;
  let found: string;
  try {
    // Opened and closed in one go: nothing this process starts can inherit the probe's own lock.
    const fd = openSync(file, PROBE_LOCK);
    try { found = fileId(fstatSync(fd, { bigint: true })); } finally { closeSync(fd); }
  } catch (err) {
    if (codeOf(err) === 'ENOENT') throw new Error(`${name} is missing`);
    if (codeOf(err) !== 'EAGAIN') throw new Error(`${name} cannot be checked: ${messageOf(err)}`);
    held = true;
    try { found = fileId(statSync(file, { bigint: true })); } catch (cause) { throw new Error(`${name} cannot be checked: ${messageOf(cause)}`); }
  }
  if (found !== id) throw new Error(`${name} was replaced`);
  return held;
}

export function createAttemptFiles(lookups: ProcessLookups = macProcesses): AttemptFiles {
  let boot: Promise<string> | undefined;
  /** It cannot change while this process lives. A failed lookup is tried again. */
  function currentBoot(): Promise<string> {
    boot ??= lookups.bootSession().catch((err) => { boot = undefined; throw err; });
    return boot;
  }

  const readClaim = (dir: string, ref: AttemptRef) => readRecord<Claim>(dir, FILES.claim, ref.attemptId, isClaim);

  /** What the attempt's result says; undefined while there is none. */
  async function result(dir: string, ref: AttemptRef, claim: StartedClaim): Promise<Observation | undefined> {
    const completion = await readRecord<Completion>(dir, FILES.completion, ref.attemptId, isCompletion);
    if (!completion) return undefined;
    if (completion.kind === 'never-ran') return { kind: 'never-started', why: completion.why };
    const { code, signal: name, stopped, at } = completion;
    return { kind: 'completed', claimedAt: claim.at, at, code, ...(name === undefined ? {} : { signal: name }), stopped };
  }

  /**
   * The order matters. The result is read first and again last: the supervisor saves it before it lets
   * the locks go, so a lock found free without a result means that it died, and only if the result is
   * still missing after the lock was seen free.
   */
  async function observeClaimed(dir: string, ref: AttemptRef, claim: StartedClaim): Promise<Observation> {
    const first = await result(dir, ref, claim);
    if (first) return first;
    const alive = (orphaned: boolean): Observation =>
      ({ kind: 'alive', claimedAt: claim.at, orphaned, ...(claim.pane === undefined ? {} : { pane: claim.pane }) });

    /** Why the end cannot be confirmed. Signs of life are still looked for: they outweigh it. */
    const doubts: string[] = [];
    try {
      if ((await currentBoot()) !== claim.boot) return (await result(dir, ref, claim)) ?? { kind: 'dead', claimedAt: claim.at, evidence: 'reboot' };
    } catch (err) { doubts.push(messageOf(err)); }
    let orphaned = false;
    try { orphaned = !isHeld(path.join(dir, FILES.supervisorLock), claim.supervisorLock); } catch { /* Only the tree lock decides about life. */ }
    try { if (isHeld(path.join(dir, FILES.treeLock), claim.treeLock)) return alive(orphaned); } catch (err) { doubts.push(messageOf(err)); }
    try {
      const processes = await lookups.listProcesses();
      const group = groupOf(processes, claim.pid, Date.parse(claim.at));
      if (group.length || processes.some((p) => mayBelongToStep(p, ref.stepDir))) {
        return (await result(dir, ref, claim)) ?? alive(!group.some((p) => p.pid === claim.pid));
      }
    } catch (err) { doubts.push(messageOf(err)); }
    return (await result(dir, ref, claim)) ?? (doubts.length ? unknown(doubts.join('. ')) : { kind: 'dead', claimedAt: claim.at, evidence: 'released' });
  }

  async function observe(ref: AttemptRef): Promise<Observation> {
    const dir = attemptDir(ref);
    try {
      const claim = await readClaim(dir, ref);
      if (!claim) {
        // Without its directory there is no telling whether a claim was ever made.
        return (await stat(dir).catch(() => undefined)) ? { kind: 'unclaimed' } : unknown(`the attempt's directory is missing: ${dir}`);
      }
      return claim.kind === 'started' ? await observeClaimed(dir, ref, claim) : { kind: 'never-started', why: claim.why };
    } catch (err) {
      return unknown(messageOf(err));
    }
  }

  /** The PIDs that verifiably belong to the attempt, and everything below them. `seen` keeps them known once orphaned. */
  async function verified(dir: string, ref: AttemptRef, claim: StartedClaim, seen: Set<string>): Promise<number[]> {
    const lock = path.join(dir, FILES.treeLock);
    let holders: number[] = [];
    const asOf = Date.now();
    try {
      isHeld(lock, claim.treeLock); // throws for a replaced file, whose holders prove nothing
      holders = await lookups.writersOf(lock);
    } catch { /* The other evidence still counts. */ }
    let processes: Process[];
    try { processes = await lookups.listProcesses(); } catch { return holders; }
    const key = (p: Process) => `${p.pid}@${p.startedAt}`;
    const roots = [
      ...groupOf(processes, claim.pid, Date.parse(claim.at)),
      ...processes.filter((p) => seen.has(key(p)) || belongsToStep(p, ref.stepDir) || (holders.includes(p.pid) && p.startedAt <= asOf)),
    ];
    const tree = treeOf(processes, roots.map((p) => p.pid));
    for (const p of tree) seen.add(key(p));
    return tree.map((p) => p.pid);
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
      try {
        await closeClaim(attemptDir(ref), { attempt: ref.attemptId, kind: 'revoked', why, at: new Date().toISOString() });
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
      for (const deadline = Date.now() + FORCE_STOP_MS; ;) {
        const found = await observe(ref);
        if (found.kind === 'unclaimed' || found.kind === 'completed' || found.kind === 'never-started') return found;
        const claim = await readClaim(dir, ref).catch(() => undefined);
        // The PIDs of another boot name strangers.
        if (claim?.kind !== 'started' || (await currentBoot().catch(() => undefined)) !== claim.boot) return found;
        // Looked up again each time: a looping shell's current command changes faster than one look.
        const pids = (await verified(dir, ref, claim, seen)).filter((pid) => pid !== process.pid);
        if (!pids.length && found.kind !== 'alive') return found;
        if (Date.now() >= deadline) {
          return pids.length ? { kind: 'alive', claimedAt: claim.at, orphaned: !pids.includes(claim.pid), ...(claim.pane === undefined ? {} : { pane: claim.pane }) } : found;
        }
        for (const pid of pids) signal(pid, 'SIGKILL');
        await sleep(50);
      }
    },
  };
}
