#!/usr/bin/env node
// Runs one attempt's run.sh in the terminal it is started in, at most once ever, and records how it
// ended: attempt-supervisor.mjs <attempt directory> <attempt id>. See server/workload/attemptProtocol.mjs.
//
// The order is the contract: hold both locks, publish the claim, run the work, publish the completion.
// The command inherits the tree lock, so it still shows as running if this process is killed.

import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claimWork, closeClaim, codeOf, fileId, FILES, PROBE_LOCK, replaceFile, TAKE_LOCK } from '../server/workload/attemptProtocol.mjs';
import { belongsToStep, bootSession, groupOf, listProcesses, signal, treeOf } from '../server/workload/processes.mjs';

/** @typedef {import('../server/workload/processes.mjs').Process} Process */

const NOT_OURS = 75, REFUSED = 78;
const STOP_POLL_MS = 200, STOP_GRACE_MS = 1000;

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
if (existsSync(at(FILES.claim))) leave('this attempt was already started or withdrawn');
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
const boot = await bootSession().catch((err) => refuse(messageOf(err)));
if (received.size) leave('its window was closed');

const pane = process.env.TMUX_PANE;
const claimed = await claimWork(dir, {
  attempt, kind: 'started', pid: process.pid, boot, treeLock: fileId(fstatSync(tree, { bigint: true })), supervisorLock: fileId(fstatSync(own, { bigint: true })),
  ...(pane && /^%\d+$/.test(pane) ? { pane } : {}), at: now(),
}).catch((err) => refuse(`its claim cannot be published: ${messageOf(err)}. Keep the Rails data on a local disk that supports hard links`));
if (!claimed) leave('this attempt was already started or withdrawn');

const child = spawn('/bin/bash', [at(FILES.script)], { stdio: ['inherit', 'inherit', 'inherit', tree] });
/** @type {{ code: number, signal?: string, at: string } | undefined} */
let end;
/** @type {Promise<{ failed?: string }>} */
const over = new Promise((resolve) => {
  child.once('error', (err) => resolve({ failed: messageOf(err) }));
  child.once('exit', (code, name) => {
    end = { code: code ?? 128 + os.constants.signals[/** @type {NodeJS.Signals} */ (name)], ...(name ? { signal: name } : {}), at: now() };
    resolve({});
  });
});
working = true;
for (const name of received) child.kill(name);

let stopped = false;
/** What was seen of the command's tree, by PID and start time: an orphan no longer shows whose it was. @type {Set<string>} */
const seen = new Set();
const key = (/** @type {Process} */ p) => `${p.pid}@${p.startedAt}`;

/** Everything the command started that still runs. @param {Process[]} processes */
function survivors(processes) {
  const startedAt = processes.find((p) => p.pid === process.pid)?.startedAt ?? 0;
  const ours = new Set([
    ...groupOf(processes, process.pid, startedAt),
    ...processes.filter((p) => seen.has(key(p)) || p.pid === child.pid || belongsToStep(p, path.dirname(dir))),
  ].filter((p) => p.pid !== process.pid && (p.ppid !== process.pid || p.pid === child.pid)).map((p) => p.pid)); // not the ps we just ran
  const found = treeOf(processes, ours);
  for (const p of found) seen.add(key(p));
  return found;
}

/** Ends the command and everything it started. Returns without a signal if the command ended by itself. */
async function stopTree() {
  let signalledAt = 0;
  /** Asked to end. Once each: some programs take a second request as an order to skip their cleanup. @type {Set<number>} */
  const asked = new Set();
  for (let told = false; ; await sleep(100)) {
    /** @type {number[] | undefined} */
    let left;
    try {
      left = survivors(await listProcesses()).map((p) => p.pid);
    } catch (err) {
      if (!told) say(`Stopping, but what this step started cannot be listed: ${messageOf(err)}. Trying again.`);
      told = true;
    }
    if (end && (!stopped || left?.length === 0)) return;
    stopped = true;
    signalledAt ||= Date.now();
    for (const pid of left ?? (end || !child.pid ? [] : [child.pid])) {
      if (Date.now() - signalledAt >= STOP_GRACE_MS) signal(pid, 'SIGKILL');
      else if (!asked.has(pid)) for (const name of /** @type {const} */ (['SIGTERM', 'SIGHUP', 'SIGCONT'])) signal(pid, name);
      asked.add(pid);
    }
  }
}
/** @type {Promise<void> | undefined} */
let stopping;
const poll = setInterval(() => {
  if (!stopping && existsSync(at(FILES.stop))) { say('Stopping this step.'); stopping = stopTree(); }
}, STOP_POLL_MS);

const { failed } = await over;
clearInterval(poll);
if (!failed) await stopping;

/** @type {import('../server/workload/attemptProtocol.mjs').Completion} */
const completion = end
  ? { attempt, kind: 'exited', ...end, stopped }
  : { attempt, kind: 'never-ran', why: `its command could not be started: ${failed}`, at: now() };
// The locks stay held until the result is on disk: giving up here would turn a real result into a loss.
for (let told = false; ; await sleep(1000)) {
  try {
    await replaceFile(at(FILES.completion), JSON.stringify(completion));
    break;
  } catch (err) {
    if (!told) say(`This step ended (${end ? `exit ${end.code}` : failed}), but its result cannot be saved: ${messageOf(err)}. Keep this window open. Trying again.`);
    told = true;
  }
}
process.exit(end ? end.code : REFUSED);
