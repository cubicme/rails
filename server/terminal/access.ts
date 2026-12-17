// The run's terminal as the owner sees it: whether it can be reached, how to attach, its name, and why an interactive agent still
// waits to be closed. An application service with a record and a lock of its own (`<runDir>/terminal.json`). It reads runs and
// attempts and never writes them: nothing that happens to a terminal changes a step, a run or its updatedAt.
//
// Per run: lock, read the record, decide (domain/terminal.ts), save, unlock. Then ask the terminal, outside the lock, and take the answer
// in the same way. The checks of one run follow each other; one that is asked for while another is under way joins the next one. So a
// frozen terminal server holds up only the checks of its own runs, and never the engine, which does not wait for any of them.

import path from 'node:path';
import type { TerminalView, WaitingClose } from '../../shared/api';
import type { Run, StepRecord } from '../../shared/types';
import { isClosable } from '../domain/close';
import { running, TERMINAL } from '../domain/ending';
import {
  accessSeen, accessView, bindingFound, checkDue, checkSoon, emptyRecord, isFinal, nameAnswered, nameDue, nameRequested, reconnected, sameBinding, searched,
  validName, waitingClose, type TerminalRecord,
} from '../domain/terminal';
import { EngineError } from '../errors';
import type { AttemptRef, Store, TerminalHost, TerminalSession, WorkloadPort } from '../interfaces';
import { createLocks } from '../locks';
import { readJson, writeJsonAtomic } from '../store';

const FILE = 'terminal.json';
/** How long reconnect waits for its check before it answers with what is known. The check goes on. */
const RECONNECT_WAIT_MS = 5_000;

export interface TerminalAccessService {
  /**
   * What was seen last. 404 for an unknown run. Waits for no terminal: views of finished runs schedule due checks in the background.
   * The next poll sees the result. The timer handles active runs.
   */
  view(runId: string): Promise<TerminalView>;
  /** Saves the name at once, then shows it in the terminal when it can. 400 on a bad name. */
  rename(runId: string, name: unknown): Promise<TerminalView>;
  /** Looks now, and makes the original server listen again if only its socket is gone. 409 when replaced or ended. */
  reconnect(runId: string): Promise<TerminalView>;
  /**
   * A launch of the run was answered. Where it went is read from the attempt itself, which the launch saved first, so that no caller
   * can name another place.
   */
  opened(runId: string): void;
  /** Looks at the runs whose check is due. For a timer of its own. */
  sync(): Promise<void>;
  /** The name asked for last, without any check. */
  nameOf(runId: string): Promise<string | undefined>;
}

export interface TerminalAccessDeps {
  store: Pick<Store, 'runs' | 'runDir' | 'stepDir'>;
  host: Pick<TerminalHost, 'probe' | 'repair' | 'rename' | 'find' | 'attachCommand'>;
  workload: Pick<WorkloadPort, 'terminalOf' | 'closeOf' | 'wakeClose'>;
  /** The socket of runs that do not name their own (Run.sessionNamespace). */
  terminalSocket: string;
  now?: () => number;
}

type Check = { probe: boolean; repair: boolean };
type Queued = { wanted: Check; done: Promise<void>; resolve: () => void };

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createTerminalAccess({ store, host, workload, terminalSocket, now = Date.now }: TerminalAccessDeps): TerminalAccessService {
  const withLock = createLocks();
  const fileOf = (runId: string) => path.join(store.runDir(runId), FILE);
  const supervised = (run: Run) => run.history.filter((r) => r.attempt?.host === 'supervised');
  const refOf = (run: Run, rec: StepRecord): AttemptRef => ({ stepDir: store.stepDir(run.id, rec.index), attemptId: rec.attempt!.id });

  async function load(runId: string): Promise<TerminalRecord> {
    return (await readJson<TerminalRecord>(fileOf(runId))) ?? emptyRecord();
  }
  /** Decides on the saved record under the lock, and saves what changed. */
  function decide(runId: string, change: (record: TerminalRecord) => TerminalRecord): Promise<TerminalRecord> {
    return withLock(runId, async () => {
      const before = await load(runId);
      const after = change(before);
      if (after !== before) await writeJsonAtomic(fileOf(runId), after);
      return after;
    });
  }

  async function runOf(runId: string): Promise<Run> {
    const run = await store.runs.get(runId);
    if (!run) throw new EngineError(404, `Run ${runId} not found`);
    return run;
  }

  // ---- checks ------------------------------------------------------------------------

  /** One check under way per run, and at most one waiting behind it with everything that was asked for in the meantime. */
  const checks = new Map<string, { queued?: Queued }>();
  function check(runId: string, wanted: Check): Promise<void> {
    const at = checks.get(runId);
    if (at?.queued) {
      at.queued.wanted = { probe: at.queued.wanted.probe || wanted.probe, repair: at.queued.wanted.repair || wanted.repair };
      return at.queued.done;
    }
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    if (at) {
      at.queued = { wanted, done, resolve };
      return done;
    }
    const entry: { queued?: Queued } = {};
    checks.set(runId, entry);
    void (async () => {
      for (let next: Queued | undefined = { wanted, done, resolve }; next; next = entry.queued) {
        entry.queued = undefined;
        await perform(runId, next.wanted).catch((err: unknown) => console.warn(`[terminal] run ${runId}: ${why(err)}`));
        next.resolve();
      }
      checks.delete(runId);
    })();
    return done;
  }

  /** The session that the run's latest launch was bound to. For a run from before that, its session found by name, once. */
  async function bindingOf(run: Run, record: TerminalRecord): Promise<TerminalRecord> {
    for (const rec of supervised(run).reverse()) {
      const found = await workload.terminalOf(refOf(run, rec));
      if (found.kind === 'known') return record.binding && sameBinding(record.binding, found.terminal) ? record : decide(run.id, (r) => bindingFound(r, found.terminal));
      if (found.kind === 'unknown') return record.binding ? record : decide(run.id, (r) => searched(r, `Rails cannot read where step ${rec.index} was started: ${found.why}`, now()));
    }
    // The first launch has not been answered yet: there is nothing to look for.
    if (record.binding || run.history.length === 0 || supervised(run).length > 0) return record;
    // Steps that were started before launches were bound: the session that has the run's name on its socket, as Rails named it then.
    const found = await host.find({ socket: run.sessionNamespace ?? terminalSocket, runId: run.id });
    if (found.kind === 'found') return decide(run.id, (r) => bindingFound(r, found.terminal));
    const reason = found.kind === 'missing' ? `The terminal server has no session of this run` : `Rails cannot look for the session of this run: ${found.why}`;
    return decide(run.id, (r) => searched(r, reason, now()));
  }

  async function perform(runId: string, wanted: Check): Promise<void> {
    const run = await store.runs.get(runId);
    if (!run) return;
    const before = await bindingOf(run, await load(runId));
    let record = before;
    const { binding } = record;
    if (!binding) return;
    // A rename alone goes to a server that answered last time: it checks itself that it is that one.
    if (wanted.probe || record.access?.state !== 'connected') {
      if (isFinal(record)) return;
      const seen = wanted.repair ? await host.repair(binding.server) : await host.probe(binding.server);
      record = await decide(runId, (r) => (sameAs(r, binding) ? accessSeen(r, seen, now()) : r));
    }
    if (record.access?.state !== 'connected' || !sameAs(record, binding)) return;
    if (reconnected(before, record) || wanted.repair) for (const rec of running(run).filter(isClosable)) workload.wakeClose(refOf(run, rec));
    await showName(runId, binding);
  }
  const sameAs = (record: TerminalRecord, binding: TerminalSession) => record.binding !== undefined && sameBinding(record.binding, binding);

  /** The latest name, until the terminal took it. A name that comes meanwhile is the next one sent. */
  async function showName(runId: string, binding: TerminalSession): Promise<void> {
    for (let sent = 0; sent < 3; sent++) {
      const record = await load(runId);
      const due = nameDue(record);
      if (!due || !sameAs(record, binding)) return;
      const answer = await host.rename(binding, due);
      const after = await decide(runId, (r) => (sameAs(r, binding) ? nameAnswered(r, due.revision, answer) : r));
      if (answer.kind !== 'applied') {
        if (answer.kind === 'failed') await decide(runId, (r) => (sameAs(r, binding) ? checkSoon(r, now()) : r));
        return;
      }
      if (!nameDue(after)) return;
    }
  }

  // ---- what the owner sees -------------------------------------------------------------

  async function closesOf(run: Run, record: TerminalRecord): Promise<WaitingClose[]> {
    const closes = await Promise.all(running(run).filter(isClosable).map(async (rec) => {
      const shown = waitingClose(await workload.closeOf(refOf(run, rec)).catch(() => undefined), record);
      return shown ? [{ index: rec.index, stepName: rec.stepName, attemptId: rec.attempt!.id, ...shown }] : [];
    }));
    return closes.flat();
  }

  async function viewOf(run: Run, record: TerminalRecord): Promise<TerminalView> {
    const { name, binding } = record;
    const shown = name && { text: name.text, revision: name.revision, applied: record.applied >= name.revision, ...(record.nameProblem ? { problem: record.nameProblem } : {}) };
    const seen = accessView(record);
    return {
      runId: run.id, ...(shown ? { name: shown } : {}), ...seen, closes: await closesOf(run, record),
      // Only for the server that was just proven: the command itself checks again when it is run.
      ...(binding && seen.state === 'connected' ? { attachCommand: host.attachCommand(binding) } : {}),
    };
  }

  async function syncAll(): Promise<void> {
    const runs = await store.runs.list();
    const at = now();
    await Promise.all(runs.map(async (run) => {
      // A check that waits for a slow terminal is left to the pass that started it.
      if (checks.has(run.id)) return;
      const record = await load(run.id).catch(() => undefined);
      if (!record) return;
      // A run that is over keeps what was seen last, unless it still has a name to show.
      if (TERMINAL.has(run.status) && !nameDue(record)) return;
      // Without a binding only the attempts' own files are read, which asks no terminal.
      if (checkDue(record, at)) await check(run.id, { probe: true, repair: false });
      else if (nameDue(record) && record.access?.state === 'connected') await check(run.id, { probe: false, repair: false });
    }));
  }

  return {
    async view(runId) {
      const run = await runOf(runId);
      const record = await load(runId);
      // Refresh only the part of the archive being viewed. Polls during a slow check need no follow-up.
      if (TERMINAL.has(run.status) && !checks.has(runId) && checkDue(record, now())) {
        void check(runId, { probe: true, repair: false });
      }
      return viewOf(run, record);
    },

    async rename(runId, input) {
      const run = await runOf(runId);
      const name = validName(input);
      if (!name.ok) throw new EngineError(400, name.why);
      const record = await decide(runId, (r) => nameRequested(r, name.text, now()));
      void check(runId, { probe: false, repair: false });
      return viewOf(run, record);
    },

    async reconnect(runId) {
      const run = await runOf(runId);
      const record = await load(runId);
      if (isFinal(record)) throw new EngineError(409, `${record.access!.reason ?? 'This terminal cannot come back'}. There is nothing to reconnect to`);
      const done = check(runId, { probe: true, repair: true });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([done, new Promise<void>((resolve) => { timer = setTimeout(resolve, RECONNECT_WAIT_MS); })]);
      clearTimeout(timer);
      return viewOf(run, await load(runId));
    },

    opened(runId) {
      void check(runId, { probe: true, repair: false });
    },

    sync: syncAll,

    nameOf: async (runId) => (await load(runId).catch(() => undefined))?.name?.text,
  };
}
