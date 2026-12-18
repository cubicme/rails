// Terminals on real tmux servers. See TerminalHost in ../interfaces.ts for what it promises.
//
// A tmux server is identified by its PID and start time within one boot. Each command for a known server is
// wrapped so that the server compares them itself right before it acts (onServer). So a server that has
// come to listen at the same path does nothing, even if its ids look the same.
//
// The server that Rails uses at each socket path is kept in a file. It is what allows a repair after a restart of Rails, and
// what keeps Rails from starting a second server over one that only cannot be reached, or from taking one that came to listen
// there for its own. It is replaced only once its process has ended. Which path that is follows from how tmux is configured
// and never from what a server says. The path that a server reports is kept as well: the system knows its socket by that.

import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SessionRequest, TerminalAccess, TerminalHost, TerminalReplacement, TerminalServer, TerminalSession, TerminalWindow } from '../interfaces';
import { createLocks } from '../locks';
import { readJson, writeJsonAtomic } from '../store';
import { bootSession, processWith, signal } from '../workload/processes.mjs';
import { attachCommand } from './attach';
import { hasSocketAt } from './serverProcess';
import { createTmux, literal, queue, type Address, type Answer, type Tmux, type TmuxOptions } from './tmux';

/** What the host asks the system, so that tests can see and change the answers. */
export interface TerminalSystem {
  bootSession(): Promise<string>;
  /** Undefined when there is no such process. Rejects when that cannot be told. */
  processWith(pid: number): Promise<{ startedAt: number; suspended: boolean } | undefined>;
  /** Whether this process has the socket that was made at this path. Rejects when that cannot be told. */
  hasSocketAt(pid: number, path: string): Promise<boolean>;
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
const MISMATCH = 'rails: not this one', SYNCHRONIZED = 'rails: synchronized';

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
const same = (a: TerminalServer, b: TerminalServer) => a.boot === b.boot && a.pid === b.pid && a.startedAt === b.startedAt;

/** Session names that old runs have, and that a session gets until its run is named, if no other session has it. */
export function sessionName(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error(`invalid run id for a terminal session: ${JSON.stringify(runId)}`);
  return `wf-${runId}`;
}

export function createTerminalHost({ file, tmux: options, timeoutMs = 15_000, system = { bootSession, processWith, hasSocketAt, signal } }: TerminalHostOptions): TerminalHost {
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
  async function onServer(budget: Budget, server: TerminalServer, commands: string[][], { on, and }: { on?: string; and?: string } = {}): Promise<Answer | { kind: 'mismatch'; source: 'boot' | 'identity' | 'combined' }> {
    // A PID and start time of another boot can come again.
    if (server.boot !== (await currentBoot())) return { kind: 'mismatch', source: 'boot' };
    const it = `#{==:#{pid}/#{start_time},${server.pid}/${server.startedAt}}`;
    const answer = await ask(budget, { path: server.path }, 'if-shell', '-F', ...(on === undefined ? [] : ['-t', on]), and === undefined ? it : `#{&&:${it},${and}}`,
      queue(...commands), queue(['display-message', '-p', MISMATCH]));
    return answer.kind === 'ok' && answer.out === MISMATCH ? { kind: 'mismatch', source: and === undefined ? 'identity' : 'combined' } : answer;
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

  // ---- the server at each path ----------------------------------------------------

  type Servers = Record<string, TerminalServer>;
  async function savedServers(): Promise<Servers> {
    try { return (await readJson<Servers>(file)) ?? {}; } catch (err) {
      throw new Error(`${file} cannot be read, so Rails cannot tell whether an earlier terminal server still runs: ${why(err)}. If none does, delete that file`);
    }
  }
  const known = new Map<string, TerminalServer>();
  /**
   * Makes this the server that Rails uses at `path`, unless the one before still runs. To be called before it is used for
   * anything. `path` is where Rails looked, so that who answers cannot choose the record that it is checked against.
   */
  async function adopt(path: string, server: TerminalServer): Promise<Failure | undefined> {
    // Rails makes its servers where it looks for them. This one was not made there, so it came in the place of one that may still run.
    if (server.path !== path) return madeElsewhere(path, server);
    const now = known.get(path);
    if (now && same(now, server)) return undefined;
    return withLock('file', async () => {
      const servers = await savedServers();
      const before = servers[path];
      if (!before || !same(before, server)) {
        if (before && (await lifeOf(before)) !== 'gone') return { kind: 'unknown' as const, why: await displaced(before) };
        await writeJsonAtomic(file, { ...servers, [path]: server });
      }
      known.set(path, server);
      return undefined;
    });
  }
  // Not Rails' server, and maybe not this user's work alone: Rails neither uses nor ends it, and says nothing to do to it or its socket.
  // Only what is so: whether and when Rails tries again is the caller's to say (a launch's own retries, a check's next look).
  const madeElsewhere = (path: string, other: { pid: number; path: string }): Failure => ({ kind: 'unknown', why: `another terminal server listens at ${path}, and Rails does not use it: process ${other.pid}, which was made at ${other.path}. It is not Rails' server, so leave it alone. Rails opens nothing there, and can use this path again once whoever runs that server takes it away from it` });
  async function displaced(server: TerminalServer): Promise<string> {
    const proof = await proofOf(server);
    return `another terminal server listens at ${server.path}, and Rails does not use it. ${proof.ok
      ? `The one that Rails used (process ${server.pid}) still runs. Once nothing in it is needed any more, end it: kill ${server.pid}` : proof.why}`;
  }
  /** PID and start time can fit another process. The signal that makes a server listen again would end that one. */
  async function proofOf(server: TerminalServer): Promise<{ ok: true } | { ok: false; why: string }> {
    const doubt = (what: string) => ({ ok: false as const, why: `Process ${server.pid} has the PID and start time of the terminal server that Rails used, but ${what}. So Rails leaves it alone. If it is something else, delete ${file}` });
    try { return (await system.hasSocketAt(server.pid, server.path)) ? { ok: true } : doubt('not its socket'); } catch (err) { return doubt(`Rails cannot check that it is that one: ${why(err)}`); }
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
    if (found.kind === 'server' && same(found.server, server)) return { kind: 'connected' };
    const instead = found.kind === 'server' ? `another terminal server listens at ${server.path}` : said(found);
    const out = (reason: string, repairable = false): TerminalAccess => ({ kind: 'disconnected', why: reason, repairable });
    let life: Life;
    try { life = await lifeOf(server); } catch (err) { return out(`${instead}. Rails cannot check the server itself: ${why(err)}`); }
    if (life === 'gone') return { kind: 'ended', why: 'the terminal server has ended' };
    if (found.kind === 'server') return { kind: 'replaced', why: await displaced(server) };
    if (life === 'suspended') return out(`the terminal server is suspended. To let it go on: kill -CONT ${server.pid}`);
    const runs = `the terminal server (process ${server.pid}) runs, but ${instead}`;
    if (found.kind !== 'absent') return out(found.kind === 'refusing' ? `${runs}. If nothing listens at ${server.path}, delete that file` : runs);
    const proof = await proofOf(server);
    return proof.ok ? out(runs, true) : out(`${instead}. ${proof.why}`);
  }
  const said = (answer: Answer | { kind: 'mismatch' }) => ('why' in answer ? answer.why : answer.kind === 'mismatch' ? 'another terminal server answers in its place' : 'it answers unexpectedly');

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

  type Refusal = SessionRequest['repairRefusal'];
  /** Only atPath. */
  async function bringBack(budget: Budget, server: TerminalServer, refusal: Refusal): Promise<TerminalAccess> {
    const before = await access(budget, server);
    if (before.kind !== 'disconnected' || !before.repairable) return before;
    const refused = refusal(server);
    if (refused !== undefined) return { kind: 'disconnected', why: refused, repairable: false };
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
  const isFailure = (v: object): v is Failure | TerminalReplacement => 'kind' in v;

  /** The server for new windows. One that has to be started for this comes with the run's session. */
  async function connect(budget: Budget, { socket, runId, cwd, repairRefusal }: SessionRequest): Promise<TerminalServer | TerminalSession | Failure> {
    const path = await tmux.socketPath(socket);
    const first = await identify(budget, { name: socket });
    if (first.kind !== 'absent' && first.kind !== 'refusing') return answering(path, first);
    if (first.path !== path) return { kind: 'unknown', why: `tmux looks for its socket at ${first.path}, and not at ${path}, where Rails expects it` };
    const made = await atPath(budget, path, async () => {
      // Someone may have been faster.
      const found = await identify(budget, { name: socket });
      if (found.kind !== 'absent' && found.kind !== 'refusing') return answering(path, found);
      const last = (await savedServers())[path];
      if (last && (await lifeOf(last)) !== 'gone') {
        const now = await bringBack(budget, last, repairRefusal);
        if (now.kind === 'connected') return last;
        // Starting a server now would take the path from it for good.
        if (now.kind !== 'ended') return { kind: 'unknown' as const, why: now.why };
      }
      if (budget.spent) return { kind: 'unknown' as const, why: LATE.why };
      const answer = await tmux.start(socket, [...newSession(runId, cwd), ['display-message', '-p', IDENTITY], ['display-message', '-p', sessionsOf(runId)]], budget.left);
      if (answer.kind === 'elsewhere') return madeElsewhere(path, answer);
      if (answer.kind !== 'ok') return notDone(answer);
      const [line, session] = answer.out.split('\n');
      const server = await serverOf(line);
      return (await adopt(path, server)) ?? { server, session: firstId(session) };
    });
    return 'kind' in made && made.kind === 'silent' ? { kind: 'unknown', why: made.why } : made;
  }
  /** The server for this run: the one it is bound to for as long as that runs, else the one that Rails uses on the socket. */
  async function serverFor(budget: Budget, run: SessionRequest): Promise<TerminalServer | TerminalSession | Failure | TerminalReplacement> {
    if (run.bound) {
      const server = run.bound;
      let now = await access(budget, server);
      if (now.kind === 'disconnected' && now.repairable) now = await repaired(budget, server, run.repairRefusal);
      if (now.kind === 'connected') return (await adopt(server.path, server)) ?? server;
      if (now.kind === 'replaced') return now;
      if (now.kind !== 'ended') return { kind: 'unknown', why: now.why };
    }
    return connect(budget, run);
  }
  /** `path`: where it answered. */
  async function answering(path: string, found: Answer | { kind: 'server'; server: TerminalServer }): Promise<TerminalServer | Failure> {
    if (found.kind !== 'server') return notDone(found);
    return (await adopt(path, found.server)) ?? found.server;
  }
  const otherListener = (): TerminalReplacement => ({ kind: 'replaced', why: 'another terminal server listens at the path of the original one' });
  const notDone = (answer: Answer | { kind: 'mismatch' }): Failure => ({ kind: answer.kind === 'unavailable' ? 'refused' : 'unknown', why: said(answer) });

  // ---- sessions -------------------------------------------------------------------

  /** A list from this server. `missing`: the server has ended, and everything in it. */
  async function listOf(budget: Budget, server: TerminalServer, ...command: string[]): Promise<{ kind: 'ok'; lines: string[] } | TerminalReplacement | { kind: 'missing' } | { kind: 'unknown'; why: string }> {
    const answer = await onServer(budget, server, [command]);
    if (answer.kind === 'ok') return { kind: 'ok', lines: answer.out.split('\n') };
    if (answer.kind === 'failed' || answer.kind === 'unavailable') return { kind: 'unknown', why: answer.why };
    const now = await access(budget, server);
    if (now.kind === 'ended') return { kind: 'missing' };
    if (now.kind === 'replaced') return now;
    if (answer.kind === 'mismatch' && answer.source === 'identity') return otherListener();
    return { kind: 'unknown', why: 'why' in now ? now.why : said(answer) };
  }

  /** Expands to the ids of the sessions that belong to this run. */
  const sessionsOf = (runId: string) => `#{S:#{?#{==:#{@rails_run},${runId}},#{session_id} ,}}`;
  const firstId = (ids = ''): string => /^\$\d+/.exec(ids)?.[0] ?? (() => { throw new Error(`unexpected answer of the terminal server: ${JSON.stringify(ids)}`); })();
  /** Another run can be shown under any name, so the session is made under one that nobody has, and then gets its own if that is free. */
  const newSession = (runId: string, cwd: string): string[][] => {
    const temporary = `rails-${randomUUID()}`, it = `=${temporary}:`, name = sessionName(runId);
    return [
      ['new-session', '-d', '-s', temporary, '-c', literal(cwd)],
      ['set-option', '-t', it, '@rails_run', runId],
      ['if-shell', '-F', '-t', it, `#{S:#{?#{==:#{session_name},${name}},x,}}`, queue(['rename-session', '-t', it, `${name} #{session_id}`]), queue(['rename-session', '-t', it, name])],
    ];
  };

  /** `byName`: also one from before sessions were marked. It has the name, and nobody renamed it. */
  async function sessionOf(budget: Budget, server: TerminalServer, runId: string, byName: boolean): Promise<{ kind: 'found'; terminal: TerminalSession } | TerminalReplacement | { kind: 'missing' } | { kind: 'unknown'; why: string }> {
    const list = await listOf(budget, server, 'list-sessions', '-F', '#{session_id} #{@rails_run} #{session_name}');
    if (list.kind !== 'ok') return list;
    const sessions = list.lines.flatMap((line) => { const [, id, tag, name] = /^(\$\d+) (\S*) (.*)$/.exec(line) ?? []; return id === undefined ? [] : [{ id, tag, name }]; });
    const session = sessions.find((s) => s.tag === runId) ?? (byName ? sessions.find((s) => s.tag === '' && s.name === sessionName(runId)) : undefined);
    if (!session) return { kind: 'missing' };
    if (session.tag === '') {
      const tagged = await onServer(budget, server, [['set-option', '-t', `${session.id}:`, '@rails_run', runId]]);
      if (tagged.kind !== 'ok') return { kind: 'unknown', why: said(tagged) };
    }
    return { kind: 'found', terminal: { server, session: session.id } };
  }

  function windowOf(server: TerminalServer, line: string): TerminalWindow | undefined {
    const [, session, window, pane, pid] = /^(\$\d+) (@\d+) (%\d+) (\d+)$/.exec(line) ?? [];
    return session === undefined ? undefined : { server, session, window, pane, panePid: Number(pid) };
  }

  async function repaired(budget: Budget, server: TerminalServer, refusal: Refusal): Promise<TerminalAccess> {
    const now = await atPath(budget, server.path, () => bringBack(budget, server, refusal));
    return now.kind === 'silent' ? { kind: 'disconnected', why: now.why, repairable: false } : now;
  }

  /** Nothing that fails on the way says that something was done, or that another try would fail too. */
  const orUnknown = <T>(result: Promise<T>) => result.catch((err: unknown) => ({ kind: 'unknown' as const, why: why(err) }));

  return {
    ensureSession: (run) => orUnknown((async () => {
      const budget = new Budget(), { runId } = run;
      sessionName(runId);
      const connection = await serverFor(budget, run);
      if (isFailure(connection)) return connection;
      if ('session' in connection) return { kind: 'ready' as const, terminal: connection };
      // After the previous server ended we may be looking at a new one. Its replies cannot retire the old binding.
      const forBound = run.bound && same(run.bound, connection);
      const found = await sessionOf(budget, connection, runId, false);
      if (found.kind === 'replaced') return forBound ? found : { kind: 'unknown' as const, why: found.why };
      if (found.kind === 'found') return { kind: 'ready' as const, terminal: found.terminal };
      if (found.kind === 'unknown') return found;
      // The server makes sure in the same step that the run has none: a call that timed out can have made one since.
      const ids = ['display-message', '-p', sessionsOf(runId)];
      const made = await onServer(budget, connection, [['if-shell', '-F', `#{?${sessionsOf(runId)},1,0}`, queue(ids), queue(...newSession(runId, run.cwd), ids)]]);
      if (forBound && made.kind === 'mismatch' && made.source === 'identity') return otherListener();
      return made.kind === 'ok' ? { kind: 'ready' as const, terminal: { server: connection, session: firstId(made.out) } } : notDone(made);
    })()),

    open: ({ terminal: { server, session }, argv, label, cwd }) => orUnknown((async () => {
      // The option must be set before tmux can drop a window whose command ends at once, so in the same queue. Until then
      // the window has a name that no other has: windows of repeated launches have the same label.
      const temporary = `rails-${randomUUID()}`;
      const opened = await onServer(new Budget(), server, [
        ['new-window', '-d', '-P', '-F', WINDOW, '-t', `${session}:`, '-n', temporary, '-c', literal(cwd), ...argv],
        ['set-option', '-w', '-t', `${session}:=${temporary}`, 'remain-on-exit', 'on'],
        ['rename-window', '-t', `${session}:=${temporary}`, literal(label)],
      ]);
      if (opened.kind === 'mismatch' && opened.source === 'identity') return otherListener();
      if (opened.kind !== 'ok') return notDone(opened);
      const window = windowOf(server, opened.out);
      return window ? { kind: 'opened' as const, window } : { kind: 'unknown' as const, why: 'the terminal server gave an unexpected answer' };
    })()),

    find: ({ socket, runId, bound }) => orUnknown((async () => {
      sessionName(runId);
      const budget = new Budget();
      const server = bound ?? await answering(await tmux.socketPath(socket), await identify(budget, { name: socket }));
      if (isFailure(server)) return { kind: 'unknown' as const, why: server.why };
      const found = await sessionOf(budget, server, runId, !bound);
      return found.kind === 'replaced' ? { kind: 'unknown' as const, why: found.why } : found;
    })()),

    locate: (server, pane) => orUnknown((async () => {
      const list = await listOf(new Budget(), server, 'list-panes', '-a', '-F', WINDOW);
      if (list.kind !== 'ok') return list;
      const window = list.lines.map((line) => windowOf(server, line)).find((w) => w?.pane === pane.id && w.panePid === pane.pid);
      return window ? { kind: 'found' as const, window } : { kind: 'missing' as const };
    })()),

    probe: (server) => access(new Budget(), server).catch((err: unknown) => ({ kind: 'disconnected' as const, why: why(err), repairable: false })),

    // The owner asks for this one. TerminalAccessService has checked that it was not replaced.
    repair: (server) => repaired(new Budget(), server, () => undefined).catch((err: unknown) => ({ kind: 'disconnected' as const, why: why(err), repairable: false })),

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
        if (answer.source === 'boot') return { kind: 'failed', why: 'the terminal belongs to an earlier boot' };
        // The combined guard can also reject the session or revision. Only this second guard tests identity alone.
        const list = await onServer(budget, server, [['list-sessions', '-F', '#{session_id}']]);
        if (list.kind === 'ok') return { kind: list.out.split('\n').includes(session) ? 'superseded' : 'gone' };
        if (list.kind === 'mismatch' && list.source === 'identity') return otherListener();
        return { kind: 'failed', why: said(list) };
      } catch (err) { return { kind: 'failed', why: why(err) }; }
    },

    attachCommand,

    async sendExit({ server, session, window, pane, panePid }) {
      try {
        const answer = await onServer(new Budget(), server, [
          // With this option of the user on, tmux types the same into the other panes of the window.
          ['if-shell', '-F', '-t', pane, '#{pane_synchronized}', queue(['display-message', '-p', SYNCHRONIZED]), queue(
            // In copy mode, which a look at the scrollback leaves on, the keys would not reach the process.
            ['copy-mode', '-q', '-t', pane],
            ['send-keys', '-t', pane, '/exit', 'Enter'],
          )],
        ], { on: pane, and: `#{&&:#{==:#{session_id} #{window_id} #{pane_id} #{pane_pid},${session} ${window} ${pane} ${panePid}},#{?pane_dead,0,1}}` });
        switch (answer.kind) {
          case 'ok': return answer.out === SYNCHRONIZED
            ? { kind: 'not-sent', why: 'the panes of this window are synchronized, so others would get the keys as well. Turn that off there: tmux set-option -w synchronize-panes off' }
            : { kind: 'sent' };
          case 'silent': return { kind: 'unknown', why: answer.why };
          case 'mismatch': return { kind: 'not-sent', why: 'the terminal of this step is gone, or another one has its place' };
          default: return { kind: 'not-sent', why: answer.why };
        }
      } catch (err) { return { kind: 'not-sent', why: why(err) }; }
    },
  };
}
