// Attempts that run under bin/attempt-supervisor.mjs in a window of a terminal host. The terminal only gets them
// started and shows them. Whether one runs, and how it ended, is in the attempt's own files.

import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { LaunchAnswer, Observation } from '../../shared/attempt';
import type { AttemptRef, TerminalHost, TerminalReplacements, WorkloadPort } from '../interfaces';
import { attemptDir, createAttemptFiles, type AttemptFiles } from './attemptFiles';
import { messageOf } from './attemptProtocol.mjs';
import { createTurnCloser } from './close';
import { commandScript } from './script';

const SUPERVISOR = fileURLToPath(new URL('../../bin/attempt-supervisor.mjs', import.meta.url));

/** `replacements`: the runs' terminal records (terminal/records.ts), the same instance as the owner's view of the terminals uses. */
export function createSupervisedWorkload({ host, replacements, files = createAttemptFiles(), now }: {
  host: Pick<TerminalHost, 'ensureSession' | 'open' | 'probe' | 'locate' | 'sendExit'>; replacements: TerminalReplacements; files?: AttemptFiles; now?: () => number;
}): WorkloadPort {
  async function stop(ref: AttemptRef): Promise<Observation> {
    let problem: string | undefined;
    try { await files.requestStop(ref); } catch (err) { problem = `Rails could not ask this step to stop: ${messageOf(err)}`; }
    const found = await files.observe(ref);
    if (problem === undefined || (found.kind !== 'alive' && found.kind !== 'unknown')) return found;
    return { ...found, reason: found.reason === undefined ? problem : `${problem}. ${found.reason}` };
  }

  const observe: WorkloadPort['observe'] = (ref) => files.observe(ref);
  const terminalOf: WorkloadPort['terminalOf'] = async (ref) => {
    try {
      const terminal = await files.terminalOf(ref);
      return terminal ? { kind: 'known', terminal } : { kind: 'none' };
    } catch (err) { return { kind: 'unknown', why: messageOf(err) }; }
  };

  return {
    async prepare(ref, spec) {
      await files.prepare(ref, { script: commandScript(spec), cwd: spec.cwd });
    },

    async launch(ref, { label, ...run }) {
      const found = await files.observe(ref);
      if (found.kind === 'unknown') return { kind: 'unknown', why: found.reason };
      // Another window would only show that it has nothing to do.
      if (found.kind !== 'unclaimed') return { kind: 'sent' };
      try {
        const before = await files.terminalOf(ref);
        const place = await replacements.launchPlace(run.runId, before);
        const { binding, repairRefusal } = place;
        const session = await host.ensureSession({ ...run, bound: binding?.server, repairRefusal });
        if (session.kind === 'replaced') {
          if (binding) await replacements.recordReplacement(run.runId, binding, session.why);
          return { kind: 'unknown', why: session.why };
        }
        if (session.kind !== 'ready') return session;
        const { terminal } = session;
        // Both before anything is opened there, so that neither a lost answer nor a restart loses where the launch went. The run first:
        // a launch that another one has overtaken changes nothing, and is tried again from where the run is now.
        if (!(await replacements.bindLaunch(run.runId, terminal, place))) {
          return { kind: 'unknown', why: 'another step of this run was started in a newer terminal meanwhile' };
        }
        if (!isDeepStrictEqual(before, terminal)) await files.bindTerminal(ref, terminal);
        const opened = await host.open({ terminal, label, cwd: run.cwd, argv: [process.execPath, SUPERVISOR, attemptDir(ref), ref.attemptId] });
        if (opened.kind === 'replaced') {
          await replacements.recordReplacement(run.runId, terminal, opened.why);
          return { kind: 'unknown', why: opened.why };
        }
        return opened.kind === 'opened' ? { kind: 'sent' } : opened;
      } catch (err) { return { kind: 'unknown', why: messageOf(err) } satisfies LaunchAnswer; }
    },

    terminalOf,
    observe,
    revoke: (ref, why) => files.revoke(ref, why),
    stop,
    forceStop: (ref) => files.forceStop(ref),
    ...createTurnCloser({ host, observe, terminalOf, replacements, now }),
  };
}
