// The terminal host on real tmux servers, each on a private socket. Only servers and processes started here are signalled.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TerminalServer } from '../interfaces';
import { terminalHostContract, until } from '../testing/contracts';
import { privateTmux, reader, type PrivateTmux } from '../testing/privateTmux';
import { bootSession, listProcesses, processWith, signal } from '../workload/processes.mjs';
import type { TerminalSystem } from './host';

terminalHostContract('real tmux', privateTmux);

const onTmux = (what: string, run: (s: PrivateTmux) => Promise<void>) => void test(what, { timeout: 60_000 }, async (t) => {
  const s = await privateTmux();
  t.after(() => s.close()); // also when it timed out
  await run(s);
});
/** The real system, with a list of the signals that were sent. */
function watched(changed: Partial<TerminalSystem> = {}) {
  const sent: string[] = [];
  return { sent, system: { bootSession, processWith, signal: (pid: number, name: NodeJS.Signals) => { sent.push(`${name} ${pid}`); return signal(pid, name); }, ...changed } };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const savedServer = (s: PrivateTmux) => (JSON.parse(readFileSync(s.file, 'utf8')) as Record<string, TerminalServer>)[s.socketPath];
const planOn = (s: PrivateTmux) => ({ socket: s.socket, runId: 'b', label: '0-x', cwd: s.dir, argv: ['/usr/bin/true'] });

onTmux('a server without any session runs the next step (S2-1)', async (s) => {
  const a = await s.show('a', '0-x');
  s.tmux('set-option', '-s', 'exit-empty', 'off');
  s.tmux('kill-session', '-t', a.session);
  assert.equal(s.tmux('list-sessions'), '');
  assert.deepEqual(await s.host.find(s.socket, 'a'), { kind: 'missing' });
  const b = await s.show('a', '1-y');
  assert.deepEqual(b.server, a.server);
  assert.notEqual(b.session, a.session);
});

for (const padding of [0, 16_000]) {
  onTmux(`every call to a frozen server settles in time and leaves no client behind: ${padding} bytes more environment (S2-3)`, async (s) => {
    const a = await s.show('a', '0-x');
    const timeoutMs = 700;
    const host = s.another({ timeoutMs, tmux: { flags: ['-f', '/dev/null'], env: { ...s.env, PADDING: 'x'.repeat(padding) } } });
    await s.freeze();
    const calls = {
      open: () => host.open(planOn(s)), find: () => host.find(s.socket, 'a'), locate: () => host.locate(s.socket, { id: a.pane, pid: a.panePid }), probe: () => host.probe(a.server),
      repair: () => host.repair(a.server), rename: () => host.rename(a, { text: 'x', revision: 1 }), sendExit: () => host.sendExit(a),
    };
    const timed = async (name: string, call: () => Promise<{ kind: string }>) => {
      const from = Date.now();
      const { kind } = await call();
      assert.ok(Date.now() - from < timeoutMs + 1500, `${name} took ${Date.now() - from} ms`);
      assert.ok(['unknown', 'disconnected', 'failed'].includes(kind), `${name}: ${kind}`);
    };
    for (const [name, call] of Object.entries(calls)) await timed(name, call);
    // Also when many wait at once.
    await Promise.all(Array.from({ length: 8 }, () => timed('open', calls.open)));
    const clients = (await listProcesses()).filter((p) => p.pid !== a.server.pid && p.args.includes('tmux') && (p.args.includes(`-L ${s.socket}`) || p.args.includes(s.socketPath)) && (p.environment ?? p.args).includes(s.dir));
    assert.deepEqual(clients.map((p) => p.args), []);
  });
}

onTmux('a frozen server whose queue is full looks as if none listens, and still keeps its place', async (s) => {
  const a = await s.show('a', '0-x');
  await s.freeze();
  const waiting: net.Socket[] = [];
  let code: string | undefined;
  while (code === undefined && waiting.length < 1000) {
    await new Promise<void>((resolve) => {
      const c = net.connect(s.socketPath);
      waiting.push(c);
      c.once('connect', resolve);
      c.on('error', (err: NodeJS.ErrnoException) => { code = err.code; resolve(); });
    });
  }
  assert.equal(code, 'ECONNREFUSED', 'control: the queue is full');
  const opened = await s.host.open(planOn(s));
  assert.ok(opened.kind === 'unknown' && /kill -CONT/.test(opened.why), JSON.stringify(opened));
  for (const c of waiting) c.destroy();
  await s.thaw();
  assert.equal(s.serverPid(), a.server.pid);
});

onTmux('a suspended server without a socket is neither signalled nor replaced: it would take the path back whenever it goes on', async (s) => {
  const a = await s.show('a', '0-x');
  await s.lose();
  process.kill(a.server.pid, 'SIGSTOP');
  const { sent, system } = watched();
  const host = s.another({ system });
  try {
    const found = await host.repair(a.server);
    assert.ok(found.kind === 'disconnected' && !found.repairable && found.why.includes(`kill -CONT ${a.server.pid}`), JSON.stringify(found));
    assert.equal((await host.open(planOn(s))).kind, 'unknown');
    assert.deepEqual(sent, []);
    assert.equal(existsSync(s.socketPath), false);
  } finally { process.kill(a.server.pid, 'SIGCONT'); }
  await until(async () => (await host.repair(a.server)).kind === 'connected', 'the repair');
  assert.deepEqual(sent, [`SIGUSR1 ${a.server.pid}`]);
});

onTmux('a repair works after a restart of Rails, and after the directory of the socket was deleted', async (s) => {
  const a = await s.show('a', '0-x');
  await s.lose();
  rmSync(path.dirname(s.socketPath), { recursive: true });
  const opened = await s.another().open({ ...planOn(s), runId: 'a' });
  assert.ok(opened.kind === 'opened', JSON.stringify(opened));
  assert.deepEqual([opened.window.server, opened.window.session], [a.server, a.session]);
  assert.ok(alive(a.panePid), 'what ran there still runs');
});

onTmux('only the process that is the saved server is ever signalled', async (s) => {
  const a = await s.show('a', '0-x');
  await s.end();
  rmSync(s.socketPath);
  const bystander = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  try {
    const born = (await processWith(bystander.pid!))!.startedAt / 1000;
    const { sent, system } = watched();
    const host = s.another({ system });
    // Its PID was given out again, earlier or later than the server started, or in another boot.
    for (const server of [{ ...a.server, pid: bystander.pid!, startedAt: born - 1000 }, { ...a.server, pid: bystander.pid!, startedAt: born + 1000 }, { ...a.server, pid: bystander.pid!, startedAt: born, boot: '00000000-1111-2222-3333-444444444444' }]) {
      assert.equal((await host.probe(server)).kind, 'ended');
      assert.equal((await host.repair(server)).kind, 'ended');
      writeFileSync(s.file, JSON.stringify({ [s.socketPath]: server }));
      const opened = await host.open(planOn(s));
      assert.ok(opened.kind === 'opened', 'a saved server that is gone does not keep a new one from starting');
      assert.deepEqual(savedServer(s), opened.window.server);
      await s.end();
      rmSync(s.socketPath);
    }
    assert.deepEqual(sent, []);
    assert.ok(alive(bystander.pid!));
  } finally { bystander.kill('SIGKILL'); }
});

onTmux('what cannot be told about the last server is no reason to start another one', async (s) => {
  const a = await s.show('a', '0-x');
  await s.lose();
  const good = readFileSync(s.file, 'utf8');
  writeFileSync(s.file, '{"half');
  const unreadable = await s.another().open(planOn(s));
  assert.ok(unreadable.kind === 'unknown' && unreadable.why.includes(s.file), JSON.stringify(unreadable));
  writeFileSync(s.file, good);
  const { sent, system } = watched({ processWith: async () => { throw new Error('ps failed'); } });
  assert.equal((await s.another({ system }).open(planOn(s))).kind, 'unknown');
  const blind = await s.another({ system }).repair(a.server);
  assert.ok(blind.kind === 'disconnected' && /ps failed/.test(blind.why), JSON.stringify(blind));
  const { system: noBoot } = watched({ bootSession: async () => { throw new Error('sysctl failed'); } });
  assert.equal((await s.another({ system: noBoot }).open(planOn(s))).kind, 'unknown');
  assert.deepEqual(sent, []);
  assert.equal(existsSync(s.socketPath), false, 'nothing was started');
  // A server that answers needs no file.
  assert.equal((await s.another().repair(a.server)).kind, 'connected');
  writeFileSync(s.file, '{"half');
  assert.equal((await s.another().open(planOn(s))).kind, 'opened');
  assert.deepEqual(savedServer(s), a.server);
});

onTmux('windows opened at the same time without a server share one server, and one session per run', async (s) => {
  const opened = await Promise.all(Array.from({ length: 8 }, (_, i) => s.host.open({ ...planOn(s), runId: `r${i % 2}`, label: `${i}-x` })));
  const windows = opened.map((o) => (o.kind === 'opened' ? o.window : assert.fail(JSON.stringify(o))));
  assert.equal(new Set(windows.map((w) => w.server.pid)).size, 1);
  assert.equal(new Set(windows.map((w) => w.session)).size, 2);
  assert.equal(new Set(windows.map((w) => w.window)).size, 8);
  assert.equal((await s.another().find(s.socket, 'r1')).kind, 'found');
});

onTmux('labels, directories and arguments are only text', async (s) => {
  const canary = path.join(s.dir, 'canary');
  const nasty = `#(touch ${canary}) $(touch ${canary}) "'\`;`;
  const cwd = path.join(s.dir, 'a#(touch canary);');
  mkdirSync(cwd);
  const file = path.join(s.dir, 'args');
  // The first starts the server, the second its window, the third only another session: each has its own way to quote.
  for (const runId of ['a', 'a', 'b']) {
    const opened = await s.host.open({ socket: s.socket, runId, label: nasty, cwd, argv: ['/bin/bash', '-c', 'printf "%s\\n" "$PWD" "$@" > "$0.$$"; mv "$0.$$" "$0"', file, nasty, ';', '', 'a\tb'] });
    assert.ok(opened.kind === 'opened', JSON.stringify(opened));
    await until(() => existsSync(file), 'the arguments');
    assert.equal(readFileSync(file, 'utf8'), `${cwd}\n${nasty}\n;\n\na\tb\n`);
    rmSync(file);
    assert.ok((await s.labels(opened.window)).includes(nasty), JSON.stringify(await s.labels(opened.window)));
    assert.equal(s.tmux('display-message', '-p', '-t', opened.window.pane, '#{session_path}'), cwd, 'where the user opens more windows');
    assert.equal((await s.host.rename(opened.window, { text: `${nasty} ${runId}`, revision: 1 })).kind, 'applied');
    assert.equal(await s.nameOf(opened.window), `${nasty} ${runId}`);
  }
  await sleep(300);
  assert.equal(existsSync(canary), false);
  assert.equal(existsSync(path.join(cwd, 'canary')), false);
});

onTmux('a window whose process ended at once is kept, and takes no keys', async (s) => {
  const opened = await s.host.open({ ...planOn(s), runId: 'a' });
  assert.ok(opened.kind === 'opened');
  const { window } = opened;
  await until(() => s.tmux('display-message', '-p', '-t', window.pane, '#{pane_dead}') === '1', 'the process to end');
  assert.equal((await s.labels(window)).filter((l) => l === '0-x').length, 1);
  assert.equal((await s.host.sendExit(window)).kind, 'not-sent');
});

onTmux('/exit arrives even while someone looks at the scrollback', async (s) => {
  const a = await s.show('a', '0-x');
  s.tmux('copy-mode', '-t', a.pane);
  assert.equal(s.tmux('display-message', '-p', '-t', a.pane, '#{pane_in_mode}'), '1', 'control');
  assert.deepEqual(await s.host.sendExit(a), { kind: 'sent' });
  await until(async () => (await s.typed(a)).length > 0, 'the keys');
  assert.deepEqual(await s.typed(a), ['/exit']);
});

onTmux('a session that an older Rails made is found by its name and stays found after a rename', async (s) => {
  s.tmux('new-session', '-d', '-s', 'wf-old', ...reader(path.join(s.dir, 'x')));
  const found = await s.host.find(s.socket, 'old');
  assert.ok(found.kind === 'found', JSON.stringify(found));
  await s.host.rename(found.terminal, { text: 'wf-another', revision: 1 });
  assert.deepEqual(await s.host.find(s.socket, 'old'), found);
  assert.deepEqual(await s.host.find(s.socket, 'another'), { kind: 'missing' }, 'a name alone does not make it the session of another run');
});

onTmux('a list that fails says nothing about what is on it', async (s) => {
  const a = await s.show('a', '0-x');
  const bin = path.join(s.dir, 'tmux-without-lists');
  writeFileSync(bin, '#!/bin/bash\n[[ "$*" == *list-* ]] && { echo "no memory" >&2; exit 1; }\nexec tmux "$@"\n', { mode: 0o755 });
  const host = s.another({ tmux: { bin, flags: ['-f', '/dev/null'], env: s.env } });
  assert.deepEqual(await host.probe(a.server), { kind: 'connected' }, 'control');
  assert.deepEqual(await host.find(s.socket, 'a'), { kind: 'unknown', why: 'no memory' });
  assert.deepEqual(await host.locate(s.socket, { id: a.pane, pid: a.panePid }), { kind: 'unknown', why: 'no memory' });
  assert.deepEqual(await host.rename({ ...a, session: '$99' }, { text: 'x', revision: 1 }), { kind: 'failed', why: 'no memory' });
});

onTmux('the attach command names this server and session', async (s) => {
  const a = await s.show('a', '0-x');
  assert.equal(s.host.attachCommand(a), `tmux -S ${s.socketPath} attach -t '${a.session}'`);
  assert.equal(s.host.attachCommand({ server: { ...a.server, path: "/a b/'c" }, session: '$1' }), `tmux -S '/a b/'\\''c' attach -t '$1'`);
});

onTmux('tmux that cannot be run is a refusal. A server that cannot be started now is not', async (s) => {
  assert.equal((await s.another({ tmux: { bin: '/no/such/tmux' } }).open(planOn(s))).kind, 'refused');
  const notADirectory = path.join(s.dir, 'file');
  writeFileSync(notADirectory, '');
  assert.equal((await s.another({ tmux: { env: { ...s.env, TMUX_TMPDIR: notADirectory } } }).open(planOn(s))).kind, 'unknown');
  for (const wrong of [{ socket: 'a b' }, { runId: 'a:b' }]) assert.equal((await s.host.open({ ...planOn(s), ...wrong })).kind, 'unknown');
  assert.equal(existsSync(s.file), false);
});
