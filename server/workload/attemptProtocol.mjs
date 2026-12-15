// The files through which Rails and an attempt's supervisor agree on who may run the work and how it
// ended. Plain JavaScript, because bin/attempt-supervisor.mjs runs it without a compiler.
//
// The right to run an attempt is one file name, `claim.json`. A supervisor takes it with `started`
// or `refused`, Rails with `revoked`. Whoever creates the name first decides, for good: the name is
// never removed again, whatever fails afterwards.
//
// Before any work runs, the winner also writes its claim into the lock file it holds. A claim.json that
// is lost or damaged later can then not pass for an attempt that never started.

import { randomUUID } from 'node:crypto';
import { fsyncSync, ftruncateSync, statSync, writeSync } from 'node:fs';
import { link, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** @typedef {{ attempt: string, kind: 'started', pid: number, boot: string, mark: string, treeLock: string, supervisorLock: string, pane?: string, at: string }} StartedClaim */
/** @typedef {{ attempt: string, kind: 'refused' | 'revoked', why: string, at: string }} ClosedClaim No work runs under it. */
/** @typedef {StartedClaim | ClosedClaim} Claim */
/** @typedef {{ attempt: string, kind: 'exited', code: number, signal?: string, stopped: boolean, at: string }} Exited */
/** @typedef {{ attempt: string, kind: 'never-ran', why: string, at: string }} NeverRan The claim was won, but the command could not be started. */
/** @typedef {Exited | NeverRan} Completion */
/** @typedef {{ attempt: string, at: string, why?: string, ended?: Exited }} Note `why`: what keeps the supervisor from finishing. `ended`: the result, which may not be on disk anywhere else. */

export const FILES = {
  script: 'run.sh',
  claim: 'claim.json',
  completion: 'completion.json',
  stop: 'stop.json',
  /** Held by the supervisor until it has saved the result, and inherited by its command. Holds a copy of the claim once work may have run. */
  treeLock: 'tree.lock',
  /** Held by the supervisor alone, to its end. Holds its note once work may have run: it can write there even when the directory refuses new files. */
  supervisorLock: 'supervisor.lock',
};

// Darwin <fcntl.h>. Elsewhere these bits mean something else, so an open with them locks nothing.
const O_RDWR = 0x2, O_NONBLOCK = 0x4, O_SHLOCK = 0x10, O_EXLOCK = 0x20, O_CREAT = 0x200;
/** Opens and locks, or fails with EAGAIN while anyone else holds the lock. */
export const TAKE_LOCK = O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK;
/** Opens if nobody holds the lock, else fails with EAGAIN. Never creates the file. */
export const PROBE_LOCK = O_NONBLOCK | O_SHLOCK;

/**
 * The identity of a lock file: a file that replaced it has another one. BigInt stats, because some file
 * systems number files beyond what a double holds.
 * @param {import('node:fs').BigIntStats} stats
 */
export const fileId = (stats) => `${stats.dev}:${stats.ino}`;

/** @param {unknown} err */
export const codeOf = (err) => /** @type {NodeJS.ErrnoException} */ (err)?.code;

/** Puts a name in `dir` beyond the reach of a power cut. @param {string} dir */
export async function syncDirectory(dir) {
  const handle = await open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Replaces the content of an open file, not in one step. @param {number} fd @param {Claim | Note} record */
export function writeInto(fd, record) {
  ftruncateSync(fd, 0);
  writeSync(fd, JSON.stringify(record), 0);
  fsyncSync(fd);
}

/** Whether work of this attempt may have run, whatever claim.json says. @param {string} dir */
export function hasStarted(dir) {
  const size = (/** @type {string} */ name) => statSync(path.join(dir, name), { throwIfNoEntry: false })?.size;
  // tree.lock is always created first, so without it the other one shows that it was removed. Hence this order.
  const own = size(FILES.supervisorLock), tree = size(FILES.treeLock);
  return Boolean(tree || own) || (own !== undefined && tree === undefined) || size(FILES.completion) !== undefined;
}

/** @param {import('node:fs/promises').FileHandle} handle @param {string} content */
async function fillDurably(handle, content) {
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally { await handle.close(); }
}

/**
 * Writes `content` aside and hands it to `publish`, so that a reader of `file` sees all of it or none.
 * @param {string} file @param {string} content @param {number} mode
 * @param {(from: string, to: string) => Promise<void>} publish
 */
async function publishWhole(file, content, mode, publish) {
  const aside = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}`);
  try {
    await fillDurably(await open(aside, 'wx', mode), content);
    await publish(aside, file);
  } finally { await rm(aside, { force: true }); }
}

/** Writes or replaces `file` in one step. @param {string} file @param {string} content */
export async function replaceFile(file, content, mode = 0o600) {
  await publishWhole(file, content, mode, rename);
  await syncDirectory(path.dirname(file));
}

/**
 * Claims the attempt for work. False when the claim was already taken. Needs hard links: throws
 * without them. The caller must sync the directory before it starts work.
 * @param {string} dir @param {StartedClaim} claim @returns {Promise<boolean>}
 */
export async function claimWork(dir, claim) {
  try {
    await publishWhole(path.join(dir, FILES.claim), JSON.stringify(claim), 0o600, link);
    return true;
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false;
    throw err;
  }
}

/**
 * Takes the claim so that the attempt can never start. False when the claim was already taken.
 *
 * A file system without hard links still gets one winner, because creating the name is exclusive. The
 * empty name alone already keeps every launch out, but a reader learns nothing from it until the
 * content replaces it. If that fails the name stays, and completeClosure can finish the job.
 * @param {string} dir @param {ClosedClaim} claim @returns {Promise<boolean>}
 */
export async function closeClaim(dir, claim) {
  const file = path.join(dir, FILES.claim);
  const content = JSON.stringify(claim);
  try {
    await publishWhole(file, content, 0o600, link);
    await syncDirectory(dir);
    return true;
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false;
  }
  try {
    await (await open(file, 'wx', 0o600)).close();
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false;
    throw err;
  }
  await replaceFile(file, content);
  return true;
}

/** Fills in a claim that its closer left without content. Only for an attempt that never started. @param {string} dir @param {ClosedClaim} claim */
export const completeClosure = (dir, claim) => replaceFile(path.join(dir, FILES.claim), JSON.stringify(claim));
