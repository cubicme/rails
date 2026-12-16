// Starts the dashboard as a child process for a check and stops it again. The child's output is consumed and
// dropped: its log lines are not the check's to print.

import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface DashboardChild {
  /** `http://127.0.0.1:<port>/jira/api`. */
  base: string;
  stop(): Promise<void>;
}

/** A start that did not complete: the code is a fixed token. */
export class ChildFailure extends Error {
  constructor(readonly code: 'dashboard_exited' | 'dashboard_start_timeout') {
    super(code);
  }
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** `env` is the child's whole environment except the port, which is chosen here. */
export async function startDashboardChild(env: Record<string, string>): Promise<DashboardChild> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: ROOT,
    env: { ...env, JIRA_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  // However this process ends, the child does not outlive it.
  const kill = () => child.kill('SIGKILL');
  process.once('exit', kill);
  const listening = new Promise<void>((resolve, reject) => {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (line.includes('"listening"')) resolve();
    });
    child.once('exit', () => reject(new ChildFailure('dashboard_exited')));
  });
  try {
    await Promise.race([listening, delay(60_000, undefined, { ref: false }).then(() => Promise.reject(new ChildFailure('dashboard_start_timeout')))]);
  } catch (err) {
    kill();
    await exited;
    process.off('exit', kill);
    throw err;
  }
  return {
    base: `http://127.0.0.1:${port}/jira/api`,
    async stop() {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5000, undefined, { ref: false }).then(kill)]);
      await exited;
      process.off('exit', kill);
    },
  };
}
