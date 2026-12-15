// The files through which Rails and an attempt's supervisor agree on who may run the work and how it
// ended. Plain JavaScript, because bin/attempt-supervisor.mjs runs it without a compiler.
//
// The right to run an attempt is one file name, `claim.json`. A supervisor takes it with `started`
// or `refused`, Rails with `revoked`. Whoever creates the name first decides, for good.

import { randomUUID } from 'node:crypto';
import { link, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** @typedef {{ attempt: string, kind: 'started', pid: number, boot: string, treeLock: string, supervisorLock: string, pane?: string, at: string }} StartedClaim */
/** @typedef {{ attempt: string, kind: 'refused' | 'revoked', why: string, at: string }} ClosedClaim No work runs under it. */
/** @typedef {StartedClaim | ClosedClaim} Claim */
/** @typedef {{ attempt: string, kind: 'exited', code: number, signal?: string, stopped: boolean, at: string }} Exited */
/** @typedef {{ attempt: string, kind: 'never-ran', why: string, at: string }} NeverRan The claim was won, but the command could not be started. */
/** @typedef {Exited | NeverRan} Completion */

export const FILES = {
  script: 'run.sh',
  claim: 'claim.json',
  completion: 'completion.json',
  stop: 'stop.json',
  /** Held by the supervisor and inherited by its command. */
  treeLock: 'tree.lock',
  /** Held by the supervisor alone. */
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
  await syncDirectory(path.dirname(file));
}

/** Writes or replaces `file` in one step. @param {string} file @param {string} content */
export const replaceFile = (file, content, mode = 0o600) => publishWhole(file, content, mode, rename);

/**
 * Claims the attempt for work. False when the claim was already taken. Needs hard links: throws
 * without them.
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
 * A file system without hard links still gets one winner, because creating the name is exclusive. A
 * reader can then see the name before its content, which says only that nothing is known yet.
 * @param {string} dir @param {ClosedClaim} claim @returns {Promise<boolean>}
 */
export async function closeClaim(dir, claim) {
  const file = path.join(dir, FILES.claim);
  const content = JSON.stringify(claim);
  try {
    await publishWhole(file, content, 0o600, link);
    return true;
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return false;
  }
  let created = false;
  try {
    const handle = await open(file, 'wx', 0o600);
    created = true;
    await fillDurably(handle, content);
    await syncDirectory(dir);
    return true;
  } catch (err) {
    if (!created && codeOf(err) === 'EEXIST') return false;
    // An empty claim would leave the attempt unknown for good. It is ours, and we start nothing.
    if (created) await rm(file, { force: true });
    throw err;
  }
}
