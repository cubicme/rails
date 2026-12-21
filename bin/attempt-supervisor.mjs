#!/usr/bin/env node
// Runs one attempt's run.sh in the terminal it is started in, at most once ever, and records how it
// ended: attempt-supervisor.mjs <attempt directory> <attempt id>. See server/workload/attemptProtocol.mjs.
//
// The order is the contract: hold both locks, publish the claim, prepare everything the result needs,
// check the claim once more and that the working directory is there, run the work in it, write the
// result, and stay until what the work left behind has ended too, or until nothing can show that any more. The command inherits the tree lock, so it still
// shows as running if this process is killed.

import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, statSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  anchorTreeLock, claimWork, closeClaim, codeOf, fileId, FILES, hasStarted, messageOf, PROBE_LOCK, replaceFile, syncDirectory, TAKE_LOCK, tick, workdirProblem, writeInto, writeWhole,
} from '../server/workload/attemptProtocol.mjs';
import { bootSession, idOf, isUnchanged, listProcesses, lockHoldersOf, MARK, markOf, signal } from '../server/workload/processes.mjs';
import { lookForWork, signalTarget } from '../server/workload/remaining.mjs';

/** @typedef {import('../server/workload/attemptProtocol.mjs').StartedClaim} StartedClaim */
/** @typedef {import('../server/workload/attemptProtocol.mjs').Exited} Exited */
/** @typedef {import('../server/workload/attemptProtocol.mjs').Completion} Completion */

const NOT_OURS = 75, REFUSED = 78;
const STOP_POLL_MS = 200, STOP_GRACE_MS = 1000, MAX_WAIT_MS = 2000;

const [dir = '', attempt = ''] = process.argv.slice(2);
const at = (/** @type {string} */ name) => path.join(dir, name);
const now = () => new Date().toISOString();

/** process.stdout would put the terminal it shares with the command into non-blocking mode. @param {string} text */
function say(text) {
  try { writeSync(1, `[rails] ${text}\n`); } catch { /* The window was closed. */ }
}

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
// The group is how the work is told apart from what it starts for others, and signals are passed on to all of it.
try { process.kill(-process.pid, 0); } catch { await refuse('its supervisor does not lead a process group. Start it as the command of a terminal window'); }
try { accessSync(at(FILES.script), constants.R_OK); } catch (err) { await refuse(`its script cannot be read: ${messageOf(err)}`); }
/** Where the command runs. Not the window's directory: a window opens in the home directory when its own is gone. */
const workdir = await (async () => {
  try {
    const { attempt: of, cwd } = JSON.parse(readFileSync(at(FILES.workdir), 'utf8'));
    if (of === attempt && typeof cwd === 'string' && path.isAbsolute(cwd)) return /** @type {string} */ (cwd);
    return refuse(`${at(FILES.workdir)} does not name an absolute working directory of this attempt`);
  } catch (err) { return refuse(`its working directory cannot be read: ${messageOf(err)}`); }
})();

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

/**
 * Moves the position of the lock descriptor to a random place beyond the end of the file, where no
 * later opener of the file starts. Node has no seek, so it reads its way there through a hole.
 * @param {number} fd
 */
function park(fd) {
  const position = 2 ** 20 + randomInt(2 ** 20);
  ftruncateSync(fd, position);
  const buffer = Buffer.alloc(2 ** 16);
  for (let left = position; left > 0;) {
    const read = readSync(fd, buffer, 0, Math.min(left, buffer.length), null);
    if (!read) throw new Error('the file ended early');
    left -= read;
  }
  ftruncateSync(fd, 0);
  return position;
}
let treePosition = 0;
try { treePosition = park(tree); } catch (err) { await refuse(`${at(FILES.treeLock)} cannot be prepared: ${messageOf(err)}`); }

const pane = process.env.TMUX_PANE;
const secret = randomBytes(16).toString('hex');
/** @type {StartedClaim} */
const claim = {
  attempt, kind: 'started', pid: process.pid, boot, mark: markOf(secret),
  treeLock: fileId(fstatSync(tree, { bigint: true })), treePosition, supervisorLock: fileId(fstatSync(own, { bigint: true })),
  ...(pane && /^%\d+$/.test(pane) ? { pane } : {}), at: now(),
};
const won = await claimWork(dir, claim)
  .catch((err) => refuse(`its claim cannot be published: ${messageOf(err)}. Keep the Rails data on a local disk that supports hard links`));
if (!won) leave('this attempt was already started or withdrawn');

/** @param {string} why @returns {import('../server/workload/attemptProtocol.mjs').NeverRan} */
const neverRan = (why) => {
  say(`This step was not started: ${why}`);
  return { attempt, kind: 'never-ran', why, at: now() };
};
/** @param {unknown} err */
const cannotStart = (err) => neverRan(`its command could not be started: ${messageOf(err)}`);

/** Where the result goes: made before the work, so that writing it needs no new name in the directory. @type {number | undefined} */
let slot;

/** Runs the command. Resolves with its ending, or with why it never ran. @returns {Promise<Completion>} */
async function runCommand() {
  try {
    // All of it must outlive a power cut before the work can change anything.
    writeInto(tree, claim);
    writeInto(own, { attempt, at: now() });
    await anchorTreeLock(dir, claim.treeLock);
    slot = openSync(at(FILES.completion), 'wx', 0o600);
    fsyncSync(slot);
    await syncDirectory(dir);
  } catch (err) { return cannotStart(err); }
  // claim.json can have been moved away and taken by a withdrawal since this process won it. No reader
  // believes a withdrawal while these locks are held, so this last look decides.
  if (!isStillOurs()) return neverRan('its claim was moved or replaced before its command started');
  // Checked once the claim is ours, so that it holds when the work starts, however late its launch arrived. The command is started
  // in it, so that it cannot run anywhere else even if the directory goes away now.
  const missing = workdirProblem(workdir);
  if (missing) return neverRan(missing);
  return new Promise((resolve) => {
    child = spawn('/bin/bash', [at(FILES.script)], { cwd: workdir, stdio: ['inherit', 'inherit', 'inherit', tree], env: { ...process.env, PWD: workdir, [MARK]: secret, WF_ATTEMPT_DIR: dir } });
    child.once('error', (err) => { if (!child?.pid) resolve(neverRan(workdirProblem(workdir) ?? `its command could not be started: ${messageOf(err)}`)); });
    child.once('exit', (code, name) => {
      child = undefined;
      ended = {
        attempt, kind: 'exited', code: code ?? 128 + os.constants.signals[/** @type {NodeJS.Signals} */ (name)], ...(name ? { signal: name } : {}),
        stopped, at: now(), tick: tick(),
      };
      resolve(ended);
    });
    working = true;
    for (const name of received) signal(-process.pid, name);
  });
}
function isStillOurs() {
  try { return fileId(statSync(at(FILES.claim), { bigint: true })) === won; } catch { return false; }
}

/** The command, until it has ended. @type {import('node:child_process').ChildProcess | undefined} */
let child;
/** Whether a termination that this process sent was accepted before the command ended. */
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
  try { writeInto(own, { attempt, at: now(), ...(why ? { why } : {}) }); } catch { /* The window still says it. */ }
}

/**
 * The tree lock stays held until the result is on disk: giving up here would turn a real result into a loss.
 * @param {Completion} completion
 */
async function save(completion) {
  const content = JSON.stringify(completion);
  for (; ; await sleep(1000)) {
    try {
      if (slot === undefined) await replaceFile(at(FILES.completion), content);
      else {
        // Written once. Only a write that failed or stopped halfway is repeated, with the same bytes.
        writeWhole(slot, content, 0);
      }
      break;
    } catch (err) {
      // Deleted, not just moved: nobody can ever read the result.
      if (slot === undefined && codeOf(err) === 'ENOENT' && !existsSync(dir) && fstatSync(own).nlink === 0) break;
      waiting.save = `This step ended (${completion.kind === 'exited' ? `exit ${completion.code}` : completion.why}), but its result cannot be saved in ${dir}: ${codeOf(err) ?? messageOf(err)}. Rails tries again every second. Keep this window open.`;
      tellWhatIsMissing();
    }
  }
  waiting.save = '';
  closeSync(tree);
  released = true;
}
let released = false;

/** What was seen to come from the work. @type {Set<string>} */
const seen = new Set();

/** Stays until all work has ended, and ends what may be ended when Rails asks for that. */
async function attend() {
  let stopping = 0, firstSent = 0, pause = STOP_POLL_MS;
  /** Asked to end. Once each: some programs take a second request as an order to skip their cleanup. @type {Set<string>} */
  const asked = new Set();
  for (; ;) {
    if (!stopping && existsSync(at(FILES.stop))) { say('Stopping this step.'); stopping = Date.now(); }
    if (!stopping && !ended) {
      const result = await Promise.race([run, sleep(STOP_POLL_MS)]);
      if (result?.kind === 'never-ran') return;
      continue;
    }
    // Usually the result is on disk at once, and this process lets the lock go. Only then can the lock answer.
    if (ended && !released) await Promise.race([saved, sleep(STOP_POLL_MS)]);
    /** @type {import('../server/workload/processes.mjs').Process[]} */
    let targets = [];
    try {
      const found = await lookForWork(dir, { claim, stepDir: path.dirname(dir), holding: !released, seen, isCommand: (p) => p.pid === child?.pid }, { listProcesses, lockHoldersOf });
      targets = found.targets;
      if (ended && found.drain.kind === 'over') return;
      // Rails comes to the same answer, and waiting here would only make the attempt look alive.
      if (ended && found.drain.kind === 'unprovable') return say(`This step ended (exit ${ended.code}), but ${found.drain.why}.`);
      const left = found.drain.kind === 'over' ? '' : found.drain.why;
      waiting.work = !left ? ''
        : ended ? `This step ended (exit ${ended.code}), but it is not over: ${left}.${targets.length ? ` Stop the step or end ${targets.length > 1 ? 'them' : 'it'}.` : ''}`
          : Date.now() - stopping > 2 * STOP_GRACE_MS ? `Stopping, but ${left}.` : '';
    } catch (err) {
      waiting.work = `Cannot tell whether something this step started still runs: ${messageOf(err)}. ${stopping ? 'Nothing is stopped until that is known. ' : ''}Trying again.`;
    }
    for (const target of stopping ? targets : []) {
      const force = firstSent > 0 && Date.now() - firstSent >= STOP_GRACE_MS;
      if (!force && asked.has(idOf(target))) continue;
      const { sent, why } = await signalTarget(target, force ? ['SIGKILL'] : ['SIGTERM', 'SIGHUP'], { isUnchanged, signal });
      if (why) waiting.work = `Stopping, but ${why}. Trying again.`;
      if (sent === undefined) continue;
      // Suspended, it could not answer. Only for a target that was asked to end: waking it is no stop by itself.
      if (!force) signal(target.pid, 'SIGCONT');
      firstSent ||= Date.now();
      asked.add(idOf(target));
      if (!ended) stopped = true;
    }
    tellWhatIsMissing();
    if (stopping) await sleep(STOP_POLL_MS / 2);
    else {
      for (let waited = 0; waited < pause && !existsSync(at(FILES.stop)); waited += STOP_POLL_MS) await sleep(STOP_POLL_MS);
      pause = Math.min(pause * 2, MAX_WAIT_MS);
    }
  }
}

const saved = run.then(save);
const attended = attend();
const result = await run;
await saved;
if (result.kind === 'exited') await attended;
process.exit(result.kind === 'exited' ? result.code : REFUSED);
