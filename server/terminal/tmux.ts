// The only code that calls tmux. A call says what became of it and never what that means: a server that
// cannot be reached says nothing about the work in its panes.

import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';

export interface TmuxOptions {
  /** tmux binary. Defaults to `tmux` on PATH. */
  bin?: string;
  /** Global tmux flags before the socket, e.g. `-f <config>`. */
  flags?: string[];
  env?: NodeJS.ProcessEnv;
}

/** A server by its `-L` name, or by the path of its socket. */
export type Address = { name: string } | { path: string };

export type Answer =
  | { kind: 'ok'; out: string }
  /** There is no socket file. */
  | { kind: 'absent'; why: string; path: string }
  /**
   * The socket file exists, but nothing accepts a connection. Usually its server is gone. A frozen server whose queue of
   * waiting connections is full looks the same, and a client that starts a server then takes the path from it.
   */
  | { kind: 'refusing'; why: string; path: string }
  /** The server, or the client, rejected the command. */
  | { kind: 'failed'; why: string }
  /** No answer in time. The command may still take effect later. */
  | { kind: 'silent'; why: string }
  /** tmux itself cannot be run, so nothing was sent. */
  | { kind: 'unavailable'; why: string };

/** The server that answered a start was made at another path than the one that was asked for. Nothing was carried out. */
export interface Elsewhere { kind: 'elsewhere'; pid: number; path: string }

/** Trying again would not help. Anything else, such as too many open files, can pass. */
const CANNOT_RUN: readonly unknown[] = ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC'];

const SOCKET_NAME = /^[A-Za-z0-9_-]+$/;

/** Single-quoted for tmux's command parser, which then expands nothing in it. */
const quote = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;

/** One or more tmux commands as the single argument of another, such as if-shell. They run in one go, in order, up to the first that fails. */
export const queue = (...commands: string[][]): string => commands.map((words) => words.map(quote).join(' ')).join(' ; ');

/** For the arguments that tmux expands as a format: labels and start directories. */
export const literal = (text: string): string => text.replace(/#/g, '##');

/** This text inside a format, whatever is in it. For paths in a comparison: literal() leaves `,` and `}`, and keeps `##[`. */
const formatText = (text: string): string => `#{l:${text.replace(/[#,}]/g, '#$&')}}`;

const ELSEWHERE = 'rails: made elsewhere';

export interface Tmux {
  /**
   * Where a client looks for the socket of this name. Known from its environment alone, whoever listens there. A server
   * reports the path that it was made at, which can be another one: another spelling, or a socket that was moved here.
   */
  socketPath(name: string): Promise<string>;
  /** Sends a command to a running server. Starts none. Settles soon after `timeoutMs` at the latest. */
  ask(to: Address, args: string[], timeoutMs: number): Promise<Answer>;
  /**
   * Starts the server of this name if nothing accepts a connection, and carries out `commands` on it. Another one can have
   * come to listen since the caller looked. So whoever answers first checks that its socket was made at socketPath(name),
   * in the same step as the commands, and otherwise does nothing.
   */
  start(name: string, commands: string[][], timeoutMs: number): Promise<Answer | Elsewhere>;
}

export function createTmux({ bin = 'tmux', flags = [], env = process.env }: TmuxOptions = {}): Tmux {
  // A client takes its default target from the pane that it seems to run in. Rails may run in one of another server.
  const { TMUX: _tmux, TMUX_PANE: _pane, ...clean } = env;

  function call(to: Address, args: string[], timeout: number, starts: boolean): Promise<Answer> {
    if ('name' in to && !SOCKET_NAME.test(to.name)) throw new Error('invalid tmux socket name');
    const address = 'name' in to ? ['-L', to.name] : ['-S', to.path];
    return new Promise((resolve) => {
      // -u: names come back as they are, whatever the locale. SIGKILL: on SIGTERM a client can exit 0, as if it had an
      // answer, and one of a suspended server does not end: it tries to send, at full speed, for as long as the server exists.
      execFile(bin, [...flags, '-u', ...(starts ? [] : ['-N']), ...address, ...args], { timeout: Math.max(1, timeout), killSignal: 'SIGKILL', maxBuffer: 2 ** 26, env: clean }, (err, stdout, stderr) => {
        if (!err) return resolve({ kind: 'ok', out: stdout.trimEnd() });
        const said = stderr.trim();
        if (typeof err.code === 'string') return resolve({ kind: CANNOT_RUN.includes(err.code) ? 'unavailable' : 'failed', why: `tmux cannot be run: ${err.message}` });
        if (err.code === undefined || err.code === null || err.killed || err.signal) return resolve({ kind: 'silent', why: 'the terminal server does not answer' });
        const missing = /^error connecting to (.+) \(No such file or directory\)$/m.exec(said);
        if (missing) return resolve({ kind: 'absent', why: 'the socket of the terminal server is missing', path: missing[1] });
        const refusing = /^no server running on (.+)$/m.exec(said);
        if (refusing) return resolve({ kind: 'refusing', why: 'no terminal server accepts connections', path: refusing[1] });
        resolve({ kind: 'failed', why: said || `tmux exited ${String(err.code)}` });
      });
    });
  }

  // As tmux does it, and checked against tmux in host.test.ts: the first of the two that exists, without symbolic links.
  async function socketPath(name: string): Promise<string> {
    const base = await realpath(clean.TMUX_TMPDIR || '/tmp').catch(() => realpath('/tmp'));
    return `${base}/tmux-${process.getuid!()}/${name}`;
  }

  return {
    socketPath,
    ask: (to, args, timeoutMs) => call(to, args, timeoutMs, false),
    async start(name, commands, timeoutMs) {
      const answer = await call({ name }, [
        'start-server', ';', // if-shell alone would start none
        'if-shell', '-F', `#{==:#{socket_path},${formatText(await socketPath(name))}}`, queue(...commands), queue(['display-message', '-p', `${ELSEWHERE} #{pid} #{socket_path}`]),
      ], timeoutMs, true);
      const [, pid, path] = (answer.kind === 'ok' && new RegExp(`^${ELSEWHERE} (\\d+) (/.*)$`).exec(answer.out)) || [];
      return path === undefined ? answer : { kind: 'elsewhere', pid: Number(pid), path };
    },
  };
}
