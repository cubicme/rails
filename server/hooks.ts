// Hooks: user commands from config.json the server fires and forgets (e.g. `onRequest`, which is
// how a request gets out to a phone or a chat). A hook never blocks or fails the run that fired it.

import { spawn } from 'node:child_process';

/**
 * Runs `command` with `bash -c` in its own process group, with `env` on top of the server's
 * environment, and returns at once. A spawn error or a non-zero exit is logged; it never throws.
 */
export function runDetached(command: string, env: Record<string, string>): void {
  try {
    const child = spawn('bash', ['-c', command], { env: { ...process.env, ...env }, detached: true, stdio: 'ignore' });
    child.on('error', (err) => console.error(`[hooks] could not run hook \`${command}\`:`, err));
    child.on('exit', (code, signal) => {
      if (code !== 0) console.error(`[hooks] hook exited ${code ?? signal}: ${command}`);
    });
    child.unref();
  } catch (err) {
    console.error(`[hooks] could not run hook \`${command}\`:`, err);
  }
}
