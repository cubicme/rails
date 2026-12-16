// Attempts that run under bin/attempt-supervisor.mjs in a window of a terminal host. The terminal only gets them
// started and shows them. Whether one runs, and how it ended, is in the attempt's own files.

import { fileURLToPath } from 'node:url';
import type { Observation } from '../../shared/attempt';
import type { AttemptRef, TerminalHost, WorkloadPort } from '../interfaces';
import { attemptDir, createAttemptFiles, type AttemptFiles } from './attemptFiles';
import { commandScript } from './script';

const SUPERVISOR = fileURLToPath(new URL('../../bin/attempt-supervisor.mjs', import.meta.url));

export function createSupervisedWorkload({ host, files = createAttemptFiles() }: { host: Pick<TerminalHost, 'open'>; files?: AttemptFiles }): WorkloadPort {
  async function stop(ref: AttemptRef): Promise<Observation> {
    let problem: string | undefined;
    try { await files.requestStop(ref); } catch (err) { problem = `Rails could not ask this step to stop: ${err instanceof Error ? err.message : String(err)}`; }
    const found = await files.observe(ref);
    if (problem === undefined || (found.kind !== 'alive' && found.kind !== 'unknown')) return found;
    return { ...found, reason: found.reason === undefined ? problem : `${problem}. ${found.reason}` };
  }

  return {
    async prepare(ref, spec) {
      await files.prepare(ref, commandScript(spec));
    },

    async launch(ref, plan) {
      const found = await files.observe(ref);
      if (found.kind === 'unknown') return { kind: 'unknown', why: found.reason };
      // Another window would only show that it has nothing to do.
      if (found.kind !== 'unclaimed') return { kind: 'sent' };
      const opened = await host.open({ ...plan, argv: [process.execPath, SUPERVISOR, attemptDir(ref), ref.attemptId] });
      if (opened.kind !== 'opened') return opened;
      const { server, session } = opened.window;
      return { kind: 'sent', terminal: { server, session } };
    },

    observe: (ref) => files.observe(ref),
    revoke: (ref, why) => files.revoke(ref, why),
    stop,
    forceStop: (ref) => files.forceStop(ref),
  };
}
