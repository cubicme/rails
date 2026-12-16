// Whether the work of an attempt has ended. This is the one rule for it: the supervisor asks it before it
// leaves, and Rails before it reports an ending. Both also stop work only through signalTarget.
//
// The lock is the proof. All work inherits the descriptor that holds tree.lock, and the kernel lets the
// lock go when the last copy is closed, however the work passes it on. A look at the processes is no
// such proof: it is a series of looks, and a worker can hand its job on between two of them. So it can
// show that something remains, and what, but finding nothing proves nothing while the lock does not answer.

import path from 'node:path';
import { FILES, lockState, messageOf, tick } from './attemptProtocol.mjs';
import { byLock, describe, idOf, leftOver, workOf } from './processes.mjs';

/** @typedef {import('./attemptProtocol.mjs').StartedClaim} StartedClaim */
/** @typedef {import('./processes.mjs').Process} Process */
/** @typedef {import('./processes.mjs').Holder} Holder */

/**
 * - `over`: the lock is free, and no process shows that it belongs to the attempt.
 * - `remains`: something of the attempt runs. `why` is empty when only the asker's own hold on the lock is in the way.
 * - `suspected`: a process may belong to the attempt.
 * - `unprovable`: the lock file has no name left to ask it by, so nothing can show that its lock is free.
 *   Waiting does not change that.
 * @typedef {{ kind: 'over' } | { kind: 'remains' | 'suspected' | 'unprovable', why: string }} Drain
 */

/**
 * @param {{ work: ReturnType<typeof workOf>, unseen?: Holder[], lock: 'held' | 'free' | 'missing' | 'own', blind?: string }} found
 *   `unseen`: holders of the lock that are not among the processes. `lock`: `own` while the asker holds it.
 *   `blind`: why the holders of a held lock are not known.
 * @returns {Drain}
 */
export function judge({ work, unseen = [], lock, blind }) {
  const why = leftOver(work, unseen);
  if (why.length) return { kind: 'remains', why: why.join('. ') };
  if (lock === 'own') return { kind: 'remains', why: '' };
  if (lock === 'held') return { kind: 'remains', why: `something holds the lock file of this step${blind ? `, but not what: ${blind}` : ''}` };
  if (work.orphans.length) {
    return { kind: 'remains', why: `${describe(work.orphans)} seems to be left over from this step, but that cannot be proven, so Rails does not stop it. If it is, end it yourself` };
  }
  if (work.mentions.length) {
    return { kind: 'suspected', why: `${describe(work.mentions)} names this step, but may have nothing to do with it, so Rails does not stop it. Check it, and end it if it works for this step` };
  }
  if (lock === 'missing') {
    return {
      kind: 'unprovable',
      why: `${FILES.treeLock} and its second link are gone, so nothing can show whether something that this step started still runs. If they were moved, put one back. If not, check for leftover processes yourself. A restart of this Mac ends them all`,
    };
  }
  return { kind: 'over' };
}

/**
 * Looks at what runs of an attempt. `seen` keeps the proof of origin between looks, since an orphan no
 * longer shows whose it was. Rejects when a lookup fails, unless the held lock alone already answers.
 * @param {string} dir
 * @param {{ claim: StartedClaim, stepDir: string, holding?: boolean, seen?: Set<string>, isCommand?: (p: Process) => boolean }} attempt
 *   `holding`: the asker itself still holds the lock.
 * @param {{ listProcesses: () => Promise<Process[]>, lockHoldersOf: (file: string, id: string) => Promise<Holder[]> }} lookups
 * @returns {Promise<{ supervisor?: Process, targets: Process[], drain: Drain, listed: boolean }>} Only `targets` may be signalled, through signalTarget.
 */
export async function lookForWork(dir, { claim, stepDir, holding = false, seen = new Set(), isCommand = () => false }, { listProcesses, lockHoldersOf }) {
  const file = path.join(dir, FILES.treeLock);
  const lock = holding ? 'own' : lockState(file, claim.treeLock);
  /** @type {Process[]} */
  let processes;
  try { processes = await listProcesses(); } catch (err) {
    if (lock !== 'held') throw err;
    return { targets: [], listed: false, drain: { kind: 'remains', why: `something holds the lock file of this step, but the processes cannot be listed: ${messageOf(err)}` } };
  }
  // After the listing, so that a PID given out again in between is that of a holder.
  /** @type {Holder[]} */
  let holders = [], blind = '';
  if (lock === 'held' || lock === 'missing') {
    try { holders = await lockHoldersOf(file, claim.treeLock); } catch (err) {
      if (lock === 'missing') throw err;
      blind = messageOf(err);
    }
  }
  const { inherited, suspect } = byLock(holders, claim.treePosition);
  const work = workOf(processes, { leader: claim.pid, claimedAt: Date.parse(claim.at), mark: claim.mark, stepDir },
    (p) => seen.has(idOf(p)) || inherited(p) || isCommand(p), suspect);
  for (const p of [...work.targets, ...work.detached]) seen.add(idOf(p));
  const unseen = holders.filter((h) => !processes.some((p) => p.pid === h.pid));
  return { supervisor: work.supervisor, targets: work.targets, listed: true, drain: judge({ work, unseen, lock, blind }) };
}

/**
 * Signals a target of lookForWork if it still is one. The lookups and the records since it was chosen take
 * long enough for a process to end or to leave the group, so this asks again right before the signal. Its
 * origin does not change. It can still leave in the few milliseconds after the answer: macOS has no signal
 * that depends on the group.
 * @param {Process} target @param {import('./attemptProtocol.mjs').Termination[]} names sent together
 * @param {{ isUnchanged: (p: Process) => Promise<boolean>, signal: (pid: number, name: NodeJS.Signals) => boolean | Promise<boolean> }} lookups
 * @returns {Promise<{ sent?: number, why?: string }>} `sent`: the tick at which the first one that the system accepted was sent,
 *   undefined when it accepted none. `why`: what kept this from sending.
 */
export async function signalTarget(target, names, { isUnchanged, signal }) {
  try {
    if (!(await isUnchanged(target))) return {};
  } catch (err) {
    return { why: `process ${target.pid} is not stopped, because Rails cannot check that it still belongs to this step: ${messageOf(err)}` };
  }
  /** @type {number | undefined} */
  let sent;
  for (const name of names) {
    const now = tick(); // before the call: what the signal causes comes after it, the answer may come after that
    if (await signal(target.pid, name)) sent ??= now;
  }
  return sent === undefined ? {} : { sent };
}
