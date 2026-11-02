// Reads a Claude Code login's credential from the macOS keychain with
// `security find-generic-password -s <service> -w`. The read can block on an unlock prompt, so it
// always runs under the caller's signal; an abort kills the command. The credential is only
// returned to the caller: it never appears in an error.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

/** The keychain service Claude Code keeps its default login under (no CLAUDE_CONFIG_DIR). */
export const KEYCHAIN_SERVICE = 'Claude Code-credentials';

export interface Keychain {
  /** The password stored under `service`, trimmed. Throws with a one-line reason; `signal` bounds the read. */
  read(service: string, signal: AbortSignal): Promise<string>;
}

/**
 * Runs a command and resolves with its stdout. Rejects like a promisified `execFile`: with `code`
 * (the exit code, or a spawn error code such as ENOENT) and `stderr` on the error.
 */
export type RunFile = (file: string, args: string[], signal: AbortSignal) => Promise<string>;

const execFileAsync = promisify(execFile);

async function runFile(file: string, args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(file, args, { signal, encoding: 'utf8' });
  return stdout;
}

/**
 * The keychain service of a login: the default one for the default login, and for a login started
 * with CLAUDE_CONFIG_DIR=configDir the default name, a dash and the first 8 hex digits of the
 * SHA-256 of configDir exactly as given (it is already absolute), as Claude Code names it.
 */
export function keychainServiceFor(configDir: string | undefined): string {
  if (configDir === undefined) return KEYCHAIN_SERVICE;
  const hash = createHash('sha256').update(configDir, 'utf8').digest('hex').slice(0, 8);
  return `${KEYCHAIN_SERVICE}-${hash}`;
}

/** The macOS keychain. `run` replaces the `security` command in tests. */
export function createKeychain(options: { run?: RunFile } = {}): Keychain {
  const run = options.run ?? runFile;
  return {
    async read(service, signal) {
      try {
        const stdout = await run('security', ['find-generic-password', '-s', service, '-w'], signal);
        return stdout.trim();
      } catch (err) {
        throw new Error(`read keychain: ${signal.aborted ? 'aborted' : failure(err)}`);
      }
    },
  };
}

/** The first line of stderr, else the exit code. Never stdout or the error message: they may hold the secret. */
function failure(err: unknown): string {
  const { code, stderr } = (err ?? {}) as { code?: unknown; stderr?: unknown };
  const line = typeof stderr === 'string' ? stderr.split('\n').map((l) => l.trim()).find((l) => l !== '') : undefined;
  if (line !== undefined) return line;
  if (typeof code === 'number') return `exit code ${code}`;
  if (typeof code === 'string' && code !== '') return code;
  return 'the security command failed';
}
