// The terminal host on real tmux servers, each on a private socket. Only servers and processes started here are signalled.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TerminalServer } from '../interfaces';
import { openFor, terminalHostContract, until } from '../testing/contracts';
import { privateTmux, reader, type PrivateTmux } from '../testing/privateTmux';
import { bootSession, listProcesses, processWith, signal } from '../workload/processes.mjs';
import type { TerminalSystem } from './host';
import { hasSocketAt } from './serverProcess';
import { createTmux } from './tmux';

terminalHostContract('real tmux', privateTmux);

const onTmux = (what: string, run: (s: PrivateTmux) => Promise<void>) => void test(what, { timeout: 60_000 }, async (t) => {
  const s = await privateTmux();
  t.after(() => s.close()); // also when it timed out
  await run(s);
});
/** The real system, with a list of the signals that were sent. */
function watched(changed: Partial<TerminalSystem> = {}) {
  const sent: string[] = [];
  return { sent, system: { bootSession, processWith, hasSocketAt, signal: (pid: number, name: NodeJS.Signals) => { sent.push(`${name} ${pid}`); return signal(pid, name); }, ...changed } };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const savedServer = (s: PrivateTmux) => (JSON.parse(readFileSync(s.file, 'utf8')) as Record<string, TerminalServer>)[s.socketPath];
const planOn = (s: PrivateTmux) => ({ socket: s.socket, runId: 'b', label: '0-x', cwd: s.dir, argv: ['/usr/bin/true'] });

onTmux('a server without any session runs the next step (S2-1)', async (s) => {
  const a = await s.show('a', '0-x');
  s.tmux('set-option', '-s', 'exit-empty', 'off');
  s.tmux('kill-session', '-t', a.session);
  assert.equal(s.tmux('list-sessions'), '');
  assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'a' }), { kind: 'missing' });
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
      ensureSession: () => host.ensureSession({ ...planOn(s), repairRefusal: () => undefined }), open: () => host.open({ ...planOn(s), terminal: a }), find: () => host.find({ socket: s.socket, runId: 'a' }), locate: () => host.locate(a.server, { id: a.pane, pid: a.panePid }), probe: () => host.probe(a.server),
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
    await Promise.all(Array.from({ length: 8 }, () => timed('ensureSession', calls.ensureSession)));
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
  const opened = await openFor(s.host, planOn(s));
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
    assert.equal((await openFor(host, planOn(s))).kind, 'unknown');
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
  const opened = await openFor(s.another(), { ...planOn(s), runId: 'a' });
  assert.ok(opened.kind === 'opened', JSON.stringify(opened));
  assert.deepEqual([opened.window.server, opened.window.session], [a.server, a.session]);
  assert.ok(alive(a.panePid), 'what ran there still runs');
});

for (const name of ['é ünï "x"', `,}#{pid}#[a{b%H'`, '#(touch canary);']) onTmux(`a socket below a directory with any name is known and repaired: ${name}`, async (s) => {
  const home = path.join(s.dir, name);
  mkdirSync(home);
  const host = s.another({ tmux: { flags: ['-f', '/dev/null'], env: { ...s.env, TMUX_TMPDIR: home } } });
  const opened = await openFor(host, planOn(s));
  assert.ok(opened.kind === 'opened', JSON.stringify(opened));
  const { server } = opened.window;
  try {
    assert.ok(server.path.includes(home) && existsSync(server.path), server.path);
    rmSync(server.path);
    assert.deepEqual(await host.repair(server), { kind: 'connected' });
    assert.deepEqual([path.join(s.dir, 'canary'), 'canary'].filter((f) => existsSync(f)), []);
  } finally { process.kill(server.pid, 'SIGKILL'); }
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
      const opened = await openFor(host, planOn(s));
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
  const unreadable = await openFor(s.another(), planOn(s));
  assert.ok(unreadable.kind === 'unknown' && unreadable.why.includes(s.file), JSON.stringify(unreadable));
  writeFileSync(s.file, good);
  const { sent, system } = watched({ processWith: async () => { throw new Error('ps failed'); } });
  assert.equal((await openFor(s.another({ system }), planOn(s))).kind, 'unknown');
  const blind = await s.another({ system }).repair(a.server);
  assert.ok(blind.kind === 'disconnected' && /ps failed/.test(blind.why), JSON.stringify(blind));
  const { system: noBoot } = watched({ bootSession: async () => { throw new Error('sysctl failed'); } });
  assert.equal((await openFor(s.another({ system: noBoot }), planOn(s))).kind, 'unknown');
  assert.deepEqual(sent, []);
  assert.equal(existsSync(s.socketPath), false, 'nothing was started');
  assert.equal((await s.another().repair(a.server)).kind, 'connected');
  // That a server answers does not make it the one that the file was about. One that this host knows needs no file.
  writeFileSync(s.file, '{"half');
  const answers = await openFor(s.another(), planOn(s));
  assert.ok(answers.kind === 'unknown' && answers.why.includes(`delete that file`), JSON.stringify(answers));
  assert.equal((await openFor(s.host, planOn(s))).kind, 'opened');
  rmSync(s.file);
  assert.equal((await openFor(s.another(), planOn(s))).kind, 'opened');
  assert.deepEqual(savedServer(s), a.server);
});

onTmux('windows opened at the same time without a server share one server, and one session per run', async (s) => {
  const opened = await Promise.all(Array.from({ length: 8 }, (_, i) => openFor(s.host, { ...planOn(s), runId: `r${i % 2}`, label: `${i}-x` })));
  const windows = opened.map((o) => (o.kind === 'opened' ? o.window : assert.fail(JSON.stringify(o))));
  assert.equal(new Set(windows.map((w) => w.server.pid)).size, 1);
  assert.equal(new Set(windows.map((w) => w.session)).size, 2);
  assert.equal(new Set(windows.map((w) => w.window)).size, 8);
  assert.equal((await s.names()).length, 2, 'and none that nobody uses');
  assert.equal((await s.another().find({ socket: s.socket, runId: 'r1' })).kind, 'found');
});

onTmux('labels, directories and arguments are only text', async (s) => {
  const canary = path.join(s.dir, 'canary');
  const nasty = `#(touch ${canary}) $(touch ${canary}) "'\`;`;
  const cwd = path.join(s.dir, 'a#(touch canary);');
  mkdirSync(cwd);
  const file = path.join(s.dir, 'args');
  // The first starts the server, the second its window, the third only another session: each has its own way to quote.
  for (const runId of ['a', 'a', 'b']) {
    const opened = await openFor(s.host, { socket: s.socket, runId, label: nasty, cwd, argv: ['/bin/bash', '-c', 'printf "%s\\n" "$PWD" "$@" > "$0.$$"; mv "$0.$$" "$0"', file, nasty, ';', '', 'a\tb'] });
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
  const opened = await openFor(s.host, { ...planOn(s), runId: 'a' });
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
  const found = await s.host.find({ socket: s.socket, runId: 'old' });
  assert.ok(found.kind === 'found', JSON.stringify(found));
  await s.host.rename(found.terminal, { text: 'wf-another', revision: 1 });
  assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'old' }), found);
  assert.deepEqual(await s.host.find({ socket: s.socket, runId: 'another' }), { kind: 'missing' }, 'a name alone does not make it the session of another run');
});

onTmux('a list that fails says nothing about what is on it', async (s) => {
  const a = await s.show('a', '0-x');
  const bin = path.join(s.dir, 'tmux-without-lists');
  writeFileSync(bin, '#!/bin/bash\n[[ "$*" == *list-* ]] && { echo "no memory" >&2; exit 1; }\nexec tmux "$@"\n', { mode: 0o755 });
  const host = s.another({ tmux: { bin, flags: ['-f', '/dev/null'], env: s.env } });
  assert.deepEqual(await host.probe(a.server), { kind: 'connected' }, 'control');
  assert.deepEqual(await host.find({ socket: s.socket, runId: 'a' }), { kind: 'unknown', why: 'no memory' });
  assert.deepEqual(await host.locate(a.server, { id: a.pane, pid: a.panePid }), { kind: 'unknown', why: 'no memory' });
  assert.deepEqual(await host.rename({ ...a, session: '$99' }, { text: 'x', revision: 1 }), { kind: 'failed', why: 'no memory' });
});

onTmux('a process with the PID and start time of the server, but not its socket, is never signalled', async (s) => {
  const a = await s.show('a', '0-x');
  await s.end();
  rmSync(s.socketPath);
  const bystander = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  try {
    const { startedAt } = (await processWith(bystander.pid!))!;
    for (const changed of [{}, { hasSocketAt: async () => { throw new Error('lsof failed'); } }]) {
      const { sent, system } = watched(changed);
      const host = s.another({ system });
      for (const lead of [0, 1, 2]) {
        const server = { ...a.server, pid: bystander.pid!, startedAt: startedAt / 1000 + lead };
        for (const access of [await host.probe(server), await host.repair(server)]) {
          assert.ok(access.kind === 'disconnected' && !access.repairable && access.why.includes(String(bystander.pid)), JSON.stringify(access));
        }
        writeFileSync(s.file, JSON.stringify({ [s.socketPath]: server }));
        assert.equal((await openFor(host, planOn(s))).kind, 'unknown');
        assert.deepEqual(savedServer(s), server);
      }
      // Another server there is not taken either, and nobody is told to kill a process that may be a stranger.
      s.tmux('new-session', '-d', '-s', 'other');
      const { pid, startedAt: from } = { pid: bystander.pid!, startedAt: startedAt / 1000 };
      const taken = await host.probe({ ...a.server, pid, startedAt: from });
      assert.ok(taken.kind === 'replaced' && taken.why.includes(s.file) && !/kill/.test(taken.why), JSON.stringify(taken));
      assert.equal((await openFor(host, planOn(s))).kind, 'unknown');
      await s.end();
      rmSync(s.socketPath);
      assert.deepEqual(sent, []);
    }
    assert.equal(existsSync(s.socketPath), false);
    assert.ok(alive(bystander.pid!));
  } finally { bystander.kill('SIGKILL'); }
});

onTmux('the server of a run stays the one it was bound to, after a restart and without the list of servers', async (s) => {
  const a = await s.show('a', '0-x'), bound = a.server;
  await s.replace('wf-a');
  const look = () => s.tmux('list-panes', '-a', '-F', '#{session_id} #{session_name} [#{@rails_run}] #{window_name} #{pane_id}');
  const before = look();
  const refused = async (what: string, result: Promise<{ kind: string; why?: string }>) => {
    const { kind, why } = await result;
    assert.ok(['unknown', 'not-sent', 'failed', 'replaced'].includes(kind) && why, `${what}: ${kind}`);
  };
  const everything = async (host = s.another()) => {
    await refused('ensureSession', host.ensureSession({ ...planOn(s), runId: 'a', bound, repairRefusal: () => 'not for this run' }));
    await refused('open', host.open({ ...planOn(s), terminal: a }));
    await refused('find', host.find({ socket: s.socket, runId: 'a', bound }));
    await refused('locate', host.locate(bound, { id: a.pane, pid: a.panePid }));
    await refused('sendExit', host.sendExit(a));
    await refused('rename', host.rename(a, { text: 'stolen', revision: 1 }));
    await refused('repair', host.repair(bound));
    assert.equal(look(), before);
  };
  await everything();
  for (const runId of ['a', 'b']) await refused('another run', s.another().find({ socket: s.socket, runId }));
  assert.deepEqual(savedServer(s), a.server);
  assert.equal(look(), before);

  // Without the list, a run that was never shown takes what listens there for its server, as after an upgrade. It does not speak for run a.
  rmSync(s.file);
  assert.deepEqual(await s.another().find({ socket: s.socket, runId: 'b' }), { kind: 'missing' });
  assert.equal(savedServer(s).pid, s.serverPid());
  await everything();

  await s.endReplaced();
  const next = await s.another().ensureSession({ ...planOn(s), runId: 'a', bound, repairRefusal: () => 'not for this run' });
  assert.ok(next.kind === 'ready' && next.terminal.server.pid === s.serverPid(), JSON.stringify(next));
  assert.equal(await s.nameOf(next.terminal), `wf-a ${next.terminal.session}`, 'not the one that only has its name');
});

for (const made of ['alias', 'moved'] as const) {
  onTmux(`a server that was made elsewhere leaves the list as it is, is left alone, and once its owner takes it away the original is used again (${made})`, async (s) => {
    const a = await s.show('a', '0-x'), list = readFileSync(s.file, 'utf8');
    await s.replace('wf-b', made);
    const other = s.serverPid(), look = () => s.tmux('list-panes', '-a', '-F', '#{pid} #{socket_path} #{session_name} [#{@rails_run}] #{window_name} #{pane_id}');
    const before = look();
    if (made === 'alias') assert.equal(statSync(before.split(' ')[1], { bigint: true }).ino, statSync(s.socketPath, { bigint: true }).ino, 'control: one file with two spellings');
    for (const host of [s.host, s.another()]) {
      for (const runId of ['a', 'b']) {
        assert.equal((await host.find({ socket: s.socket, runId })).kind, 'unknown');
        assert.equal((await openFor(host, { ...planOn(s), runId })).kind, 'unknown');
      }
    }
    const refused = await openFor(s.another(), planOn(s));
    assert.ok(refused.kind === 'unknown', JSON.stringify(refused));
    assert.match(refused.why, new RegExp(`process ${other}, which was made at `));
    assert.match(refused.why, /leave it alone\. Rails opens nothing there, and can use this path again once whoever runs that server takes it away/);
    // Whether Rails tries again, and whether Cancel is there, is for the launch or the run to say (recovery-guidance).
    assert.doesNotMatch(refused.why, /tries again|Cancel/);
    assert.doesNotMatch(refused.why, /kill|delete|remove|rm /, 'nothing to do to the other server or its socket');
    assert.deepEqual([look(), readFileSync(s.file, 'utf8')], [before, list]);
    assert.ok(alive(a.server.pid) && alive(a.panePid));

    // Whoever runs the other server takes it away from this path; nothing is ended. Rails then makes its own server listen again.
    const away = made === 'moved' ? `${s.socketPath}-elsewhere` : `${s.socketPath}-away`;
    renameSync(s.socketPath, away);
    const back = await openFor(s.another(), planOn(s));
    assert.ok(back.kind === 'opened', JSON.stringify(back));
    assert.deepEqual([back.window.server, readFileSync(s.file, 'utf8')], [a.server, list]);
    assert.ok(alive(a.panePid));
    const theirs = spawnSync('tmux', ['-f', '/dev/null', '-N', '-S', away, 'list-panes', '-a', '-F', '#{pid} #{socket_path} #{session_name} [#{@rails_run}] #{window_name} #{pane_id}'], { encoding: 'utf8', env: s.env, timeout: 5000 });
    assert.deepEqual([theirs.stdout.trim(), alive(other)], [before, true], 'the other server and its panes are as they were');
  });

  onTmux(`a server that was made elsewhere is not used when Rails knows of no other one (${made})`, async (s) => {
    await s.show('a', '0-x');
    await s.replace('wf-b', made);
    rmSync(s.file);
    assert.equal((await s.another().find({ socket: s.socket, runId: 'b' })).kind, 'unknown');
    assert.equal((await openFor(s.another(), planOn(s))).kind, 'unknown');
    assert.equal(existsSync(s.file), false);
  });
}

onTmux('Rails expects a socket where tmux looks for it, whatever TMUX_TMPDIR is', async (s) => {
  const real = path.join(s.dir, 'Réal'), link = path.join(s.dir, 'link'), file = path.join(s.dir, 'file'), name = `rails-none-${process.pid}-${Date.now()}`;
  mkdirSync(real);
  symlinkSync(real, link);
  writeFileSync(file, '');
  // Without a directory tmux takes /tmp. Nothing listens at this name there, and nothing is started.
  for (const TMUX_TMPDIR of [s.dir, real, real.toLowerCase(), `${real}/`, `${real}/../link`, link, path.relative(process.cwd(), real), path.join(s.dir, 'missing'), '/tmp:/usr', '~', '', undefined]) {
    const env = { ...s.env, TMUX_TMPDIR };
    const { stderr } = spawnSync('tmux', ['-f', '/dev/null', '-u', '-N', '-L', name, 'list-sessions'], { encoding: 'utf8', env });
    const expected = /^error connecting to (.+) \(No such file or directory\)$/m.exec(stderr)?.[1];
    assert.ok(expected, stderr);
    assert.equal(await createTmux({ env }).socketPath(name), expected, TMUX_TMPDIR);
  }
  assert.match(await createTmux({ env: { ...s.env, TMUX_TMPDIR: file } }).socketPath(name), /\/file\/tmux-\d+\//, 'where tmux fails, too');
});

onTmux('the attach command attaches to this session of this server or to nothing, however late it is used', async (s) => {
  const viewer = await privateTmux(); // another terminal, whose windows are the user's shells
  try {
    const a = await s.show('a', '0-x');
    const command = s.host.attachCommand(a);
    /** The clients that the command made, and what it said. */
    const attach = async (text: string, shell = '/bin/sh') => {
      const opened = await openFor(viewer.host, { socket: viewer.socket, runId: 'u', label: 'shell', cwd: s.dir, argv: ['/usr/bin/env', '-u', 'TMUX', `TMUX_TMPDIR=${s.dir}`, shell, '-c', `${text}; echo finished; sleep 60`] });
      assert.ok(opened.kind === 'opened', JSON.stringify(opened));
      const { pane } = opened.window;
      let clients = '', said = '';
      const over = () => (said = viewer.tmux('capture-pane', '-p', '-t', pane)).includes('finished');
      await until(() => (clients = s.tmux('list-clients', '-F', '#{pid} #{session_id}')) !== '' || over(), 'the command to attach or end');
      if (clients) s.tmux('detach-client', '-s', clients.split(' ')[1]);
      await until(over, 'the command to end');
      return { clients, said };
    };
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) assert.equal((await attach(command, shell)).clients, `${a.server.pid} ${a.session}`, shell);
    await s.host.rename(a, { text: 'renamed', revision: 1 });
    assert.equal((await attach(command)).clients, `${a.server.pid} ${a.session}`, 'after a rename');

    const gone = async (what: string, terminal: typeof a) => {
      const { clients, said } = await attach(s.host.attachCommand(terminal));
      assert.equal(clients, '', what);
      assert.match(said, /This terminal is gone|can't find session/, what);
    };
    await gone('another boot', { ...a, server: { ...a.server, boot: '00000000-1111-2222-3333-444444444444' } });
    await gone('another start', { ...a, server: { ...a.server, startedAt: a.server.startedAt + 1 } });
    await gone('another session', { ...a, session: '$99' });

    await s.replace('wf-a');
    assert.ok(s.tmux('list-sessions', '-F', '#{session_id}').includes(a.session), 'control: the replacement has a session with this id');
    assert.equal((await attach(`tmux -S ${s.socketPath} attach -t '${a.session}'`)).clients, `${s.serverPid()} ${a.session}`, 'control: without a check it would attach there');
    const late = await attach(command);
    assert.equal(late.clients, '');
    assert.match(late.said, /This terminal is gone/);
  } finally { await viewer.close(); }
});

onTmux('the attach command quotes the path', async (s) => {
  const server = { path: "/a b/'c", boot: 'B', pid: 1, startedAt: 2 };
  assert.ok(s.host.attachCommand({ server, session: '$1' }).startsWith("tmux -N -S '/a b/'\\''c' if-shell "));
});

onTmux('synchronized panes are noticed on the pane itself, whoever set it', async (s) => {
  const a = await s.show('a', '0-x'), beside = await s.split(a);
  s.tmux('set-option', '-g', '-w', 'synchronize-panes', 'on');
  assert.equal((await s.host.sendExit(a)).kind, 'not-sent', 'for all windows');
  s.tmux('set-option', '-p', '-t', a.pane, 'synchronize-panes', 'off');
  assert.deepEqual(await s.host.sendExit(a), { kind: 'sent' }, 'only the other pane shares what it gets');
  await until(async () => (await s.typed(a)).length > 0, 'the keys');
  await sleep(200);
  assert.deepEqual([await s.typed(a), await beside!.typed()], [['/exit'], []]);
});

onTmux('tmux that cannot be run is a refusal. A server that cannot be started now is not', async (s) => {
  assert.equal((await openFor(s.another({ tmux: { bin: '/no/such/tmux' } }), planOn(s))).kind, 'refused');
  const notADirectory = path.join(s.dir, 'file');
  writeFileSync(notADirectory, '');
  assert.equal((await openFor(s.another({ tmux: { env: { ...s.env, TMUX_TMPDIR: notADirectory } } }), planOn(s))).kind, 'unknown');
  for (const wrong of [{ socket: 'a b' }, { runId: 'a:b' }]) assert.equal((await openFor(s.host, { ...planOn(s), ...wrong })).kind, 'unknown');
  assert.equal(existsSync(s.file), false);
});

onTmux('a different listener answering the bound session lookup is reported even after a good probe', async (s) => {
  const { server } = await s.show('a', 'first');
  const socket = s.socketPath;
  const bin = path.join(s.dir, 'swap-on-list');
  writeFileSync(bin, `#!/bin/bash
if [[ "$*" == *list-sessions* ]]; then
  mv "${socket}" "${socket}.away" && mv "${socket}.foreign" "${socket}" || exit 1
fi
exec tmux "$@"
`, { mode: 0o755 });
  const swap = s.another({ tmux: { bin, flags: ['-f', '/dev/null'], env: s.env } });
  const move = (from: string, to: string) => renameSync(socket + from, socket + to);
  move('', '.away');
  s.tmux('new-session', '-d', '-s', 'foreign', ...reader(path.join(s.dir, 'stray')));
  const other = s.serverPid();
  move('', '.foreign');
  move('.away', '');
  assert.equal(s.serverPid(), server.pid);
  const answer = await swap.ensureSession({ ...planOn(s), runId: 'a', bound: server, repairRefusal: () => undefined });
  assert.deepEqual([s.serverPid(), await s.names()], [other, ['foreign']]);
  assert.equal(answer.kind, 'replaced');
});
