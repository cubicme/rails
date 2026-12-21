// A tmux server of the test's own, on a socket below a new directory. Only servers started through it are ever signalled.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { TerminalServer, TerminalWindow } from '../interfaces';
import { createTerminalHost, type TerminalHostOptions } from '../terminal/host';
import type { TerminalStage } from './contracts';
import { openFor, until } from './contracts';
import { listProcesses } from '../workload/processes.mjs';

/** Writes down every line it reads. */
export const reader = (file: string): string[] => ['/bin/bash', '-c', 'while IFS= read -r line; do printf "%s\\n" "$line" >> "$0"; done', file];
export const linesOf = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

export interface PrivateTmux extends TerminalStage {
  dir: string;
  file: string;
  env: NodeJS.ProcessEnv;
  socketPath: string;
  /** Another host with the same saved servers, as after a restart of Rails. */
  another(changed?: Partial<TerminalHostOptions>): TerminalStage['host'];
  /** Runs tmux directly. */
  tmux(...args: string[]): string;
  /** The PID of the server that listens now. */
  serverPid(): number;
}

export async function privateTmux({ config = '/dev/null', patience = 10_000, impatience = 600, processes = listProcesses } = {}): Promise<PrivateTmux> {
  // tmux takes a socket path of about 100 characters at most.
  const dir = mkdtempSync('/tmp/rails-tmux-');
  const socket = 'stage';
  // Small, whatever the tests run in: a client sends its environment first, and with a large one a command to a frozen
  // server is not sent at all before the client is killed. Then nothing arrives late, and no test would notice.
  // The C locale, so that names must not depend on it.
  const { PATH, HOME, USER, TMPDIR } = process.env;
  const env: NodeJS.ProcessEnv = { PATH, HOME, USER, TMPDIR, LC_ALL: 'C', TMUX_TMPDIR: dir, SHELL: '/bin/sh' };
  const file = path.join(dir, 'terminal-servers.json');
  const pids = new Set<number>();
  let frozen = 0, shown = 0, replaced = 0;

  function tmux(...args: string[]): string {
    const { status, stdout, stderr } = spawnSync('tmux', ['-f', config, '-u', '-L', socket, ...args], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', env });
    if (status !== 0) throw new Error(`tmux ${args[0]}: ${stderr.trim() || 'no answer'}`);
    return stdout.trimEnd();
  }
  function serverPid(): number {
    const pid = Number(tmux('-N', 'display-message', '-p', '#{pid}'));
    pids.add(pid);
    return pid;
  }
  /** Tests also save servers that never were. */
  const isOurs = async (saved: number[]) => {
    const listed = await processes();
    return saved.filter((pid) => listed.some((p) => p.pid === pid && p.args.includes('tmux') && `${p.args} ${p.environment ?? ''}`.includes(`TMUX_TMPDIR=${dir}`)));
  };
  const another: PrivateTmux['another'] = (changed) => createTerminalHost({ file, tmux: { flags: ['-f', config], env }, timeoutMs: patience, ...changed });
  const host = another(), impatient = another({ timeoutMs: impatience });
  const keys = ({ server, pane }: Pick<TerminalWindow, 'server' | 'pane'>) => path.join(dir, `keys-${server.pid}-${pane}`);
  const files = new Map<string, string>();
  const socketPath = `/private${dir}/tmux-${process.getuid!()}/${socket}`;

  async function kill(pid: number): Promise<void> {
    process.kill(pid, 'SIGKILL');
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the server to end');
  }

  const stage: PrivateTmux = {
    dir, file, env, socket, socketPath, another, tmux, serverPid,
    get host() { return frozen ? impatient : host; },
    async show(runId, label) {
      const typed = path.join(dir, `typed-${shown++}`);
      const opened = await openFor(stage.host, { socket, runId, label, cwd: dir, argv: reader(typed) });
      if (opened.kind !== 'opened') throw new Error(`not opened: ${opened.why}`);
      pids.add(opened.window.server.pid);
      files.set(keys(opened.window), typed);
      return opened.window;
    },
    typed: async (window) => linesOf(files.get(keys(window))!),
    labels: async ({ session }) => tmux('list-windows', '-t', session, '-F', '#{window_name}').split('\n'),
    nameOf: async ({ session }) => tmux('list-sessions', '-F', '#{session_id} #{session_name}').split('\n').find((l) => l.startsWith(`${session} `))?.slice(session.length + 1),
    names: async () => tmux('list-sessions', '-F', '#{session_name}').split('\n'),
    async lose() { serverPid(); rmSync(socketPath); },
    async freeze() { frozen = serverPid(); process.kill(frozen, 'SIGSTOP'); },
    async thaw() { process.kill(frozen, 'SIGCONT'); frozen = 0; await until(() => { try { return serverPid(); } catch { return false; } }, 'the server to answer'); },
    end: () => kill(serverPid()),
    endReplaced: () => kill(replaced),
    async split({ pane }) {
      const file = path.join(dir, `beside-${shown++}`);
      tmux('split-window', '-d', '-t', pane, ...reader(file));
      return { typed: async () => linesOf(file) };
    },
    async synchronize({ window }, on) { tmux('set-option', '-w', '-t', window, 'synchronize-panes', on ? 'on' : 'off'); },
    isSynchronized: async ({ pane }) => tmux('display-message', '-p', '-t', pane, '#{pane_synchronized}') === '1',
    async replace(name = 'other', made) {
      replaced = serverPid();
      const panes = tmux('list-panes', '-a', '-F', '#{pane_id}').split('\n');
      await stage.lose();
      const at = made === undefined ? socketPath : made === 'alias' ? socketPath.replace(/^\/private/, '') : `${socketPath}-elsewhere`;
      const started = spawnSync('tmux', ['-f', config, '-u', '-S', at, 'new-session', '-d', '-s', name, ...reader(path.join(dir, 'stray'))], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', env });
      if (started.status !== 0) throw new Error(`tmux -S ${at}: ${started.stderr.trim() || 'no answer'}`);
      if (made === 'moved') renameSync(at, socketPath);
      if (tmux('display-message', '-p', '#{socket_path}') !== at) throw new Error(`the other server does not say that it was made at ${at}`);
      while (!panes.every((p) => tmux('list-panes', '-a', '-F', '#{pane_id}').split('\n').includes(p))) tmux('new-window', '-d', '-t', `=${name}:`, ...reader(path.join(dir, 'stray')));
      serverPid();
    },
    strayKeys: async () => linesOf(path.join(dir, 'stray')),
    async close() {
      if (!frozen) { try { serverPid(); } catch { /* none listens */ } }
      // One that lost its socket can only be found here. Without a process list it stays unproven and is left alone, but
      // the servers already known to be ours still end, and the test is told.
      let unchecked: Error | undefined;
      try {
        const saved = existsSync(file) ? Object.values(JSON.parse(readFileSync(file, 'utf8')) as Record<string, TerminalServer>).map((s) => s.pid) : [];
        if (saved.length) for (const pid of await isOurs(saved)) pids.add(pid);
      } catch (err) {
        unchecked = new Error(`the saved terminal servers could not be checked (${err instanceof Error ? err.message : String(err)}), so one that lost its socket below ${dir} may still run`, { cause: err });
      }
      try {
        for (const pid of pids) { try { process.kill(pid, 'SIGCONT'); process.kill(pid, 'SIGTERM'); } catch { /* ended */ } }
        // On SIGTERM a server ends its panes first.
        await until(() => [...pids].every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'the servers to end').catch(() => {
          for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ } }
        });
      } finally { rmSync(dir, { recursive: true, force: true }); }
      if (unchecked) throw unchecked;
    },
  };
  return stage;
}
