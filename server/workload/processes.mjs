// What macOS says about running processes. Shared with bin/attempt-supervisor.mjs, which runs it
// without a compiler. Every lookup is bounded and rejects when its answer is incomplete, so that a
// failed check is never read as "no such process".

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { fileId, namesOf } from './attemptProtocol.mjs';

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
  if (stderr) throw new Error('the process list could not be read completely');
  return parseListing(stdout);
}

/** @param {string} stdout A complete ps response. Never put its contents in errors. */
export function parseListing(stdout) {
  if (!stdout.endsWith('\n')) throw new Error('truncated process list');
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

/**
 * The process that has this PID now, or undefined when none runs. Takes about 3 ms.
 * @param {number} pid
 * @returns {Promise<{ pgid: number, startedAt: number, suspended: boolean } | undefined>}
 */
export async function processWith(pid) {
  const { code, stdout, stderr } = await run('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,pgid=,stat=,lstart=']);
  if (code !== 0 && (stdout || stderr)) throw new Error(`process ${pid} could not be read: ${stderr.trim() || `ps exited ${code}`}`);
  // ps exits 1 and says nothing when there is no such process.
  const row = ROW.exec(stdout.trimEnd());
  if (!row && stdout.trim()) throw new Error(`process ${pid} could not be read: unexpected ps output`);
  if (!row || code !== 0 || Number(row[1]) !== pid || row[4].startsWith('Z')) return undefined;
  return { pgid: Number(row[3]), startedAt: Date.parse(`${row[5]} UTC`), suspended: row[4].startsWith('T') };
}

/**
 * Whether `process` still runs, in the group in which it was listed. Its PID alone would not tell:
 * another process can have it by now.
 * @param {Pick<Process, 'pid' | 'pgid' | 'startedAt'>} process
 */
export async function isUnchanged({ pid, pgid, startedAt }) {
  const now = await processWith(pid);
  return now !== undefined && now.pgid === pgid && now.startedAt === startedAt;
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
 * A descriptor that holds the lock on a file. `position` is the position it shares with every copy of
 * it: a copy made by inheriting has the position of the original, a later opener of the file its own.
 * @typedef {{ pid: number, position?: number }} Holder
 */

/** Whether `file` is the file `id` ("device:inode"). @param {string} file @param {string} id */
function isFile(file, id) {
  try { return fileId(statSync(file, { bigint: true })) === id; } catch { return false; }
}

/** @param {string | undefined} text lsof's offset, as `0t<decimal>` or `0x<hex>` */
function positionOf(text) {
  if (text?.startsWith('0t')) return Number(text.slice(2));
  if (text?.startsWith('0x')) return Number.parseInt(text.slice(2), 16);
  return undefined;
}

/**
 * The descriptors that hold the lock on the file `id` ("device:inode"). Looked up through `file`
 * or another name of it, and else, when the file has no name left, in a listing of every open file.
 * That finds holders, but finding none there proves nothing: the lock can be passed on during the
 * listing. Only a descriptor that took the lock, or a copy of one, has the lock
 * flag: anyone else who opens the file has a descriptor without it.
 * About 300 ms, or about twice that for the full listing. Rejects when the answer may be incomplete.
 * @param {string} file @param {string} id @returns {Promise<Holder[]>}
 */
export async function lockHoldersOf(file, id) {
  const [dev, ino] = id.split(':');
  const named = namesOf(file, id).find((name) => isFile(name, id));
  const { code, stdout, stderr } = await run('/usr/sbin/lsof', ['-nPw', '+fG', '-o', '-F', 'pfGoDi', ...(named ? ['--', named] : [])]);
  // lsof also exits 1 when nobody has a named file open.
  if (code !== 0 && (!named || stdout || stderr)) {
    throw new Error(`the holders of ${file} could not be read: ${stderr.trim().split('\n')[0] || `lsof exited ${code}`}`);
  }
  /** @type {Holder[]} */
  const holders = [];
  let pid = 0;
  /** @type {Record<string, string> | undefined} */
  let open;
  const done = () => {
    if (!open || !(Number.parseInt(open.G ?? '', 16) & FHASLOCK)) return;
    // A named lookup lists this file alone, but its fields are checked all the same.
    if (open.D === undefined || open.i !== ino || BigInt(open.D) !== BigInt(dev)) return;
    const position = positionOf(open.o);
    if (!holders.some((h) => h.pid === pid && h.position === position)) holders.push({ pid, position });
  };
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) { done(); open = undefined; pid = Number(line.slice(1)); } else if (line.startsWith('f')) { done(); open = {}; } else if (open && line) open[line[0]] = line.slice(1);
  }
  done();
  return holders;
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
 * Sorts out what runs of an attempt. Only `targets` may be signalled.
 *
 * - `supervisor`: the process that made the claim.
 * - Proven to come from the attempt: in the group of the living supervisor, carrying the mark and no
 *   other, or `known` by other proof; or descending from such a process.
 * - `targets`: proven, and still in the attempt's own process group, the job of its terminal. What
 *   left that group may be a service that other work uses as well, such as a tmux server.
 * - `detached`: proven, but outside that group. It keeps the attempt from ending, and is never signalled.
 * - `unproven`: `suspect`, or descending from such a process, without proof. The same holds.
 * - `orphans`: in a group with the supervisor's number, with the supervisor gone. The number could have
 *   been given out again since.
 * - `mentions`: shows the step or the mark in a way that proves nothing.
 *
 * @param {Process[]} processes
 * @param {{ leader?: number, claimedAt: number, mark: string, stepDir: string }} attempt `leader`: the supervisor's PID, if it is of this boot
 * @param {(p: Process) => boolean} known
 * @param {(p: Process) => boolean} suspect
 */
export function workOf(processes, { leader, claimedAt, mark, stepDir }, known = () => false, suspect = () => false) {
  const led = leader === undefined ? undefined : processes.find((p) => p.pid === leader);
  const supervisor = led && led.startedAt <= claimedAt ? led : undefined;
  const rest = processes.filter((p) => p !== supervisor);
  const proven = treeOf(rest, rest.filter((p) => {
    const marks = marksIn(p.environment ?? '');
    return (supervisor && p.pgid === leader) || known(p) || (marks.length > 0 && marks.every((m) => m === mark));
  }).map((p) => p.pid));
  const targets = leader === undefined ? [] : proven.filter((p) => p.pgid === leader);
  const detached = proven.filter((p) => !targets.includes(p));
  const unproven = treeOf(rest, rest.filter(suspect).map((p) => p.pid)).filter((p) => !proven.includes(p));
  const others = rest.filter((p) => !proven.includes(p) && !unproven.includes(p));
  // The system gives out a number again only after its group has ended, so a later process with the
  // supervisor's PID means that this group is gone.
  const orphans = led ? [] : others.filter((p) => p.pgid === leader);
  const mentions = others.filter((p) => {
    const marks = marksIn(p.environment ?? p.args);
    return !orphans.includes(p) && (marks.length ? marks.includes(mark) : mentionsStep(p, stepDir));
  });
  return { supervisor, targets, detached, unproven, orphans, mentions };
}

/** @param {Process[]} processes */
export const describe = (processes) => `process ${processes.slice(0, 5).map((p) => p.pid).join(', ')}${processes.length > 5 ? ` and ${processes.length - 5} more` : ''}`;
/** Only the processes not started by another of them: what to look for. @param {Process[]} processes */
const tops = (processes) => processes.filter((p) => !processes.some((q) => q.pid === p.ppid));

/**
 * The tests of lock holders for workOf: `inherited` shares the position of the supervisor's own
 * descriptor, so got it from the supervisor. `suspect` holds the lock some other way.
 * @param {Holder[]} holders @param {number} position
 */
export function byLock(holders, position) {
  return {
    inherited: (/** @type {Process} */ p) => holders.some((h) => h.pid === p.pid && h.position === position),
    suspect: (/** @type {Process} */ p) => holders.some((h) => h.pid === p.pid && h.position !== position),
  };
}

/**
 * What keeps an attempt from being over, for the owner, one sentence each. Never advises to end a
 * process that Rails spares: it may serve other work. `unseen`: holders of the lock that the listing
 * missed. They are named only when nothing else is left, since one that started after the listing is
 * usually a child of what it shows.
 * @param {Pick<ReturnType<typeof workOf>, 'targets' | 'detached' | 'unproven'>} work @param {Holder[]} unseen
 */
export function leftOver({ targets, detached, unproven }, unseen = []) {
  const why = [
    ...(targets.length ? [`${describe(tops(targets))} that this step started still runs`] : []),
    ...(detached.length ? [`${describe(tops(detached))} came from this step but runs apart from it, maybe as a service that other work uses, so Rails does not stop it. The step is not over until it has ended`] : []),
    ...(unproven.length ? [`${describe(tops(unproven))} holds the lock file of this step, but nothing shows that this step started it, so Rails does not stop it. The step is not over until it lets go`] : []),
  ];
  return why.length || !unseen.length ? why : [`process ${unseen.map((h) => h.pid).join(', ')} holds the lock file of this step, but cannot be seen`];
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

/**
 * Signals a process that may have ended. Whether the system accepted the signal, which proves neither
 * that it arrived nor what ended the process: a process that has died but was not collected accepts it too.
 * @param {number} pid @param {NodeJS.Signals} signal
 */
export function signal(pid, signal) {
  try { return process.kill(pid, signal); } catch { return false; /* It ended, or it is not ours to signal. The next look tells. */ }
}
