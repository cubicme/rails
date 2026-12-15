// Executor: runs step commands inside tmux and reports completion via an `exit` file.
// The executor owns tmux naming: a run's session is `wf-<runId>` and a step's window is
// its label `<stepIndex>-<slug(stepName)>`, like `1-planning`; callers pass only the run id
// and the step's index and name.
// All tmux calls go through execFile with an argv array, so no user data is ever
// interpolated by a shell on the Node side. The only shell involved is the bash
// that runs run.sh, whose dynamic parts are escaped below.

import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Executor, RunStepOptions } from './interfaces';
import { stepLabel } from './names';

export interface ExecutorOptions {
  /** tmux binary. Defaults to `tmux` on PATH. */
  tmuxBin?: string;
  /** Optional `tmux -L <socket>` server name. Rails supplies one and saves it on each run. */
  socketName?: string;
  /** Per tmux call timeout in ms. */
  timeoutMs?: number;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Run ids become part of tmux targets (`=wf-<runId>:`) and of the attach command the user
 * copies into a shell, so they must not carry tmux or shell syntax (`:`, `.`, `=`, spaces,
 * quotes, ...). Engine run ids are UUIDs, which always match.
 */
const RUN_ID = /^[A-Za-z0-9_-]+$/;

function isValidRunId(runId: string): boolean {
  return typeof runId === 'string' && RUN_ID.test(runId);
}

/** The run's tmux session name, `wf-<runId>`. Throws for a run id that is not tmux-safe. */
export function sessionName(runId: string): string {
  if (!isValidRunId(runId)) throw new Error(`invalid run id for a tmux session name: ${JSON.stringify(runId)}`);
  return `wf-${runId}`;
}

/**
 * The step's tmux window name, its label `<stepIndex>-<slug(stepName)>`. The slug holds only
 * [a-z0-9-], so the name is a safe tmux target. Throws unless the index is a non-negative integer.
 */
export function windowName(stepIndex: number, stepName: string): string {
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) throw new Error(`invalid step index: ${String(stepIndex)}`);
  return stepLabel(stepIndex, stepName);
}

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

/**
 * Builds run.sh, line by line:
 *   #!/bin/bash
 *   set -o pipefail
 *   cd "<cwd>"
 *   export KEY='value'          (one line per env entry; value single-quote escaped)
 *   <command>
 *   echo $? > "<stepDir>/exit"
 */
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

/** The wrapper writes the exit file as the command ends, even while Rails is offline. */
export async function exitTime(stepDir: string, started: string, observed: string): Promise<string> {
  const file = await stat(path.join(stepDir, 'exit')).catch(() => undefined);
  if (!file?.isFile()) return observed;
  const end = Math.round(file.mtimeMs);
  return Date.parse(started) <= end && end <= Date.parse(observed) ? new Date(end).toISOString() : observed;
}

/** A failed connection, signal or timeout can leave the step running. Only accept tmux's explicit negatives. */
function sessionAbsent(session: string, detail: string): boolean {
  return detail === `can't find session: ${session}` || detail === `can't find session: =${session}` ||
    /^no server running on [^\n]+$/.test(detail) ||
    /^error connecting to [^\n]+ \(No such file or directory\)$/.test(detail);
}

export function createExecutor(options: ExecutorOptions = {}): Executor {
  const bin = options.tmuxBin ?? 'tmux';
  const timeout = options.timeoutMs ?? 15_000;
  // Saved names also reach the attach command that a user copies into a shell.
  if (options.socketName !== undefined && (typeof options.socketName !== 'string' || !/^[A-Za-z0-9_-]+$/.test(options.socketName))) {
    throw new Error('invalid tmux socket name');
  }
  const prefix = options.socketName ? ['-L', options.socketName] : [];

  /** Only has-session can resolve false. Every other failure rejects, including an inconclusive probe. */
  function tmux(args: string[], probe?: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      execFile(bin, [...prefix, ...args], { timeout }, (err, _stdout, stderr) => {
        if (err) {
          if (probe && err.code === 1 && !err.killed && !err.signal && sessionAbsent(probe, stderr.trim())) {
            resolve(false);
            return;
          }
          const detail = String(stderr || err.message).trim();
          reject(Object.assign(new Error(`tmux ${args[0]} failed: ${detail}`), { cause: err }));
        } else {
          resolve(true);
        }
      });
    });
  }

  function hasSession(session: string): Promise<boolean> {
    // '=' forces an exact session-name match instead of a prefix match.
    return tmux(['has-session', '-t', `=${session}`], session);
  }

  return {
    namespace: options.socketName === undefined ? undefined : {
      name: options.socketName,
      bind: (socketName) => createExecutor({ ...options, socketName }),
    },

    async ensureSession(runId, cwd) {
      const session = sessionName(runId);
      if (!(await hasSession(session))) {
        try {
          await tmux(['new-session', '-d', '-s', session, '-c', tmuxStartDir(cwd)]);
        } catch (err) {
          // Lost a race with a concurrent creator: fine as long as it exists now.
          if (!(await hasSession(session))) throw err;
        }
      }
      // remain-on-exit is a window option: this covers the session's first window, and
      // runStep sets it on every step window (new windows do not inherit it from the session).
      await tmux(['set-option', '-t', `=${session}:`, 'remain-on-exit', 'on']);
    },

    async runStep(opts) {
      // Both names are validated before anything is written to the step directory.
      const session = sessionName(opts.runId);
      const window = windowName(opts.stepIndex, opts.stepName);
      const script = await writeRunScript(opts);
      // One tmux invocation, two commands: the option is set in the same command queue as
      // the window is created, before tmux can reap even an instantly exiting command.
      // The command is given as separate argv entries, so tmux execs it without `sh -c`.
      await tmux([
        'new-window', '-d', '-t', `=${session}:`, '-n', window, '-c', tmuxStartDir(opts.cwd),
        'bash', tmuxLiteral(script),
        ';',
        'set-option', '-w', '-t', `=${session}:=${window}`, 'remain-on-exit', 'on',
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

    async isSessionAlive(runId) {
      // ensureSession refuses such a run id, so no session can exist for it.
      if (!isValidRunId(runId)) return false;
      return hasSession(sessionName(runId));
    },

    async killSession(runId) {
      const session = sessionName(runId);
      if (!(await hasSession(session))) return;
      try {
        await tmux(['kill-session', '-t', `=${session}`]);
      } catch (err) {
        if (await hasSession(session)) throw err;
      }
    },

    attachCommand(runId) {
      const session = sessionName(runId);
      return options.socketName
        ? `tmux -L ${options.socketName} attach -t ${session}`
        : `tmux attach -t ${session}`;
    },
  };
}
