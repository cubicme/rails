// What macOS says about running processes. Shared with bin/attempt-supervisor.mjs, which runs it
// without a compiler. Every lookup is bounded and rejects when its answer is incomplete, so that a
// failed check is never read as "no such process".

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

/**
 * A running process. Zombies are left out: they run nothing.
 * Both texts are as ps lists them (see asListed). `environment` is undefined when it could not be told apart from the arguments, which are then both
 * in `args`. It is empty when macOS hides it, as for Apple's own binaries.
 * @typedef {{ pid: number, ppid: number, pgid: number, startedAt: number, args: string, environment?: string }} Process
 */

const TIMEOUT_MS = 5000;

/**
 * Runs outside the caller's process group, so that a lookup is never taken for work of the step.
 * @param {string} file @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} Rejects unless it ran to its own exit.
 */
function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' },
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', (err) => reject(new Error(`${file} failed: ${err.message}`)));
    child.once('close', (code) => (code === null ? reject(new Error(`${file} did not answer`)) : resolve({ code, stdout, stderr })));
  });
}

/** Two boots can be told apart only by two such names. @param {unknown} id */
export const isBootSession = (id) => typeof id === 'string' && /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(id);

/** Names the current boot. Processes of another boot are gone. @returns {Promise<string>} */
export async function bootSession() {
  const { code, stdout, stderr } = await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  const id = stdout.trim();
  if (code !== 0 || !isBootSession(id)) throw new Error(`the boot session could not be read: ${stderr.trim() || `sysctl exited ${code}`}`);
  return id;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d+ [\d:]{8} \d{4}) *(.*)$/;

/**
 * `text` the way ps lists it in the C locale. Searching for a path as it is would miss every process
 * of a step below a directory like `é`, and read that as "none left".
 * @param {string} text
 */
export function asListed(text) {
  let listed = '';
  for (const byte of Buffer.from(text)) {
    const low = byte & 0x7f;
    const char = String.fromCharCode(low < 0x20 || low === 0x7f ? low ^ 0x40 : low);
    if (byte === 0x09 || byte === 0x0a || byte === 0xa0) listed += `\\${byte.toString(8).padStart(3, '0')}`;
    else listed += `${byte & 0x80 ? 'M' : ''}${low < 0x20 || low === 0x7f ? '^' : byte & 0x80 ? '-' : ''}${char}`;
  }
  return listed;
}

/** @param {string} flags @returns {Promise<Map<string, Process>>} by PID and start time */
async function listing(flags) {
  // ps escapes a newline in an argument or variable, so one line is one process.
  const { code, stdout, stderr } = await run('/bin/ps', [flags, '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command=']);
  if (code !== 0) throw new Error(`the process list could not be read: ${stderr.trim() || `ps exited ${code}`}`);
  /** @type {Map<string, Process>} */
  const found = new Map();
  let self = false;
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const row = ROW.exec(line);
    const startedAt = row ? Date.parse(`${row[5]} UTC`) : NaN;
    if (!row || Number.isNaN(startedAt)) throw new Error('the process list could not be read: unexpected ps output');
    const pid = Number(row[1]);
    self ||= pid === process.pid;
    if (!row[4].startsWith('Z')) found.set(`${pid}@${startedAt}`, { pid, ppid: Number(row[2]), pgid: Number(row[3]), startedAt, args: row[6] });
  }
  if (!self) throw new Error('the process list could not be read: it is incomplete');
  return found;
}

/** Every process on this machine. Takes about 100 ms. @returns {Promise<Process[]>} */
export async function listProcesses() {
  const [plain, full] = await Promise.all([listing('-axww'), listing('-axEww')]);
  for (const [key, process] of full) {
    const args = plain.get(key)?.args;
    // A process that replaced its program between the two listings keeps both parts in `args`.
    plain.set(key, args === undefined || !process.args.startsWith(args)
      ? process
      : { ...process, args, environment: process.args.slice(args.length).trimStart() });
  }
  return [...plain.values()];
}

/** <sys/fcntl.h>: this descriptor is the one that took a lock on the file, or a copy of it. */
const FHASLOCK = 0x4000;

/**
 * The processes with the descriptor that holds the lock on `file`. Only inheriting it gives a process
 * that: anyone else who opens the file, for reading or writing, has a descriptor without the lock.
 * Takes about 300 ms.
 * @param {string} file @returns {Promise<number[]>}
 */
export async function lockHoldersOf(file) {
  const { code, stdout, stderr } = await run('/usr/sbin/lsof', ['-nPw', '+fG', '-F', 'pG', '--', file]);
  // lsof also exits 1 when nobody has the file open.
  if (code !== 0 && (stdout || stderr)) throw new Error(`the holders of ${file} could not be read: ${stderr.trim().split('\n')[0]}`);
  /** @type {Set<number>} */
  const pids = new Set();
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('G') && parseInt(line.slice(1), 16) & FHASLOCK) pids.add(pid);
  }
  return [...pids];
}

/**
 * The variable that marks everything an attempt starts. Its value is a secret of the attempt's own
 * environment. The claim names only its hash, so a text that quotes our files cannot carry the mark.
 */
export const MARK = 'WF_ATTEMPT';
/** @param {string} secret */
export const markOf = (secret) => createHash('sha256').update(secret).digest('hex');
const MARKS = new RegExp(`(?<=^| )${MARK}=([0-9a-f]{32})(?= |$)`, 'g');
/** @param {string} text */
const marksIn = (text) => [...text.matchAll(MARKS)].map((m) => markOf(m[1]));

/** Whether the process shows this WF_STEP_DIR. It may only quote it, as in a request text. @param {Process} process @param {string} stepDir */
export function mentionsStep({ environment, args }, stepDir) {
  return ` ${environment ?? args} `.includes(` WF_STEP_DIR=${asListed(stepDir)} `);
}

/** Names one process even when its PID is given out again. @param {Process} p */
export const idOf = (p) => `${p.pid}@${p.startedAt}`;

/**
 * Sorts out what runs of an attempt. Only `ours` may be signalled.
 *
 * - `supervisor`: the process that made the claim.
 * - `ours`: proven. It is in the group of the living supervisor, carries the mark and no other, or is
 *   `known` by other proof; or it descends from such a process.
 * - `orphans`: in a group with the supervisor's number, with the supervisor gone. The number could have
 *   been given out again since.
 * - `mentions`: shows the step or the mark in a way that proves nothing.
 *
 * @param {Process[]} processes
 * @param {{ leader?: number, claimedAt: number, mark: string, stepDir: string }} attempt `leader`: the supervisor's PID, if it is of this boot
 * @param {(p: Process) => boolean} known
 */
export function workOf(processes, { leader, claimedAt, mark, stepDir }, known = () => false) {
  const led = leader === undefined ? undefined : processes.find((p) => p.pid === leader);
  const supervisor = led && led.startedAt <= claimedAt ? led : undefined;
  const rest = processes.filter((p) => p !== supervisor);
  const ours = treeOf(rest, rest.filter((p) => {
    const marks = marksIn(p.environment ?? '');
    return (supervisor && p.pgid === leader) || known(p) || (marks.length > 0 && marks.every((m) => m === mark));
  }).map((p) => p.pid));
  const others = rest.filter((p) => !ours.includes(p));
  // The system gives out a number again only after its group has ended, so a later process with the
  // supervisor's PID means that this group is gone.
  const orphans = led ? [] : others.filter((p) => p.pgid === leader);
  const mentions = others.filter((p) => {
    const marks = marksIn(p.environment ?? p.args);
    return !orphans.includes(p) && (marks.length ? marks.includes(mark) : mentionsStep(p, stepDir));
  });
  return { supervisor, ours, orphans, mentions };
}

/** The processes with a PID in `roots`, and everything below them. @param {Process[]} processes @param {Iterable<number>} roots */
export function treeOf(processes, roots) {
  const tree = new Set(roots);
  for (let size = -1; size !== tree.size;) {
    size = tree.size;
    for (const p of processes) if (tree.has(p.ppid)) tree.add(p.pid);
  }
  return processes.filter((p) => tree.has(p.pid));
}

/** Signals a process that may have ended. Whether the signal was delivered. @param {number} pid @param {NodeJS.Signals} signal */
export function signal(pid, signal) {
  try { return process.kill(pid, signal); } catch { return false; /* It ended, or it is not ours to signal. The next look tells. */ }
}
