// Steps that were started before attempts had a supervisor: their records have no `attempt`. The old executor started them, and only it
// can say something about them: their exit file, and the tmux session that all steps of their run share. Nothing is started here.
// The engine asks this without holding the run, and decides on the answers.

import type { Run, StepRecord } from '../shared/types';
import { running } from './domain/ending';
import { exitTime } from './executor';
import type { Executor, Store } from './interfaces';

/** Exit code recorded when such a step's session is gone and left no exit file. */
export const LOST_SESSION_EXIT_CODE = 137;

/** An agent step that the broker had no runner for has no attempt either, but nothing of it was ever started. */
export const isLegacy = (rec: StepRecord): boolean => rec.attempt === undefined && (rec.kind === 'script' || (rec.kind === 'agent' && rec.runner !== undefined));

/**
 * Whether this run's end must wait until the session that its legacy steps share is gone: what they left behind can still run there,
 * and Resume goes by that session. Not once only supervised attempts are left: those have their windows in it too.
 */
export const leavesSession = ({ history }: Pick<Run, 'history'>): boolean =>
  history.some(isLegacy) && (history.some((rec) => rec.status === 'running' && isLegacy(rec)) || !history.some((rec) => rec.attempt));

export interface LegacyLook {
  /** The server that the run's session was found on, when the run does not name one. To be saved with the run. */
  socket?: string;
  /** The steps that are over. Without `exit`, the session is gone and there is no result. */
  over: { index: number; exit?: { code: number; at?: string } }[];
}

export interface LegacySteps {
  /** The server that this instance starts its steps on. */
  socket?: string;
  /** Looks at the running ones. `stop`: ends the run's session first. Rejects when the session's state cannot be told. */
  look(run: Run, stop: boolean): Promise<LegacyLook>;
  /** For a run that has ended. Rejects unless none of its steps can still run. */
  confirmEnded(run: Run): Promise<{ socket?: string }>;
}

export function createLegacySteps(executor: Executor, store: Pick<Store, 'stepDir'>, nowIso: () => string): LegacySteps {
  function executorFor({ sessionNamespace }: Pick<Run, 'sessionNamespace'>): Executor {
    const { namespace } = executor;
    if (sessionNamespace === undefined || sessionNamespace === namespace?.name) return executor;
    if (!namespace) throw new Error('cannot reach the original execution server');
    return namespace.bind(sessionNamespace);
  }

  /**
   * Without a saved server, an empty session list on this instance proves nothing about earlier work. The current server is
   * the run's only if it has the session, or if the steps can no longer be running.
   */
  async function socketOf(run: Run): Promise<{ socket?: string }> {
    const { namespace } = executor;
    if (!namespace || run.sessionNamespace !== undefined) return {};
    for (const rec of run.history.filter(isLegacy)) {
      if (rec.status !== 'running' && rec.exitCode !== undefined && rec.exitCode !== LOST_SESSION_EXIT_CODE) continue;
      if (await executor.stepExit(store.stepDir(run.id, rec.index)) !== undefined) continue;
      if (!(await executor.isSessionAlive(run.id))) throw new Error(`step ${rec.index} has no exit file and its original execution server is unknown`);
      break;
    }
    return { socket: namespace.name };
  }

  async function exitOf(run: Run, rec: StepRecord): Promise<{ code: number; at?: string } | undefined> {
    const dir = store.stepDir(run.id, rec.index);
    const code = await executor.stepExit(dir);
    if (code === undefined) return undefined;
    return { code, ...(rec.kind === 'agent' ? { at: await exitTime(dir, rec.startedAt, nowIso()) } : {}) };
  }

  return {
    socket: executor.namespace?.name,

    async look(run, stop) {
      const found = await socketOf(run);
      const own = executorFor({ ...run, ...(found.socket === undefined ? {} : { sessionNamespace: found.socket }) });
      if (stop) await own.killSession(run.id);
      let alive: boolean | undefined;
      const over: LegacyLook['over'] = [];
      for (const rec of running(run).filter(isLegacy)) {
        let exit = await exitOf(run, rec);
        if (!exit) {
          alive ??= await own.isSessionAlive(run.id);
          if (alive) continue;
          exit = await exitOf(run, rec); // it may have finished between the two checks
        }
        over.push({ index: rec.index, ...(exit ? { exit } : {}) });
      }
      return { ...found, over };
    },

    async confirmEnded(run) {
      const found = await socketOf(run);
      // Its attempts are another matter. Their windows stay in the session after they ended, and none of them was allowed beside these.
      if (run.history.some((rec) => rec.attempt) || !run.history.some(isLegacy)) return found;
      if (await executorFor({ ...run, ...(found.socket === undefined ? {} : { sessionNamespace: found.socket }) }).isSessionAlive(run.id)) {
        throw new Error('its session is still alive, so a step may still run');
      }
      return found;
    },
  };
}

