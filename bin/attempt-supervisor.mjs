#!/usr/bin/env node
// Runs one attempt's run.sh in the terminal it is started in, at most once ever, and records how it
// ended: attempt-supervisor.mjs <attempt directory> <attempt id>. See server/workload/attemptProtocol.mjs.
//
// The order is the contract: hold both locks, publish the claim, run the work, publish the completion,
// and stay until what the work left behind has ended too. The command inherits the tree lock, so it
// still shows as running if this process is killed.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  claimWork, closeClaim, codeOf, fileId, FILES, hasStarted, PROBE_LOCK, replaceFile, syncDirectory, TAKE_LOCK, writeInto,
} from '../server/workload/attemptProtocol.mjs';
import { bootSession, idOf, listProcesses, lockHoldersOf, MARK, markOf, signal, workOf } from '../server/workload/processes.mjs';

/** @typedef {import('../server/workload/attemptProtocol.mjs').StartedClaim} StartedClaim */
/** @typedef {import('../server/workload/attemptProtocol.mjs').Exited} Exited */

const NOT_OURS = 75, REFUSED = 78;
const STOP_POLL_MS = 200, STOP_GRACE_MS = 1000, MAX_WAIT_MS = 2000;

const [dir = '', attempt = ''] = process.argv.slice(2);
const at = (/** @type {string} */ name) => path.join(dir, name);
const now = () => new Date().toISOString();

/** process.stdout would put the terminal it shares with the command into non-blocking mode. @param {string} text */
function say(text) {
  try { writeSync(1, `[rails] ${text}\n`); } catch { /* The window was closed. */ }
}
/** @param {unknown} err */
const messageOf = (err) => (err instanceof Error ? err.message : String(err));

/** @param {string} why @returns {Promise<never>} */
async function refuse(why) {
  say(`This step was not started: ${why}`);
  await closeClaim(dir, { attempt, kind: 'refused', why, at: now() }).catch((err) => say(`The reason could not be saved: ${messageOf(err)}`));
  process.exit(REFUSED);
}
/** @param {string} why @returns {never} */
function leave(why) {
  say(`Nothing was started here: ${why}`);
  process.exit(NOT_OURS);
}

// The terminal sends INT and QUIT to the command as well, and this process must live to record the
// result. A closed window sends HUP to this process only, so HUP and TERM are passed on, once each.
/** @type {Set<NodeJS.Signals>} */
const received = new Set();
let working = false;
for (const name of /** @type {const} */ (['SIGINT', 'SIGQUIT'])) process.on(name, () => {});
for (const name of /** @type {const} */ (['SIGHUP', 'SIGTERM'])) {
  process.on(name, () => {
    if (received.has(name)) return;
    received.add(name);
    if (working) signal(-process.pid, name);
  });
}

if (!attempt || !path.isAbsolute(dir) || path.basename(dir) !== `attempt-${attempt}`) leave(`${dir || '(no directory)'} is not the directory of attempt ${attempt || '(none)'}`);
const isTaken = () => existsSync(at(FILES.claim)) || hasStarted(dir);
if (isTaken()) leave('this attempt was already started or withdrawn');
if (process.platform !== 'darwin') await refuse('steps need exclusive file locks, which Rails supports on macOS only');
// The group is how a survivor is found later, and signals are passed on to all of it.
try { process.kill(-process.pid, 0); } catch { await refuse('its supervisor does not lead a process group. Start it as the command of a terminal window'); }
try { accessSync(at(FILES.script), constants.R_OK); } catch (err) { await refuse(`its script cannot be read: ${messageOf(err)}`); }

/** @param {string} name @returns {Promise<number>} */
async function hold(name) {
  try {
    const fd = openSync(at(name), TAKE_LOCK, 0o600);
    try { closeSync(openSync(at(name), PROBE_LOCK)); } catch (err) {
      if (codeOf(err) === 'EAGAIN') return fd;
      throw err;
    }
  } catch (err) {
    if (codeOf(err) === 'EAGAIN') leave('another supervisor holds this attempt');
    return refuse(`${at(name)} cannot be locked: ${messageOf(err)}. Keep the Rails data on a local disk that supports file locks`);
  }
  return refuse(`locks on ${at(name)} have no effect. Keep the Rails data on a local disk that supports file locks`);
}
const tree = await hold(FILES.treeLock);
const own = await hold(FILES.supervisorLock);
// Asked again now that nobody else can be starting it.
if (isTaken()) leave('this attempt was already started or withdrawn');
const boot = await bootSession().catch((err) => refuse(messageOf(err)));
if (received.size) leave('its window was closed');

const pane = process.env.TMUX_PANE;
const secret = randomBytes(16).toString('hex');
/** @type {StartedClaim} */
const claim = {
  attempt, kind: 'started', pid: process.pid, boot, mark: markOf(secret),
  treeLock: fileId(fstatSync(tree, { bigint: true })), supervisorLock: fileId(fstatSync(own, { bigint: true })),
  ...(pane && /^%\d+$/.test(pane) ? { pane } : {}), at: now(),
};
const claimed = await claimWork(dir, claim)
  .catch((err) => refuse(`its claim cannot be published: ${messageOf(err)}. Keep the Rails data on a local disk that supports hard links`));
if (!claimed) leave('this attempt was already started or withdrawn');

/** @param {unknown} err @returns {import('../server/workload/attemptProtocol.mjs').NeverRan} */
const neverRan = (err) => ({ attempt, kind: 'never-ran', why: `its command could not be started: ${messageOf(err)}`, at: now() });

/** Runs the command. Resolves with its ending, or with why it never ran. @returns {Promise<import('../server/workload/attemptProtocol.mjs').Completion>} */
async function runCommand() {
  try {
    // Both must outlive a power cut before the work can change anything.
    writeInto(tree, claim);
    writeInto(own, { attempt, at: now() });
    await syncDirectory(dir);
  } catch (err) { return neverRan(err); }
  return new Promise((resolve) => {
    child = spawn('/bin/bash', [at(FILES.script)], { stdio: ['inherit', 'inherit', 'inherit', tree], env: { ...process.env, [MARK]: secret } });
    child.once('error', (err) => { if (!child?.pid) resolve(neverRan(err)); });
    child.once('exit', (code, name) => {
      child = undefined;
      ended = {
        attempt, kind: 'exited', code: code ?? 128 + os.constants.signals[/** @type {NodeJS.Signals} */ (name)], ...(name ? { signal: name } : {}),
        stopped: stopped || (name === 'SIGKILL' && wasForced()), at: now(),
      };
      resolve(ended);
    });
    working = true;
    for (const name of received) child.kill(name);
  });
}
/** Whether Rails said that it kills the work itself. */
function wasForced() {
  try { return JSON.parse(readFileSync(at(FILES.stop), 'utf8')).forced === true; } catch { return false; }
}

/** The command, until it has ended. @type {import('node:child_process').ChildProcess | undefined} */
let child;
/** Whether a signal of a stop reached the work while the command ran. */
let stopped = false;
/** @type {Exited | undefined} */
let ended;
const run = runCommand();

/** What keeps this process from finishing, for Rails and for the window. */
const waiting = { save: '', work: '' };
let noted = '';
function tellWhatIsMissing() {
  const why = [waiting.save, waiting.work].filter(Boolean).join(' ');
  if (why === noted) return;
  noted = why;
  if (why) say(why);
  try { writeInto(own, { attempt, at: now(), ...(why ? { why } : {}), ...(ended ? { ended } : {}) }); } catch { /* The window still says it. */ }
}

/**
 * The tree lock stays held until the result is on disk: giving up here would turn a real result into a loss.
 * @param {import('../server/workload/attemptProtocol.mjs').Completion} completion
 */
async function save(completion) {
  for (; ; await sleep(1000)) {
    try {
      await replaceFile(at(FILES.completion), JSON.stringify(completion));
      break;
    } catch (err) {
      // Deleted, not just moved: nobody can ever read the result.
      if (codeOf(err) === 'ENOENT' && !existsSync(dir) && fstatSync(own).nlink === 0) break;
      waiting.save = `This step ended (${completion.kind === 'exited' ? `exit ${completion.code}` : completion.why}), but its result cannot be saved in ${dir}: ${codeOf(err) ?? messageOf(err)}. Rails tries again every second. Keep this window open.`;
      tellWhatIsMissing();
    }
  }
  waiting.save = '';
  closeSync(tree);
  released = true;
}
let released = false;

/** Whether something still holds the tree lock that this process has let go. */
function isInherited() {
  try { closeSync(openSync(at(FILES.treeLock), PROBE_LOCK)); } catch (err) {
    if (codeOf(err) === 'EAGAIN') return fileId(statSync(at(FILES.treeLock), { bigint: true })) === claim.treeLock;
    if (codeOf(err) !== 'ENOENT') throw err;
  }
  return false;
}

/** What was seen of the work: an orphan no longer shows whose it was. @type {Set<string>} */
const seen = new Set();

/** What the command started that still runs, itself included. Rejects when that cannot be told. @returns {Promise<number[]>} */
async function remaining() {
  const processes = await listProcesses();
  const holders = released && isInherited() ? await lockHoldersOf(at(FILES.treeLock)) : [];
  const { ours } = workOf(processes, { leader: process.pid, claimedAt: Date.parse(claim.at), mark: claim.mark, stepDir: path.dirname(dir) },
    (p) => seen.has(idOf(p)) || holders.includes(p.pid) || p.pid === child?.pid);
  for (const p of ours) seen.add(idOf(p));
  return [...new Set([...ours.map((p) => p.pid), ...holders])];
}

/** Stays until all work has ended, and ends it when Rails asks for that. */
async function attend() {
  let stopping = false, firstAsked = 0, pause = STOP_POLL_MS;
  /** Asked to end. Once each: some programs take a second request as an order to skip their cleanup. @type {Set<number>} */
  const asked = new Set();
  for (; ;) {
    if (!stopping && existsSync(at(FILES.stop))) { say('Stopping this step.'); stopping = true; }
    if (!stopping && !ended) {
      const result = await Promise.race([run, sleep(STOP_POLL_MS)]);
      if (result?.kind === 'never-ran') return;
      continue;
    }
    /** @type {number[]} */
    let left;
    try {
      left = await remaining();
      if (ended && !left.length) {
        waiting.work = '';
        await saved;
        if (!isInherited()) return;
        continue;
      }
      waiting.work = ended
        ? `This step ended (exit ${ended.code}), but it is not over while something it started still runs: ${describe(left)}. Stop the step or end ${left.length > 1 ? 'them' : 'it'}.`
        : firstAsked && Date.now() - firstAsked > 2 * STOP_GRACE_MS ? `Stopping, but ${describe(left)} still runs.` : '';
    } catch (err) {
      waiting.work = `Cannot tell whether something this step started still runs: ${messageOf(err)}. Trying again.`;
      left = child?.pid ? [child.pid] : []; // our own child, whatever the lookup says
    }
    tellWhatIsMissing();
    if (stopping) {
      firstAsked ||= Date.now();
      for (const pid of left) {
        const force = Date.now() - firstAsked >= STOP_GRACE_MS;
        if (!force && asked.has(pid)) continue;
        const reached = force ? signal(pid, 'SIGKILL') : [signal(pid, 'SIGTERM'), signal(pid, 'SIGHUP')].includes(true);
        if (!reached) continue;
        asked.add(pid);
        if (!ended) stopped = true;
        if (!force) signal(pid, 'SIGCONT');
      }
      await sleep(STOP_POLL_MS / 2);
    } else {
      for (let waited = 0; waited < pause && !existsSync(at(FILES.stop)); waited += STOP_POLL_MS) await sleep(STOP_POLL_MS);
      pause = Math.min(pause * 2, MAX_WAIT_MS);
    }
  }
}
/** @param {number[]} pids */
const describe = (pids) => `process ${pids.slice(0, 5).join(', ')}${pids.length > 5 ? ` and ${pids.length - 5} more` : ''}`;

const saved = run.then(save);
const attended = attend();
const result = await run;
await saved;
if (result.kind === 'exited') await attended;
process.exit(result.kind === 'exited' ? result.code : REFUSED);
