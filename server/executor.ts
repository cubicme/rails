// Executor: runs step commands inside tmux and reports completion via an `exit` file.
// All tmux calls go through execFile with an argv array, so no user data is ever
// interpolated by a shell on the Node side. The only shell involved is the bash
// that runs run.sh, whose dynamic parts are escaped below.

import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Executor, RunStepOptions } from './interfaces';

export interface ExecutorOptions {
  /** tmux binary. Defaults to `tmux` on PATH. */
  tmuxBin?: string;
  /** Optional `tmux -L <socket>` server name. Used by tests to stay off the user's server. */
  socketName?: string;
  /** Per tmux call timeout in ms. */
  timeoutMs?: number;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Session and window names are engine-generated (wf-<uuid>, step-<n>); keep them tmux-safe. */
const TMUX_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * tmux treats an argv element ending in `;` as a command separator; `\;` keeps it literal.
 * Applied to every argument we pass that may carry a path.
 */
export function tmuxLiteral(arg: string): string {
  return arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg;
}

/** `-c start-directory` is expanded as a tmux format (`#S`, `#{..}`, `#(..)`); `##` is a literal `#`. */
export function tmuxStartDir(dir: string): string {
  return tmuxLiteral(dir.replace(/#/g, '##'));
}

function assertTmuxName(kind: string, name: string): void {
  if (!TMUX_NAME.test(name)) throw new Error(`invalid tmux ${kind} name: ${JSON.stringify(name)}`);
}

/** Wraps a value in single quotes for bash; embedded single quotes become '\''. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Escapes a value for use inside bash double quotes. Only \ " $ and ` are special
 * there (history expansion is off in scripts), so a path like `/tmp/$(x)` stays literal.
 */
export function escapeDoubleQuoted(value: string): string {
  return value.replace(/[\\"$`]/g, (c) => `\\${c}`);
}

/** Builds the exact run.sh content described in PLAN.md. */
export function buildRunScript(opts: Pick<RunStepOptions, 'cwd' | 'command' | 'env' | 'stepDir'>): string {
  const lines = ['#!/bin/bash', 'set -o pipefail', `cd "${escapeDoubleQuoted(opts.cwd)}"`];
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (!ENV_NAME.test(key)) throw new Error(`invalid environment variable name: ${JSON.stringify(key)}`);
    lines.push(`export ${key}=${shellSingleQuote(String(value))}`);
  }
  lines.push(opts.command);
  lines.push(`echo $? > "${escapeDoubleQuoted(path.join(opts.stepDir, 'exit'))}"`);
  return lines.join('\n') + '\n';
}

/** Writes <stepDir>/run.sh (mode 755) and returns its absolute path. */
export async function writeRunScript(opts: Pick<RunStepOptions, 'cwd' | 'command' | 'env' | 'stepDir'>): Promise<string> {
  await mkdir(opts.stepDir, { recursive: true });
  const file = path.join(opts.stepDir, 'run.sh');
  await writeFile(file, buildRunScript(opts), { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

/** Parses the content of an `exit` file. Undefined unless it holds one complete integer. */
export function parseExitFile(content: string): number | undefined {
  const m = /^\s*(-?\d+)\s*$/.exec(content);
  if (!m) return undefined;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function createExecutor(options: ExecutorOptions = {}): Executor {
  const bin = options.tmuxBin ?? 'tmux';
  const timeout = options.timeoutMs ?? 15_000;
  const prefix = options.socketName ? ['-L', options.socketName] : [];

  function tmux(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(bin, [...prefix, ...args], { timeout }, (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message).trim();
          reject(Object.assign(new Error(`tmux ${args[0]} failed: ${detail}`), { cause: err }));
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      });
    });
  }

  async function isSessionAlive(session: string): Promise<boolean> {
    try {
      // '=' forces an exact session-name match instead of a prefix match.
      await tmux(['has-session', '-t', `=${session}`]);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async ensureSession(session, cwd) {
      assertTmuxName('session', session);
      if (!(await isSessionAlive(session))) {
        try {
          await tmux(['new-session', '-d', '-s', session, '-c', tmuxStartDir(cwd)]);
        } catch (err) {
          // Lost a race with a concurrent creator: fine as long as it exists now.
          if (!(await isSessionAlive(session))) throw err;
        }
      }
      // remain-on-exit is a window option: this covers the session's first window, and
      // runStep sets it on every step window (new windows do not inherit it from the session).
      await tmux(['set-option', '-t', `=${session}:`, 'remain-on-exit', 'on']);
    },

    async runStep(opts) {
      assertTmuxName('session', opts.session);
      assertTmuxName('window', opts.windowName);
      const script = await writeRunScript(opts);
      // One tmux invocation, two commands: the option is set in the same command queue as
      // the window is created, before tmux can reap even an instantly exiting command.
      // The command is given as separate argv entries, so tmux execs it without `sh -c`.
      await tmux([
        'new-window', '-d', '-t', `=${opts.session}:`, '-n', opts.windowName, '-c', tmuxStartDir(opts.cwd),
        'bash', tmuxLiteral(script),
        ';',
        'set-option', '-w', '-t', `=${opts.session}:=${opts.windowName}`, 'remain-on-exit', 'on',
      ]);
    },

    async stepExit(stepDir) {
      try {
        return parseExitFile(await readFile(path.join(stepDir, 'exit'), 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },

    isSessionAlive,

    async killSession(session) {
      assertTmuxName('session', session);
      if (!(await isSessionAlive(session))) return;
      try {
        await tmux(['kill-session', '-t', `=${session}`]);
      } catch (err) {
        if (await isSessionAlive(session)) throw err;
      }
    },

    attachCommand(session) {
      return options.socketName
        ? `tmux -L ${options.socketName} attach -t ${session}`
        : `tmux attach -t ${session}`;
    },
  };
}
