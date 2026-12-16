// Terminals on real tmux servers. See TerminalHost in ../interfaces.ts for what it promises.
//
// A tmux server is identified by its PID and start time within one boot. Each command for a known server is
// wrapped so that the server compares them itself right before it acts (onServer). So a server that has
// come to listen at the same path does nothing, even if its ids look the same.
//
// The servers seen last are kept in a file, by socket path. It is what allows a repair after a restart of
// Rails, and what keeps Rails from starting a second server over one that only cannot be reached.

import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TerminalAccess, TerminalHost, TerminalServer, TerminalSession, TerminalWindow } from '../interfaces';
import { createLocks } from '../locks';
import { readJson, writeJsonAtomic } from '../store';
import { bootSession, processWith, signal } from '../workload/processes.mjs';
import { argv as asArgv, createTmux, literal, queue, type Address, type Answer, type Tmux, type TmuxOptions } from './tmux';

/** What the host asks the system, so that tests can see and change the answers. */
export interface TerminalSystem {
  bootSession(): Promise<string>;
  /** Undefined when there is no such process. Rejects when that cannot be told. */
  processWith(pid: number): Promise<{ startedAt: number; suspended: boolean } | undefined>;
  signal(pid: number, name: NodeJS.Signals): boolean;
}

export interface TerminalHostOptions {
  /** Where the servers are kept, e.g. `<data dir>/terminal-servers.json`. */
  file: string;
  tmux?: TmuxOptions;
  /** For each method as a whole. */
  timeoutMs?: number;
  system?: TerminalSystem;
}

const RUN_ID = /^[A-Za-z0-9_-]+$/;
const IDENTITY = '#{pid} #{start_time} #{socket_path}';
const WINDOW = '#{session_id} #{window_id} #{pane_id} #{pane_pid}';
const MISMATCH = 'rails: not this one';

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
const same = (a: TerminalServer, b: TerminalServer) => a.boot === b.boot && a.pid === b.pid && a.startedAt === b.startedAt;

/** Session names that old runs have, and that a session gets until its run is named. */
export function sessionName(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error(`invalid run id for a terminal session: ${JSON.stringify(runId)}`);
  return `wf-${runId}`;
}

export function createTerminalHost({ file, tmux: options, timeoutMs = 15_000, system = { bootSession, processWith, signal } }: TerminalHostOptions): TerminalHost {
  const tmux: Tmux = createTmux(options);
  const withLock = createLocks();
  let boot: Promise<string> | undefined;
  const currentBoot = () => (boot ??= system.bootSession().catch((err) => { boot = undefined; throw err; }));

  // ---- one operation -----------------------------------------------------------

  /** The time one method has for all its calls together. */
  class Budget {
    private readonly end = Date.now() + timeoutMs;
    get left() { return this.end - Date.now(); }
    get spent() { return this.left <= 0; }
  }

  const LATE = { kind: 'silent', why: 'the terminal server does not answer' } as const;
  const ask = async (budget: Budget, to: Address, ...args: string[]): Promise<Answer> => (budget.spent ? LATE : tmux.ask(to, args, budget.left));

  /**
   * Carries out `commands` on this server and no other. `on`: the target whose formats `and` checks as well.
   * `mismatch` means that nothing was carried out.
   */
  async function onServer(budget: Budget, server: TerminalServer, commands: string[][], { on, and }: { on?: string; and?: string } = {}): Promise<Answer | { kind: 'mismatch' }> {
    // A PID and start time of another boot can come again.
    if (server.boot !== (await currentBoot())) return { kind: 'mismatch' };
    const it = `#{==:#{pid}/#{start_time},${server.pid}/${server.startedAt}}`;
    const answer = await ask(budget, { path: server.path }, 'if-shell', '-F', ...(on === undefined ? [] : ['-t', on]), and === undefined ? it : `#{&&:${it},${and}}`,
      queue(...commands), queue(['display-message', '-p', MISMATCH]));
    return answer.kind === 'ok' && answer.out === MISMATCH ? { kind: 'mismatch' } : answer;
  }

  /** The server that answers at this address. */
  async function identify(budget: Budget, to: Address): Promise<Answer | { kind: 'server'; server: TerminalServer }> {
    const answer = await ask(budget, to, 'display-message', '-p', IDENTITY);
    if (answer.kind !== 'ok') return answer;
    return { kind: 'server', server: await serverOf(answer.out) };
  }
  async function serverOf(line: string): Promise<TerminalServer> {
    const [, pid, startedAt, path] = /^(\d+) (\d+) (\/.*)$/.exec(line) ?? [];
    if (path === undefined) throw new Error(`unexpected answer of the terminal server: ${JSON.stringify(line)}`);
    return { path, boot: await currentBoot(), pid: Number(pid), startedAt: Number(startedAt) };
  }

  // ---- the servers seen last ------------------------------------------------------

  type Servers = Record<string, TerminalServer>;
  async function savedServers(): Promise<Servers> {
    try { return (await readJson<Servers>(file)) ?? {}; } catch (err) {
      throw new Error(`${file} cannot be read, so Rails cannot tell whether an earlier terminal server still runs: ${why(err)}`);
    }
  }
  const remembered = new Map<string, TerminalServer>();
  /** Kept before anything is opened on it. */
  async function remember(server: TerminalServer): Promise<void> {
    const last = remembered.get(server.path);
    if (last && same(last, server)) return;
    await withLock('file', async () => {
      // It answers, so whatever the damaged file said about this path is out of date.
      const servers = await savedServers().catch((): Servers => ({}));
      if (!servers[server.path] || !same(servers[server.path], server)) await writeJsonAtomic(file, { ...servers, [server.path]: server });
    });
    remembered.set(server.path, server);
  }

  // ---- access --------------------------------------------------------------------

  type Life = 'gone' | 'running' | 'suspended';
  async function lifeOf(server: TerminalServer): Promise<Life> {
    if (server.boot !== (await currentBoot())) return 'gone';
    const process = await system.processWith(server.pid);
    // The server takes its time just after it was started, so it can be in the next second.
    const lead = process ? server.startedAt - process.startedAt / 1000 : NaN;
    if (!process || !(lead >= 0 && lead <= 2)) return 'gone';
    return process.suspended ? 'suspended' : 'running';
  }

  async function access(budget: Budget, server: TerminalServer): Promise<TerminalAccess> {
    const found = await identify(budget, { path: server.path });
    if (found.kind === 'server') return same(found.server, server) ? { kind: 'connected' } : { kind: 'replaced', why: 'another terminal server listens at the path of the original one' };
    let life: Life;
    try { life = await lifeOf(server); } catch (err) { return { kind: 'disconnected', why: `${said(found)}. Rails cannot check the server itself: ${why(err)}`, repairable: false }; }
    if (life === 'gone') return { kind: 'ended', why: 'the terminal server has ended' };
    if (life === 'suspended') return { kind: 'disconnected', why: `the terminal server is suspended. To let it go on: kill -CONT ${server.pid}`, repairable: false };
    return { kind: 'disconnected', why: `the terminal server (process ${server.pid}) runs, but ${said(found)}${found.kind === 'refusing' ? `. If nothing listens at ${server.path}, delete that file` : ''}`, repairable: found.kind === 'absent' };
  }
  const said = (answer: Answer | { kind: 'mismatch' }) => ('why' in answer ? answer.why : 'it answers unexpectedly');

  /** Starts and repairs at one path wait for each other. Who waits longer than its budget gets no turn. */
  function atPath<T>(budget: Budget, path: string, work: () => Promise<T>): Promise<T | typeof LATE> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(LATE), Math.max(0, budget.left));
      void withLock(path, async () => {
        clearTimeout(timer);
        // From here on the work keeps to the budget itself.
        await (budget.spent ? Promise.resolve(LATE) : work()).then(resolve, reject);
      });
    });
  }

  /** Only atPath. */
  async function bringBack(budget: Budget, server: TerminalServer): Promise<TerminalAccess> {
    const before = await access(budget, server);
    if (before.kind !== 'disconnected' || !before.repairable) return before;
    // A server makes its socket on SIGUSR1, and takes the path from whoever listens there. So only while the path
    // is free, and only a server that acts on it now: a suspended one would do so whenever it goes on.
    const free = await lstat(server.path).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
    if (!free || !system.signal(server.pid, 'SIGUSR1')) return access(budget, server);
    for (let found: TerminalAccess = before; ; await sleep(50)) {
      if (budget.spent) return found;
      const next = await access(budget, server);
      if (next.kind !== 'disconnected') return next;
      if (!budget.spent) found = next;
    }
  }

  type Failure = { kind: 'refused' | 'unknown'; why: string };
  const isFailure = (v: TerminalServer | TerminalSession | Failure): v is Failure => 'kind' in v;

  /** The server for new windows. One that has to be started for this comes with the run's session. */
  async function connect(budget: Budget, { socket, runId, cwd }: { socket: string; runId: string; cwd: string }): Promise<TerminalServer | TerminalSession | Failure> {
    const first = await identify(budget, { name: socket });
    if (first.kind !== 'absent' && first.kind !== 'refusing') return answering(first);
    const { path } = first;
    const made = await atPath(budget, path, async () => {
      // Someone may have been faster.
      const found = await identify(budget, { name: socket });
      if (found.kind !== 'absent' && found.kind !== 'refusing') return answering(found);
      const last = (await savedServers())[path];
      if (last && (await lifeOf(last)) !== 'gone') {
        const now = await bringBack(budget, last);
        if (now.kind === 'connected') return last;
        // Starting a server now would take the path from it for good.
        if (now.kind !== 'ended') return { kind: 'unknown' as const, why: now.why };
      }
      if (budget.spent) return { kind: 'unknown' as const, why: LATE.why };
      const answer = await tmux.start({ name: socket }, asArgv(...newSession(runId, cwd, `${IDENTITY}\n${NEW_SESSION}`)), budget.left);
      if (answer.kind !== 'ok') return answering(answer);
      const [line, session] = answer.out.split('\n');
      const server = await serverOf(line);
      await remember(server);
      return { server, session };
    });
    return 'kind' in made && made.kind === 'silent' ? { kind: 'unknown', why: made.why } : made;
  }
  /** The server that listens on this socket now. Kept, so that it can be repaired later. */
  const listening = async (budget: Budget, socket: string) => answering(await identify(budget, { name: socket }));
  async function answering(found: Answer | { kind: 'server'; server: TerminalServer }): Promise<TerminalServer | Failure> {
    if (found.kind !== 'server') return { kind: found.kind === 'unavailable' ? 'refused' : 'unknown', why: said(found) };
    await remember(found.server);
    return found.server;
  }

  // ---- sessions -------------------------------------------------------------------

  const NEW_SESSION = '#{session_id}';
  const newSession = (runId: string, cwd: string, format: string): string[][] => [
    ['new-session', '-d', '-P', '-F', format, '-s', sessionName(runId), '-c', literal(cwd)],
    ['set-option', '-t', `=${sessionName(runId)}:`, '@rails_run', runId],
  ];

  async function sessionOf(budget: Budget, server: TerminalServer, runId: string): Promise<{ kind: 'found'; terminal: TerminalSession } | { kind: 'missing' } | { kind: 'unknown'; why: string }> {
    const list = await onServer(budget, server, [['list-sessions', '-F', '#{session_id} #{@rails_run} #{session_name}']]);
    if (list.kind !== 'ok') return { kind: 'unknown', why: said(list) };
    const sessions = list.out.split('\n').flatMap((line) => { const [, id, tag, name] = /^(\$\d+) (\S*) (.*)$/.exec(line) ?? []; return id === undefined ? [] : [{ id, tag, name }]; });
    // Sessions from before the tag have the name, and nobody renamed them.
    const session = sessions.find((s) => s.tag === runId) ?? sessions.find((s) => s.tag === '' && s.name === sessionName(runId));
    if (!session) return { kind: 'missing' };
    if (session.tag === '') {
      const tagged = await onServer(budget, server, [['set-option', '-t', `${session.id}:`, '@rails_run', runId]]);
      if (tagged.kind !== 'ok') return { kind: 'unknown', why: said(tagged) };
    }
    return { kind: 'found', terminal: { server, session: session.id } };
  }

  async function ensureSession(budget: Budget, run: { socket: string; runId: string; cwd: string }): Promise<TerminalSession | Failure> {
    const connection = await connect(budget, run);
    if (isFailure(connection) || 'session' in connection) return connection;
    const server = connection;
    const found = await sessionOf(budget, server, run.runId);
    if (found.kind === 'found') return found.terminal;
    if (found.kind === 'unknown') return found;
    const made = await onServer(budget, server, newSession(run.runId, run.cwd, NEW_SESSION));
    if (made.kind === 'ok') return { server, session: made.out };
    // Another window of the same run, or a call that timed out before, made it in the meantime.
    const meanwhile = made.kind === 'failed' ? await sessionOf(budget, server, run.runId) : undefined;
    return meanwhile?.kind === 'found' ? meanwhile.terminal : { kind: 'unknown', why: said(made) };
  }

  function windowOf(server: TerminalServer, line: string): TerminalWindow | undefined {
    const [, session, window, pane, pid] = /^(\$\d+) (@\d+) (%\d+) (\d+)$/.exec(line) ?? [];
    return session === undefined ? undefined : { server, session, window, pane, panePid: Number(pid) };
  }

  async function repaired(budget: Budget, server: TerminalServer): Promise<TerminalAccess> {
    const now = await atPath(budget, server.path, () => bringBack(budget, server));
    return now.kind === 'silent' ? { kind: 'disconnected', why: now.why, repairable: false } : now;
  }

  /** Nothing that fails on the way says that something was done, or that another try would fail too. */
  const orUnknown = <T>(result: Promise<T>) => result.catch((err: unknown) => ({ kind: 'unknown' as const, why: why(err) }));

  return {
    open: ({ argv, label, cwd, ...run }) => orUnknown((async () => {
      const budget = new Budget();
      const terminal = await ensureSession(budget, { ...run, cwd });
      if (isFailure(terminal)) return terminal;
      const { server, session } = terminal;
      // The option must be set before tmux can drop a window whose command ends at once, so in the same queue. Until then
      // the window has a name that no other has: windows of repeated launches have the same label.
      const temporary = `rails-${randomUUID()}`;
      const opened = await onServer(budget, server, [
        ['new-window', '-d', '-P', '-F', WINDOW, '-t', `${session}:`, '-n', temporary, '-c', literal(cwd), ...argv],
        ['set-option', '-w', '-t', `${session}:=${temporary}`, 'remain-on-exit', 'on'],
        ['rename-window', '-t', `${session}:=${temporary}`, literal(label)],
      ]);
      if (opened.kind !== 'ok') return { kind: 'unknown' as const, why: said(opened) };
      const window = windowOf(server, opened.out);
      return window ? { kind: 'opened' as const, window } : { kind: 'unknown' as const, why: 'the terminal server gave an unexpected answer' };
    })()),

    find: (socket, runId) => orUnknown((async () => {
      sessionName(runId);
      const budget = new Budget();
      const server = await listening(budget, socket);
      return isFailure(server) ? { kind: 'unknown' as const, why: server.why } : sessionOf(budget, server, runId);
    })()),

    locate: (socket, pane) => orUnknown((async () => {
      const budget = new Budget();
      const server = await listening(budget, socket);
      if (isFailure(server)) return { kind: 'unknown' as const, why: server.why };
      const list = await onServer(budget, server, [['list-panes', '-a', '-F', WINDOW]]);
      if (list.kind !== 'ok') return { kind: 'unknown' as const, why: said(list) };
      const window = list.out.split('\n').map((line) => windowOf(server, line)).find((w) => w?.pane === pane.id && w.panePid === pane.pid);
      return window ? { kind: 'found' as const, window } : { kind: 'missing' as const };
    })()),

    probe: (server) => access(new Budget(), server).catch((err: unknown) => ({ kind: 'disconnected' as const, why: why(err), repairable: false })),

    repair: (server) => repaired(new Budget(), server).catch((err: unknown) => ({ kind: 'disconnected' as const, why: why(err), repairable: false })),

    async rename({ server, session }, { text, revision }) {
      const budget = new Budget();
      try {
        const apply = (name: string) => onServer(budget, server, [
          ['rename-session', '-t', session, '--', literal(name)],
          ['set-option', '-t', `${session}:`, '@rails_name_revision', String(revision)],
        ], { on: `${session}:`, and: `#{&&:#{==:#{session_id},${session}},#{e|>=:${revision},#{?@rails_name_revision,#{@rails_name_revision},0}}}` });
        let answer = await apply(text);
        // tmux refuses a name that another session has. Two runs may well have the same.
        if (answer.kind === 'failed' && /^duplicate session/.test(answer.why)) answer = await apply(`${text} ${session}`);
        if (answer.kind === 'ok') return { kind: 'applied' };
        if (answer.kind !== 'mismatch') return { kind: 'failed', why: said(answer) };
        const list = await onServer(budget, server, [['list-sessions', '-F', '#{session_id}']]);
        if (list.kind === 'ok') return { kind: list.out.split('\n').includes(session) ? 'superseded' : 'gone' };
        return { kind: 'failed', why: list.kind === 'mismatch' ? 'another terminal server listens at the path of the original one' : said(list) };
      } catch (err) { return { kind: 'failed', why: why(err) }; }
    },

    attachCommand: ({ server, session }) => `tmux -S ${shellWord(server.path)} attach -t '${session}'`,

    async sendExit({ server, session, window, pane, panePid }) {
      try {
        const answer = await onServer(new Budget(), server, [
          // In copy mode, which a look at the scrollback leaves on, the keys would not reach the process.
          ['copy-mode', '-q', '-t', pane],
          ['send-keys', '-t', pane, '/exit', 'Enter'],
        ], { on: pane, and: `#{&&:#{==:#{session_id} #{window_id} #{pane_id} #{pane_pid},${session} ${window} ${pane} ${panePid}},#{?pane_dead,0,1}}` });
        switch (answer.kind) {
          case 'ok': return { kind: 'sent' };
          case 'silent': return { kind: 'unknown', why: answer.why };
          case 'mismatch': return { kind: 'not-sent', why: 'the terminal of this step is gone, or another one has its place' };
          default: return { kind: 'not-sent', why: answer.why };
        }
      } catch (err) { return { kind: 'not-sent', why: why(err) }; }
    },
  };
}

const shellWord = (text: string) => (/^[\w./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);
