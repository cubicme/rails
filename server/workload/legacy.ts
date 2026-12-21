// A pre-supervisor wrapper wrote its status into stepDir/exit. There is no trusted terminal
// identity. The only other evidence is the work itself, including tasks left behind by run.sh.
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { Ending, Observation } from '../../shared/attempt';
import type { LegacyStep, LegacyWorkload } from '../interfaces';
import { asListed, describe, isUnchanged, listProcesses, signal, treeOf, type Process } from './processes.mjs';
import { signalTarget } from './remaining.mjs';

async function readExit(stepDir: string): Promise<Ending | undefined> {
  const file = await open(path.join(stepDir, 'exit'), 'r').catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  if (!file) return;
  try {
    const text = await file.readFile('utf8');
    const code = Number(text);
    if (!/^\s*\d+\s*$/.test(text) || code > 255) throw new Error('invalid exit file');
    return { code, at: (await file.stat()).mtime.toISOString(), stopped: false };
  } finally { await file.close(); }
}

/** A path can have a different root after the data was moved. ps cannot always separate
 * arguments and environment, so also check the marker in an undivided row. */
function matches({ runId, index }: LegacyStep, all: Process[]): Process[] {
  const suffix = asListed(`/${runId}/steps/${index}`);
  return all.filter(({ args, environment }) => {
    if (args.includes(suffix + '/')) return true;
    const row = ' ' + (environment ?? args) + ' ';
    const marker = row.indexOf(' WF_STEP_DIR=');
    return marker >= 0 && row.includes(suffix + ' ', marker);
  });
}

async function stopTree(step: LegacyStep, all: Process[], force: boolean) {
  const script = asListed(path.join(step.stepDir, 'run.sh'));
  const wrapper = all.find((p) => p.pid === p.pgid && p.pid > 1 &&
    (p.args === 'bash ' + script || p.args === '/bin/bash ' + script));
  if (!wrapper) return;
  // The wrapper was the pane's group leader. Never signal the group itself, a detached
  // descendant or a process merely mentioning this step (e.g. tail on the log).
  const targets = treeOf(all, [wrapper.pid]).filter((p) => p.pgid === wrapper.pid);
  for (const target of targets) await signalTarget(target, [force ? 'SIGKILL' : 'SIGTERM'], { isUnchanged, signal });
}

export function createLegacyWorkload(list = listProcesses): LegacyWorkload {
  // Parallel steps share only a listing in progress. A stop is checked with a new listing.
  let pending: Promise<Process[]> | undefined;
  async function look(step: LegacyStep, force?: boolean): Promise<Observation> {
    const claimedAt = step.startedAt;
    const first = await readExit(step.stepDir).catch(() => undefined);
    let all: Process[] | undefined;
    try {
      pending ??= list().finally(() => { pending = undefined; });
      all = await pending;
      if (!first && force !== undefined) {
        await stopTree(step, all, force);
        all = await list();
      }
    } catch {
      // An unsuccessful recheck after a stop invalidates the first listing too.
      all = undefined;
    }
    let ended = first;
    let unreadable = false;
    try { ended ??= await readExit(step.stepDir); } catch { unreadable = true; }
    if (!all) return {
      kind: 'unknown', claimedAt, ...(ended ? { ended } : {}),
      reason: 'Cannot check legacy processes. Restore access to both ps listings and check for detached work before resuming.',
    };
    const found = matches(step, all);
    if (found.length) return {
      kind: 'alive', claimedAt, orphaned: false, ...(ended ? { ended } : {}),
      reason: `${describe(found)} refers to this legacy step. Check it and wait for it to finish or end it yourself.`,
    };
    if (ended) return { kind: 'completed', claimedAt, ...ended };
    if (unreadable) return { kind: 'unknown', claimedAt, noSurvivorsSeen: true, reason: 'Cannot read the legacy exit file. Check for detached work before confirming the end.' };
    return { kind: 'dead', claimedAt, evidence: 'no-process' };
  }
  return { observe: (step) => look(step), stop: (step, force) => look(step, force) };
}
