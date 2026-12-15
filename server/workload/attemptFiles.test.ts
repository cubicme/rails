// The attempt supervisor and Rails' view of it, with real processes. Every "did it run" and "does it
// live" comes from the work itself (`starts`) and a direct signal 0, never from the code under test.
// Only processes started here are signalled.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Observation } from '../../shared/attempt';
import { attemptDir, createAttemptFiles, type AttemptRef, type ProcessLookups } from './attemptFiles';
import * as macProcesses from './processes.mjs';

const SUPERVISOR = fileURLToPath(new URL('../../bin/attempt-supervisor.mjs', import.meta.url));
// A space and an accent: these paths are searched for in process listings.
const root = mkdtempSync(path.join(os.tmpdir(), 'rails attempt é-'));
const groups = new Set<number>();
after(() => {
  for (const pid of groups) try { process.kill(-pid, 'SIGKILL'); } catch { /* ended */ }
  rmSync(root, { recursive: true, force: true });
});

/** A supervisor that never ends must fail its test, not hang the suite. */
const test = (name: string, run: () => Promise<void>) => void nodeTest(name, { timeout: 30_000 }, run);

const files = createAttemptFiles();
const withLookups = (changed: Partial<ProcessLookups>) => createAttemptFiles({ ...macProcesses, ...changed });

/** Runs until `$D/end` exists, then exits 7. Everything started here ends within a minute or two, even if this suite is killed. */
const LOOP = 'echo $$ >> "$D/starts"; for ((n = 0; n < 1200; n++)); do [ -e "$D/end" ] && exit 7; sleep .05; done; exit 98';

let count = 0;
class Attempt implements AttemptRef {
  readonly stepDir = path.join(root, String(count++));
  readonly attemptId = 'a1';
  readonly dir = attemptDir(this);
  at(name: string) { return path.join(this.dir, name); }
  starts(): number[] { return existsSync(this.at('starts')) ? readFileSync(this.at('starts'), 'utf8').trim().split('\n').map(Number) : []; }
  async started(): Promise<number> { await until(() => this.starts().length > 0, 'the work to start'); return this.starts()[0]; }
  finish() { writeFileSync(this.at('end'), ''); }
  launch(opts: { env?: Record<string, string>; preload?: string } = {}) {
    const args = opts.preload === undefined ? [] : ['--import', `data:text/javascript,${encodeURIComponent(opts.preload)}`];
    const env = { ...process.env, ...opts.env };
    delete env.TMUX_PANE;
    const child = spawn(process.execPath, [...args, SUPERVISOR, this.dir, this.attemptId], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, ...opts.env },
    });
    return tracked(child);
  }
}

function tracked(child: ChildProcess) {
  groups.add(child.pid!);
  let output = '';
  child.stdout?.on('data', (chunk) => { output += String(chunk); });
  const done = new Promise<number | string>((resolve) => child.once('exit', (code, signal) => { resolve(code ?? signal!); }));
  return { pid: child.pid!, done, output: () => output };
}

async function attempt(script: string): Promise<Attempt> {
  const made = new Attempt();
  mkdirSync(made.stepDir);
  // What the engine exports for every step.
  await files.prepare(made, `#!/bin/bash\nexport WF_STEP_DIR='${made.stepDir}'\n${script.replaceAll('$D', made.dir)}\n`);
  return made;
}

async function until(check: () => unknown, what: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid: number) => { try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ } };
async function childrenOf(pid: number) { return (await macProcesses.listProcesses()).filter((p) => p.ppid === pid).map((p) => p.pid); }

function assertTimes(found: Observation, from: number) {
  assert.ok('claimedAt' in found, JSON.stringify(found));
  const claimed = Date.parse(found.claimedAt);
  assert.ok(claimed >= from && claimed <= Date.now());
  if ('at' in found) assert.ok(Date.parse(found.at) >= claimed && Date.parse(found.at) <= Date.now());
}
/** What was seen without its times, which assertTimes checks. */
function facts(found: Observation) {
  const { claimedAt: _c, at: _a, ...rest } = found as Observation & { claimedAt?: string; at?: string };
  return rest;
}
const RELEASED = { kind: 'dead', evidence: 'released' };

// Faults inside the supervisor, as a module loaded before it.
const FAULT = (code: string) => `
  import fs from 'node:fs'; import fsp from 'node:fs/promises'; import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
  const fail = code => Object.assign(new Error(code + ': injected'), { code });
  ${code}
  syncBuiltinESMExports();`;
const DIE_BEFORE_WORK = FAULT(`cp.spawn = () => process.kill(process.pid, 'SIGKILL');`);
const DIE_BEFORE_RESULT = FAULT(`const rename = fsp.rename; fsp.rename = (a, b) => b.endsWith('completion.json') ? process.kill(process.pid, 'SIGKILL') : rename(a, b);`);
const NO_LINKS = FAULT(`fsp.link = async () => { throw fail('ENOTSUP'); };`);
const LOCKS_FAIL = FAULT(`const open = fs.openSync; fs.openSync = (f, flags, mode) => { if (String(f).endsWith('.lock')) throw fail('ENOTSUP'); return open(f, flags, mode); };`);
const LOCKS_IGNORED = FAULT(`const open = fs.openSync; fs.openSync = (f, flags, mode) => open(f, typeof flags === 'number' ? flags & ~0x30 : flags, mode);`);
const CANNOT_SPAWN = FAULT(`const spawn = cp.spawn; cp.spawn = (f, ...rest) => spawn('/no/such/shell', ...rest);`);

test('a healthy attempt: unclaimed, alive, then its real exit', async () => {
  const from = Date.now();
  const a = await attempt(LOOP);
  assert.deepEqual(await files.observe(a), { kind: 'unclaimed' });
  const p = a.launch({ env: { TMUX_PANE: '%12' } });
  await a.started();
  const running = await files.observe(a);
  assertTimes(running, from);
  assert.deepEqual(facts(running), { kind: 'alive', orphaned: false, pane: '%12' });
  a.finish();
  assert.equal(await p.done, 7);
  const ended = await files.observe(a);
  assertTimes(ended, from);
  assert.deepEqual(facts(ended), { kind: 'completed', code: 7, stopped: false });
});

test('a real exit 137 keeps its code', async () => {
  const a = await attempt('exit 137');
  await a.launch().done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, stopped: false });
});

test('20 launches of one attempt start its work once, also after it ended', async () => {
  const a = await attempt(LOOP);
  const all = Array.from({ length: 20 }, () => a.launch());
  await a.started();
  await sleep(1500);
  assert.equal(a.starts().length, 1);
  a.finish();
  assert.deepEqual((await Promise.all(all.map((p) => p.done))).sort(), [7, ...Array<number>(19).fill(75)]);
  assert.equal(await a.launch().done, 75);
  assert.equal(a.starts().length, 1);
});

test('withdrawing races starting: exactly one of them happens', async () => {
  let withdrawn = 0;
  // Each side that wins gives the other more time, so most races are close, however slow the machine is.
  let delay = 4;
  for (let i = 0; i < 40; i++) {
    const a = await attempt('echo $$ >> "$D/starts"');
    const p = a.launch();
    while (!existsSync(a.at('supervisor.lock'))) await sleep(1);
    await sleep(delay);
    const found = await files.revoke(a, 'cancelled');
    await p.done;
    const won = found.kind === 'never-started';
    if (won) withdrawn++;
    delay = won ? delay * 1.5 + 1 : delay / 1.5;
    assert.equal(a.starts().length, won ? 0 : 1);
    assert.ok(won || found.kind === 'alive' || found.kind === 'completed', `a claim that came first is what it finds: ${JSON.stringify(found)}`);
  }
  assert.ok(withdrawn > 0 && withdrawn < 40, `both sides must win sometimes, withdrawn ${withdrawn} of 40`);
});

test('a launch that arrives after the withdrawal starts nothing', async () => {
  const a = await attempt(LOOP);
  assert.deepEqual(await files.revoke(a, 'cancelled'), { kind: 'never-started', why: 'cancelled' });
  assert.equal(await a.launch().done, 75);
  assert.deepEqual(a.starts(), []);
  assert.deepEqual(await files.revoke(a, 'again'), { kind: 'never-started', why: 'cancelled' }, 'the first decision stands');
});

test('a supervisor that dies between claim and work is a loss, and the attempt can never start again', async () => {
  const a = await attempt(LOOP);
  assert.equal(await a.launch({ preload: DIE_BEFORE_WORK }).done, 'SIGKILL');
  assert.deepEqual(facts(await files.observe(a)), RELEASED);
  assert.equal(await a.launch().done, 75);
  assert.deepEqual(a.starts(), []);
  assert.deepEqual(facts(await files.revoke(a, 'late')), RELEASED, 'it is too late to withdraw it');
});

test('a supervisor that dies before it records the result is a loss without a code', async () => {
  const from = Date.now();
  const a = await attempt(LOOP);
  const p = a.launch({ preload: DIE_BEFORE_RESULT });
  await a.started();
  a.finish();
  assert.equal(await p.done, 'SIGKILL');
  const found = await files.observe(a);
  assertTimes(found, from);
  assert.deepEqual(facts(found), RELEASED);
});

test('a killed supervisor leaves its command visible until that is gone too', async () => {
  const a = await attempt(`trap '' HUP TERM; ${LOOP}`);
  const bystander = tracked(spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }));
  // Reads the lock file, as a backup or a search does.
  const reader = tracked(spawn('/bin/bash', ['-c', 'until exec 9< "$0"; do sleep .05; done 2> /dev/null; echo > "$0.read"; sleep 60; :', a.at('tree.lock')], { detached: true, stdio: 'ignore' }));
  const p = a.launch();
  const worker = await a.started();
  await until(() => existsSync(a.at('tree.lock.read')), 'the reader');
  kill(p.pid);
  await p.done;
  await sleep(100);
  assert.equal(alive(worker), true);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: true });

  const rebooted = withLookups({ bootSession: async () => 'another boot' });
  assert.deepEqual(facts(await rebooted.observe(a)), { kind: 'dead', evidence: 'reboot' });
  assert.deepEqual(facts(await rebooted.forceStop(a)), { kind: 'dead', evidence: 'reboot' });
  assert.equal(alive(worker), true, 'PIDs of another boot are never signalled');

  await files.requestStop(a);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: true }, 'asking a dead supervisor changes nothing');
  assert.deepEqual(facts(await files.forceStop(a)), RELEASED);
  assert.equal(alive(worker), false);
  assert.equal(alive(bystander.pid), true);
  assert.equal(alive(reader.pid), true);
});

for (const [signal, code] of [['SIGHUP', 129], ['SIGTERM', 143]] as const) {
  test(`${signal} to the supervisor reaches the command, and the result says so`, async () => {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    process.kill(p.pid, signal);
    assert.equal(await p.done, code);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code, signal, stopped: false });
    assert.equal(alive(worker), false);
  });
}

test('a command that ignores a closed window keeps running and can be stopped', async () => {
  const a = await attempt(`trap '' HUP; ${LOOP}`);
  const p = a.launch();
  const worker = await a.started();
  process.kill(p.pid, 'SIGHUP');
  await sleep(150);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false });
  await files.requestStop(a);
  await files.requestStop(a);
  await p.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 143, signal: 'SIGTERM', stopped: true });
  assert.equal(alive(worker), false);
});

test('a stop ends a tree that ignores TERM, and a detached tool that hides its environment', async () => {
  const a = await attempt(`trap '' TERM HUP; (trap '' TERM HUP; echo $BASHPID; sh -c 'echo $PPID' > "$D/inner"; for n in {1..600}; do sleep .1; done) &
"${process.execPath}" -e 'require("child_process").spawn("/bin/zsh",["-c","trap \\"\\" TERM HUP; echo $$ > \\"$D/tool\\"; for n in {1..600}; do /bin/sleep .1; done"],{stdio:"ignore",detached:true}); setTimeout(()=>{},60000)' &
${LOOP}`);
  const p = a.launch();
  await a.started();
  await until(() => existsSync(a.at('tool')) && readFileSync(a.at('tool'), 'utf8') && existsSync(a.at('inner')) && readFileSync(a.at('inner'), 'utf8'), 'the whole tree');
  const pids = [a.starts()[0], Number(readFileSync(a.at('tool'), 'utf8')), Number(readFileSync(a.at('inner'), 'utf8'))];
  groups.add(pids[1]);
  assert.deepEqual(pids.map(alive), [true, true, true]);
  await files.requestStop(a);
  await p.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
  assert.deepEqual(pids.map(alive), [false, false, false]);
});

test('a command is asked to end once, and an exit 0 it answers with is not its own', async () => {
  const a = await attempt(`exec "${process.execPath}" "$D/polite.cjs"`);
  writeFileSync(a.at('polite.cjs'), `const fs = require('fs');
    process.on('SIGHUP', () => {});
    process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(a.at('asked'))}, 'x'); setTimeout(() => process.exit(0), 600); });
    setTimeout(() => {}, 60_000);
    fs.appendFileSync(${JSON.stringify(a.at('starts'))}, process.pid + '\\n');`);
  const p = a.launch();
  await a.started();
  await files.requestStop(a);
  await p.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 0, stopped: true });
  assert.equal(readFileSync(a.at('asked'), 'utf8'), 'x');
});

test('a command that ends by itself while its stop is prepared was not stopped', async () => {
  // It ends only once the supervisor lists processes for the stop, so the stop was seen first.
  const a = await attempt('echo $$ >> "$D/starts"; until /usr/bin/pgrep -x -P $PPID ps > /dev/null || [ $SECONDS -gt 60 ]; do :; done; touch "$D/seen"; exit 0');
  const p = a.launch();
  await a.started();
  await files.requestStop(a);
  assert.equal(await p.done, 0);
  assert.equal(existsSync(a.at('seen')), true);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 0, stopped: false });
});

test('a lock file that is replaced or missing never confirms an end', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  const worker = await a.started();
  renameSync(a.at('tree.lock'), a.at('moved'));
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false }, 'the process list still shows it');
  writeFileSync(a.at('tree.lock'), '');
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false });
  const blind = withLookups({ listProcesses: async () => { throw new Error('ps failed'); } });
  assert.deepEqual(await blind.observe(a), { kind: 'unknown', reason: 'tree.lock was replaced. ps failed' });
  assert.equal(alive(worker), true);

  kill(p.pid);
  kill(worker);
  await p.done;
  await until(() => !alive(worker), 'the worker to end');
  await until(async () => (await files.observe(a)).kind !== 'alive', 'its last sleep to end');
  assert.deepEqual(await files.observe(a), { kind: 'unknown', reason: 'tree.lock was replaced' });
  rmSync(a.at('tree.lock'));
  assert.deepEqual(await files.observe(a), { kind: 'unknown', reason: 'tree.lock is missing' });
  assert.deepEqual(await files.forceStop(a), { kind: 'unknown', reason: 'tree.lock is missing' });
  assert.equal(await a.launch().done, 75, 'the attempt stays claimed');
  assert.equal(a.starts().length, 1);
});

test('the real result still lands after the lock file was removed', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  await a.started();
  rmSync(a.at('tree.lock'));
  a.finish();
  await p.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
});

test('evidence that cannot be read is unknown', async () => {
  const a = await attempt(LOOP);
  assert.equal(await a.launch({ preload: DIE_BEFORE_WORK }).done, 'SIGKILL');
  assert.deepEqual(facts(await files.observe(a)), RELEASED, 'control');
  assert.deepEqual(await withLookups({ listProcesses: async () => { throw new Error('ps failed'); } }).observe(a), { kind: 'unknown', reason: 'ps failed' });
  let fails = true;
  const flaky = withLookups({ bootSession: async () => { if (fails) throw new Error('sysctl failed'); return macProcesses.bootSession(); } });
  assert.deepEqual(await flaky.observe(a), { kind: 'unknown', reason: 'sysctl failed' });
  fails = false;
  assert.deepEqual(facts(await flaky.observe(a)), RELEASED, 'a failed lookup is not remembered');

  const claim = readFileSync(a.at('claim.json'), 'utf8');
  for (const [content, reason] of [
    ['', 'claim.json is incomplete or damaged'],
    ['{"attempt":"a1","kind":"started","at":"2026-01-01T00:00:00.000Z"}', 'claim.json is damaged'],
    [claim.replace('"a1"', '"b2"'), 'claim.json is about another attempt'],
  ]) {
    writeFileSync(a.at('claim.json'), content);
    assert.deepEqual(await files.observe(a), { kind: 'unknown', reason });
  }
  writeFileSync(a.at('claim.json'), claim);
  writeFileSync(a.at('completion.json'), '{"attempt":"b2","kind":"exited","code":0,"stopped":false,"at":"2026-01-01T00:00:00.000Z"}');
  assert.deepEqual(await files.observe(a), { kind: 'unknown', reason: 'completion.json is about another attempt' });

  rmSync(a.dir, { recursive: true });
  const gone = await files.observe(a);
  assert.equal(gone.kind, 'unknown', 'a missing directory is not an attempt that can be launched');
  assert.throws(() => attemptDir({ stepDir: root, attemptId: '../x' }), /invalid attempt id/);
});

test('a result that lands between the lock check and the last look counts', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  await a.started();
  a.finish();
  await p.done;
  const completion = readFileSync(a.at('completion.json'), 'utf8');
  rmSync(a.at('completion.json'));
  assert.deepEqual(facts(await files.observe(a)), RELEASED, 'control: without the result this reads as a loss');
  let listed = 0;
  const late = withLookups({
    listProcesses: async () => {
      listed++;
      const processes = await macProcesses.listProcesses();
      writeFileSync(a.at('completion.json'), completion);
      return processes;
    },
  });
  assert.deepEqual(facts(await late.observe(a)), { kind: 'completed', code: 7, stopped: false });
  assert.equal(listed, 1);
});

test('a result that cannot be saved is kept until it can', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  await a.started();
  a.finish();
  chmodSync(a.dir, 0o500);
  try {
    await until(() => p.output().includes('cannot be saved'), 'the notice in the window');
    assert.match(p.output(), /exit 7/);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false });
  } finally { chmodSync(a.dir, 0o700); }
  assert.equal(await p.done, 7);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
});

/** A Node command whose child outlives it. Node does not pass the inherited lock on. */
async function survivor(file: string, args: string[], detached: boolean) {
  const a = await attempt(`exec "${process.execPath}" "$D/parent.cjs"`);
  writeFileSync(a.at('parent.cjs'), `require('child_process').spawn(${JSON.stringify(file)}, ${JSON.stringify(args.map((v) => v.replaceAll('$D', a.dir)))}, { stdio: 'ignore', detached: ${detached} }); setTimeout(() => {}, 60_000)`);
  const p = a.launch();
  const worker = await a.started();
  if (detached) groups.add(worker);
  const command = (await childrenOf(p.pid))[0];
  kill(p.pid);
  kill(command);
  await p.done;
  await until(() => !alive(command), 'the main command to end');
  return { a, p, worker };
}
const NODE_WORK = `process.on('SIGHUP', () => {}); require('fs').appendFileSync('$D/starts', process.pid + '\\n'); setTimeout(() => {}, 60_000)`;

for (const detached of [false, true]) {
  test(`a ${detached ? 'detached' : 'same-group'} grandchild without the lock still counts as alive, and can be stopped`, async () => {
    const { a, p, worker } = await survivor(process.execPath, ['-e', NODE_WORK], detached);
    assert.deepEqual(await macProcesses.writersOf(a.at('tree.lock')), [], 'the lock does not show it');
    const group = macProcesses.groupOf(await macProcesses.listProcesses(), p.pid, Date.now());
    assert.equal(group.some((q) => q.pid === worker), !detached);
    assert.equal(alive(worker), true);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: true });
    assert.deepEqual(facts(await files.forceStop(a)), RELEASED);
    assert.equal(alive(worker), false);
  });
}

test('R1-detached-survivor: a detached Apple shell outlives a confirmed loss unseen', async () => {
  // The shape of an agent's tool call. This pins the known limit: "released" does not mean that all work ended.
  const { a, p, worker } = await survivor('/bin/zsh', ['-c', `echo $$ >> '$D/starts'; for n in {1..1200}; do [ -e '$D/end' ] && exit; /bin/sleep .05; done`], true);
  assert.equal(alive(worker), true, 'counted independently');
  const processes = await macProcesses.listProcesses();
  const tool = processes.find((q) => q.pid === worker);
  assert.ok(tool, 'it is in the process list');
  assert.equal(tool.pgid, worker, 'in a group of its own');
  assert.equal(macProcesses.mayBelongToStep(tool, a.stepDir), false, 'without a visible environment');
  assert.deepEqual(macProcesses.groupOf(processes, p.pid, Date.now()), []);
  assert.deepEqual(facts(await files.observe(a)), RELEASED);
  assert.equal(alive(worker), true, 'it still runs after the loss is confirmed');
  assert.equal(await a.launch().done, 75, 'the claim keeps this attempt from running twice all the same');
  a.finish();
  await until(() => !alive(worker), 'the tool to end');
});

for (const [name, preload, why] of [
  ['without hard links', NO_LINKS, /claim cannot be published: ENOTSUP.*hard links/],
  ['when locking fails', LOCKS_FAIL, /cannot be locked: ENOTSUP.*file locks/],
  ['when locks have no effect', LOCKS_IGNORED, /have no effect.*file locks/],
] as const) {
  test(`${name} nothing starts, and the reason says what to do`, async () => {
    const a = await attempt(LOOP);
    const p = a.launch({ preload });
    assert.equal(await p.done, 78);
    const found = await files.observe(a);
    assert.equal(found.kind, 'never-started');
    assert.match(found.kind === 'never-started' ? found.why : '', why);
    assert.match(p.output(), why);
    assert.equal(await a.launch().done, 75, 'the refusal is final, also for a healthy launch');
    assert.deepEqual(a.starts(), []);
    assert.deepEqual(readdirSync(a.dir).filter((f) => f.startsWith('.')), []);
  });
}

test('a supervisor that leads no process group refuses, since a survivor could not be found', async () => {
  const a = await attempt(LOOP);
  const child = spawn(process.execPath, [SUPERVISOR, a.dir, a.attemptId], { stdio: 'ignore' });
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 78);
  const found = await files.observe(a);
  assert.equal(found.kind, 'never-started');
  assert.deepEqual(a.starts(), []);
});

test('a command that cannot be started never ran, though its claim was won', async () => {
  const a = await attempt(LOOP);
  assert.equal(await a.launch({ preload: CANNOT_SPAWN }).done, 78);
  const found = await files.observe(a);
  assert.equal(found.kind, 'never-started');
  assert.match(found.kind === 'never-started' ? found.why : '', /could not be started.*no\/such\/shell/);
});

test('a supervisor given the wrong attempt leaves the directory alone', async () => {
  const a = await attempt(LOOP);
  const p = tracked(spawn(process.execPath, [SUPERVISOR, a.dir, 'other'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.equal(await p.done, 75);
  assert.deepEqual(await files.observe(a), { kind: 'unclaimed' });
});

test('inside a real terminal: the command owns it, a closed window is a real ending, and a thawed server starts work once', async () => {
  // tmux puts its socket at most about 100 characters deep.
  const home = mkdtempSync('/tmp/rails-sup-');
  const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
  let patience = 10_000;
  const tmux = (...args: string[]) => spawnSync('tmux', ['-f', '/dev/null', '-S', path.join(home, 's'), ...args], { encoding: 'utf8', timeout: patience, killSignal: 'SIGKILL', env });
  const open = (a: Attempt) => tmux('-N', 'new-window', '-d', '-P', '-F', '#{window_id} #{pane_id}', '-t', 'run:', process.execPath, SUPERVISOR, a.dir, a.attemptId);
  let server = 0;
  try {
    tmux('new-session', '-d', '-s', 'run', '/bin/cat', ';', 'set-option', '-g', 'remain-on-exit', 'on');
    server = Number(tmux('display-message', '-p', '#{pid}').stdout);
    assert.ok(server > 1);

    const typed = await attempt('tty -s || exit 99; ps -o pgid=,tpgid= -p $$ > "$D/fg"; echo $$ >> "$D/starts"; read -r line; [ "$line" = typed ] && exit 3; exit 98');
    const [, pane] = open(typed).stdout.trim().split(' ');
    await typed.started();
    const [group, foreground] = readFileSync(typed.at('fg'), 'utf8').trim().split(/\s+/);
    assert.equal(group, foreground, 'it can read the terminal and receives Ctrl-C');
    const running = await files.observe(typed);
    assert.deepEqual(facts(running), { kind: 'alive', orphaned: false, pane });
    tmux('send-keys', '-t', pane, 'typed', 'Enter');
    await until(() => existsSync(typed.at('completion.json')), 'the typed line');
    assert.deepEqual(facts(await files.observe(typed)), { kind: 'completed', code: 3, stopped: false });

    const closed = await attempt(LOOP);
    const [window] = open(closed).stdout.trim().split(' ');
    const worker = await closed.started();
    tmux('kill-window', '-t', window);
    await until(() => existsSync(closed.at('completion.json')), 'the result of the closed window');
    assert.deepEqual(facts(await files.observe(closed)), { kind: 'completed', code: 129, signal: 'SIGHUP', stopped: false });
    assert.equal(alive(worker), false);

    const withdrawn = await attempt(LOOP);
    const repeated = await attempt(LOOP);
    process.kill(server, 'SIGSTOP');
    patience = 700;
    for (const a of [withdrawn, repeated, repeated]) assert.equal(open(a).signal, 'SIGKILL', 'no answer');
    assert.equal((await files.revoke(withdrawn, 'cancelled')).kind, 'never-started');
    process.kill(server, 'SIGCONT');
    patience = 10_000;
    await until(() => tmux('list-windows').status === 0, 'the server to answer');
    open(repeated);
    open(repeated);
    await repeated.started();
    await sleep(800);
    assert.equal(repeated.starts().length, 1);
    assert.deepEqual(withdrawn.starts(), []);
    await files.requestStop(repeated);
    await until(() => existsSync(repeated.at('completion.json')), 'the stop');
  } finally {
    if (server > 1) { try { process.kill(server, 'SIGCONT'); } catch { /* ended */ } tmux('kill-server'); }
    rmSync(home, { recursive: true, force: true });
  }
});
