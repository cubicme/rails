// The files through which Rails and an attempt's supervisor agree on who may run the work and how it
// ended. Plain JavaScript, because bin/attempt-supervisor.mjs runs it without a compiler.
//
// The right to run an attempt is one file name, `claim.json`. A supervisor takes it with `started`
// or `refused`, Rails with `revoked`. Whoever creates the name first decides, for good: the name is
// never removed again, whatever fails afterwards.
//
// Before any work runs, the winner also writes its claim into the lock file it holds, creates the empty
// completion.json that will take its result, and looks once more that the claim is still the one it
// won. A claim.json that is lost or damaged later can then not pass for an attempt that never started,
// and a result needs no new name in the directory. While either lock is held, no reader takes the
// absence of a valid claim for a fact: the holder may be about to start the work.
//
// What a step owes. Its command says that the step is done by exiting. Before that, it has to wait for
// every process it started, end it, or hand it over. Handing over is explicit: the process gets a group
// of its own, and neither descriptor 3 (the tree lock) nor WF_ATTEMPT and WF_STEP_DIR. From then on it is
// no work of the step: Rails does not wait for it, stop it or report it. Anything else that the command
// leaves behind keeps the attempt open until it has ended (see remaining.mjs). A process that hides from
// Rails without that intent breaks this contract, and Rails does not promise to find it.

import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { link, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * `treeLock` and `supervisorLock`: the identities of the lock files, which stay the same when the files
 * are moved. `treePosition`: where the supervisor left the position of its tree lock descriptor, beyond
 * the end of the file. The command shares that position by inheriting the descriptor. A later opener
 * of the file has its own.
 * @typedef {{ attempt: string, kind: 'started', pid: number, boot: string, mark: string, treeLock: string, treePosition: number, supervisorLock: string, pane?: string, at: string }} StartedClaim
 */
/** @typedef {{ attempt: string, kind: 'refused' | 'revoked', why: string, at: string }} ClosedClaim No work runs under it. */
/** @typedef {StartedClaim | ClosedClaim} Claim */
/**
 * `stopped`: a termination that the supervisor sent was accepted before the command ended. Rails' own are in signals.log.
 * `at` and `tick`: when the supervisor saw the end.
 * @typedef {{ attempt: string, kind: 'exited', code: number, signal?: string, stopped: boolean, at: string, tick: number }} Exited
 */
/** @typedef {{ attempt: string, kind: 'never-ran', why: string, at: string }} NeverRan The claim was won, but the command could not be started. */
/** @typedef {Exited | NeverRan} Completion */
/** @typedef {{ attempt: string, cwd: string }} Workdir The directory the command runs in. Absolute. */
/** @typedef {{ attempt: string, at: string, why?: string }} Note What keeps the supervisor from finishing. Only for the owner: it can be half written. */
/**
 * One line of signals.log, by Rails. `sending` is on disk before the target is checked and signalled, and
 * the outcome after it, so a send with no outcome was cut short. Every line begins with its line break: one
 * that was cut short is then never complete, and does not spoil the next. `startedAt` names the target with
 * its PID. `at` is when the line was written. `tick` is when the signal was prepared for `sending`, and when
 * it was sent for `accepted`, however late that line was written.
 * @typedef {{ attempt: string, send: string, pid: number, startedAt: number, signal: 'SIGKILL', at: string } & ({ state: 'sending' | 'accepted', tick: number } | { state: 'failed' })} SignalRecord
 */
/** What asks or makes a process end. SIGCONT is none: it only wakes one. @typedef {'SIGTERM' | 'SIGHUP' | 'SIGKILL'} Termination */

export const FILES = {
  script: 'run.sh',
  /** Where the command must run, as Rails authorized it: a Workdir. Written with the script. */
  workdir: 'workdir.json',
  claim: 'claim.json',
  /** Created empty before the work starts, and written once. */
  completion: 'completion.json',
  /** Created once by the first request to stop. */
  stop: 'stop.json',
  /** Rails' stop signals, one SignalRecord per line, only ever added to. Created with the attempt's directory. */
  signals: 'signals.log',
  /** Rails' note of the terminal session that the launch was sent to. Written before the launch, and unknown to the supervisor. */
  terminal: 'terminal.json',
  /** Held by the supervisor until it has saved the result, and inherited by its command. Holds a copy of the claim once work may have run. */
  treeLock: 'tree.lock',
  /** Held by the supervisor alone, to its end. Holds its note once work may have run. */
  supervisorLock: 'supervisor.lock',
};

// Darwin <fcntl.h>. Elsewhere these bits mean something else, so an open with them locks nothing.
const O_RDWR = 0x2, O_NONBLOCK = 0x4, O_SHLOCK = 0x10, O_EXLOCK = 0x20, O_CREAT = 0x200;
/** Opens and locks, or fails with EAGAIN while anyone else holds the lock. */
export const TAKE_LOCK = O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK;
/** Opens if nobody holds the lock, else fails with EAGAIN. Never creates the file. */
export const PROBE_LOCK = O_NONBLOCK | O_SHLOCK;

/**
 * The second name of the tree lock's file, made before the work starts: one of the two can be lost and
 * the lock can still be asked. Without any name, nothing shows whether it is free.
 * @param {string} file
 */
const anchorOf = (file) => `${file}.anchor`;

/** Where the lock file `id` ("device:inode") may be found: by its name, its second name, and through /.vol. @param {string} file @param {string} id */
export function namesOf(file, id) {
  const [dev, ino] = id.split(':');
  return [file, anchorOf(file), `/.vol/${dev}/${ino}`];
}

/**
 * Whether the lock of the file `id` ("device:inode") is held. Asked through `file` while that is still
 * the file, else through another name of it. `missing`: no name leads to it any more, so whether its
 * lock is held cannot be told. Throws when it cannot be told.
 * @param {string} file @param {string} id @returns {'held' | 'free' | 'missing'}
 */
export function lockState(file, id) {
  for (const name of namesOf(file, id)) {
    try {
      // Opened and closed in one go: nothing the caller starts can inherit the probe's own lock.
      const fd = openSync(name, PROBE_LOCK);
      let found;
      try { found = fileId(fstatSync(fd, { bigint: true })); } finally { closeSync(fd); }
      if (found === id) return 'free';
    } catch (err) {
      const code = codeOf(err);
      if (code === 'EAGAIN') {
        const stats = statSync(name, { bigint: true, throwIfNoEntry: false });
        if (stats && fileId(stats) === id) return 'held';
        continue;
      }
      // /.vol is there only for some file systems.
      if (code === 'ENOENT' || (name !== file && (code === 'ENOTDIR' || code === 'ENOTSUP' || code === 'EINVAL'))) continue;
      throw new Error(`${path.basename(file)} cannot be checked: ${messageOf(err)}`);
    }
  }
  return 'missing';
}

/**
 * The identity of a lock file: a file that replaced it has another one. BigInt stats, because some file
 * systems number files beyond what a double holds.
 * @param {{ dev: bigint, ino: bigint }} stats
 */
export const fileId = (stats) => `${stats.dev}:${stats.ino}`;

/**
 * Microseconds on the clock that all processes of one boot share. It puts a signal of Rails and the end
 * that the supervisor saw in order. The time of day cannot: both often fall into one millisecond, and
 * it can be set in between.
 */
export const tick = () => Number(process.hrtime.bigint() / 1000n);

/** @param {unknown} err */
export const codeOf = (err) => /** @type {NodeJS.ErrnoException} */ (err)?.code;
/** @param {unknown} err */
export const messageOf = (err) => (err instanceof Error ? err.message : String(err));

/** Puts a name in `dir` beyond the reach of a power cut. @param {string} dir */
export async function syncDirectory(dir) {
  const handle = await open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * Writes all of `text`, on disk before this returns, or throws. The system may take only a part of it
 * and report no error. `position`: null to append.
 * @param {number} fd @param {string} text @param {number | null} position
 */
export function writeWhole(fd, text, position) {
  const size = Buffer.byteLength(text), written = writeSync(fd, text, position);
  if (written !== size) throw new Error(`only ${written} of ${size} bytes could be written`);
  fsyncSync(fd);
}

/** Replaces the content of an open file, not in one step. @param {number} fd @param {Claim | Note} record */
export function writeInto(fd, record) {
  ftruncateSync(fd, 0);
  writeWhole(fd, JSON.stringify(record), 0);
}

/**
 * Gives the file of the held tree lock its second name. Only for the winner of the claim, before its
 * work. A name left by a supervisor that died before it claimed is replaced.
 * @param {string} dir @param {string} id the identity of the locked file
 */
export async function anchorTreeLock(dir, id) {
  const file = path.join(dir, FILES.treeLock), anchor = anchorOf(file);
  await rm(anchor, { force: true });
  await link(file, anchor);
  if (fileId(await stat(anchor, { bigint: true })) !== id) throw new Error(`${FILES.treeLock} was replaced`);
}

/**
 * Whether tree.lock holds a copy of a claim, whole or not. Before the claim, the supervisor makes it
 * long for a moment, but only with a hole, which reads as zeros.
 * @param {string} file
 */
function hasCopy(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch (err) {
    if (codeOf(err) === 'ENOENT') return false;
    throw err;
  }
  try {
    const first = Buffer.alloc(1);
    return readSync(fd, first, 0, 1, 0) === 1 && first[0] !== 0;
  } finally { closeSync(fd); }
}

/** Whether work of this attempt may have run, whatever claim.json says. @param {string} dir */
export function hasStarted(dir) {
  const size = (/** @type {string} */ name) => statSync(path.join(dir, name), { throwIfNoEntry: false })?.size;
  // tree.lock is always created first, so without it the other one shows that it was removed. Hence this order.
  const own = size(FILES.supervisorLock), tree = size(FILES.treeLock);
  return (Boolean(tree) && hasCopy(path.join(dir, FILES.treeLock))) || Boolean(own) || (own !== undefined && tree === undefined) || size(FILES.completion) !== undefined;
}

/** Writes `content` into a file just opened, and closes it, all of it on disk. @param {import('node:fs/promises').FileHandle} handle @param {string} content */
export async function fillDurably(handle, content) {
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
 * Claims the attempt for work. Returns the identity of the file it put in place as claim.json, or
 * undefined when the claim was already taken. Needs hard links: throws without them. The caller must
 * sync the directory before it starts work.
 * @param {string} dir @param {StartedClaim} claim @returns {Promise<string | undefined>}
 */
export async function claimWork(dir, claim) {
  let id = '';
  try {
    await publishWhole(path.join(dir, FILES.claim), JSON.stringify(claim), 0o600, async (from, to) => {
      id = fileId(await stat(from, { bigint: true }));
      await link(from, to);
    });
    return id;
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return undefined;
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

/**
 * Why the command cannot run in `cwd`, or undefined when it can. Its window starts elsewhere when the directory is gone, and nothing
 * that runs elsewhere is the work Rails authorized.
 * @param {string} cwd
 * @returns {string | undefined}
 */
export function workdirProblem(cwd) {
  try {
    return statSync(cwd).isDirectory() ? undefined : `working directory is not a directory: ${cwd}`;
  } catch (err) {
    return codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR' ? `working directory does not exist: ${cwd}` : `working directory ${cwd} cannot be used: ${messageOf(err)}`;
  }
}
