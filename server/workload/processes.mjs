// What macOS says about running processes. Shared with bin/attempt-supervisor.mjs, which runs it
// without a compiler. Every lookup is bounded and rejects when its answer is incomplete, so that a
// failed check is never read as "no such process".

import { execFile } from 'node:child_process';

/**
 * A running process. Zombies are left out: they run nothing.
 * Both texts are as ps lists them (see asListed). `environment` is undefined when it could not be told apart from the arguments, which are then both
 * in `args`. It is empty when macOS hides it, as for Apple's own binaries.
 * @typedef {{ pid: number, ppid: number, pgid: number, startedAt: number, args: string, environment?: string }} Process
 */

const TIMEOUT_MS = 5000;

/**
 * @param {string} file @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} Rejects unless it ran to its own exit.
 */
function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 28, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' },
    }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') reject(new Error(`${file} ${err.killed ? 'did not answer' : `failed: ${err.message}`}`));
      else resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
    });
  });
}

/** Names the current boot. Processes of another boot are gone. @returns {Promise<string>} */
export async function bootSession() {
  const { code, stdout, stderr } = await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  const id = stdout.trim();
  if (code !== 0 || !id) throw new Error(`the boot session could not be read: ${stderr.trim() || `sysctl exited ${code}`}`);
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

/**
 * The processes that can write to `file`, so that a backup or a search reading it is not one of them.
 * Takes about 300 ms.
 * @param {string} file @returns {Promise<number[]>}
 */
export async function writersOf(file) {
  const { code, stdout, stderr } = await run('/usr/sbin/lsof', ['-nPw', '-F', 'pa', '--', file]);
  // lsof also exits 1 when nobody has the file open.
  if (code !== 0 && (stdout || stderr)) throw new Error(`the holders of ${file} could not be read: ${stderr.trim().split('\n')[0]}`);
  /** @type {Set<number>} */
  const pids = new Set();
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line === 'au' || line === 'aw') pids.add(pid);
  }
  return [...pids];
}

/**
 * The processes of the group a supervisor led. Its number can be given out again, but only after the
 * group has ended, so a process with the supervisor's PID that started after the claim means the old
 * group is gone.
 * @param {Process[]} processes @param {number} leader @param {number} claimedAt
 */
export function groupOf(processes, leader, claimedAt) {
  const reused = processes.some((p) => p.pid === leader && p.startedAt > claimedAt);
  return reused ? [] : processes.filter((p) => p.pgid === leader);
}

/**
 * Whether each WF_STEP_DIR in `text` is `stepDir`. A request text can quote the directory of another
 * step, so one process can show several.
 * @param {string} text @param {string} stepDir
 */
function stepDirs(text, stepDir) {
  const wanted = asListed(stepDir);
  return [...text.matchAll(/(?<=^| )WF_STEP_DIR=/g)].map(({ index, 0: name }) => {
    const value = text.slice(index + name.length);
    return value === wanted || value.startsWith(`${wanted} `);
  });
}

/** Whether the process may work for the step in `stepDir`. @param {Process} process @param {string} stepDir */
export const mayBelongToStep = (process, stepDir) => stepDirs(process.environment ?? process.args, stepDir).includes(true);

/** Whether it certainly does, so that it may be signalled. @param {Process} process @param {string} stepDir */
export function belongsToStep(process, stepDir) {
  const found = stepDirs(process.environment ?? '', stepDir);
  return found.length > 0 && !found.includes(false);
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

/** Signals a process that may have ended. @param {number} pid @param {NodeJS.Signals} signal */
export function signal(pid, signal) {
  try { process.kill(pid, signal); } catch { /* It ended, or it is not ours to signal. The next look tells. */ }
}
