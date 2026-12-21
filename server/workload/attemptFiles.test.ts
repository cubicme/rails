// The attempt supervisor and Rails' view of it, with real processes. Every "did it run" and "does it
// live" comes from the work itself (`starts`) and a direct signal 0, never from the code under test.
// Only processes started here are signalled.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Observation } from '../../shared/attempt';
import { HAND_OVER } from '../fsm';
import type { AttemptRef } from '../interfaces';
import { attemptDir, createAttemptFiles, type ProcessLookups } from './attemptFiles';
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
  await files.prepare(made, { script: `#!/bin/bash\nexport WF_STEP_DIR='${made.stepDir}'\n${script.replaceAll('$D', made.dir)}\n`, cwd: made.stepDir });
  return made;
}

async function until(check: () => unknown, what: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid: number) => { try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ } };
async function childrenOf(pid: number) { return (await macProcesses.listProcesses()).filter((p) => p.ppid === pid).map((p) => p.pid); }

function assertTimes(found: Observation, from: number) {
  assert.ok('claimedAt' in found && found.claimedAt !== undefined, JSON.stringify(found));
  const claimed = Date.parse(found.claimedAt);
  assert.ok(claimed >= from && claimed <= Date.now());
  if ('at' in found) assert.ok(Date.parse(found.at) >= claimed && Date.parse(found.at) <= Date.now());
}
/** What was seen without its times, which assertTimes checks. */
function facts(found: Observation) {
  const { claimedAt: _c, at: _a, ...rest } = found as Observation & { claimedAt?: string; at?: string };
  return rest;
}
/** The first look that does not find it alive: a supervisor needs a moment to see that all work has ended. */
async function settled(a: AttemptRef): Promise<Observation> {
  let found!: Observation;
  await until(async () => (found = await files.observe(a)).kind !== 'alive', 'the attempt to end');
  return found;
}
const ANOTHER_BOOT = '00000000-1111-2222-3333-444444444444';
interface Claimed { treeLock: string; treePosition: number }
const claimedAtOf = (a: Attempt) => (JSON.parse(readFileSync(a.at('claim.json'), 'utf8')) as { at: string }).at;
const claimOf = (a: Attempt): Claimed => JSON.parse(readFileSync(a.at('claim.json'), 'utf8')) as Claimed;
/** The PIDs that hold the claimed tree lock, wherever its file is now. */
async function holdersOf(a: Attempt, claim = claimOf(a)) {
  return (await macProcesses.lockHoldersOf(a.at('tree.lock'), claim.treeLock)).map((h) => h.pid);
}
/** The same, only with the position of the supervisor's own descriptor: those who inherited it. */
async function inheritorsOf(a: Attempt, claim = claimOf(a)) {
  return (await macProcesses.lockHoldersOf(a.at('tree.lock'), claim.treeLock)).filter((h) => h.position === claim.treePosition).map((h) => h.pid);
}
/** When the command ended, as the supervisor recorded it. */
const resultAt = (a: Attempt) => (JSON.parse(readFileSync(a.at('completion.json'), 'utf8')) as { at: string }).at;
interface Sent { send: string; state: string; pid: number; at: string; tick?: number }
const sentTo = (a: Attempt) => readFileSync(a.at('signals.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Sent);
/** Waits a moment in which a supervisor could act, and checks that what it must spare still runs. */
async function spared(...pids: number[]) {
  await sleep(1500);
  assert.deepEqual(pids.map(alive), pids.map(() => true), 'spared');
}
const ps = (pid: number) => macProcesses.listProcesses().then((list) => list.find((q) => q.pid === pid));
/** Whether the supervisor has written the result into the completion.json that it made empty before the work. */
const hasResult = (a: Attempt) => existsSync(a.at('completion.json')) && readFileSync(a.at('completion.json'), 'utf8') !== '';
const reasonOf = (found: Observation) => ('reason' in found && found.reason) || assert.fail(`no reason: ${JSON.stringify(found)}`);
const RELEASED = { kind: 'dead', evidence: 'released' };
/** Takes every name from the locked file. Only an open descriptor still leads to it then. */
function unname(a: Attempt) { for (const name of ['tree.lock', 'tree.lock.anchor']) rmSync(a.at(name), { force: true }); }
const NAMELESS = /tree\.lock and its second link are gone/;
/** Rails after a restart of the Mac, which ends all work. */
const restarted = withLookups({ bootSession: async () => ANOTHER_BOOT });

// Faults inside the supervisor, as a module loaded before it.
const FAULT = (code: string) => `
  import fs from 'node:fs'; import fsp from 'node:fs/promises'; import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
  const fail = code => Object.assign(new Error(code + ': injected'), { code });
  ${code}
  syncBuiltinESMExports();`;
const DIE_BEFORE_WORK = FAULT(`const spawn = cp.spawn; cp.spawn = (f, ...rest) => f === '/bin/bash' ? process.kill(process.pid, 'SIGKILL') : spawn(f, ...rest);`);
const DIE_BEFORE_RESULT = FAULT(`const write = fs.writeSync; fs.writeSync = (fd, data, ...rest) => typeof data === 'string' && data.includes('"kind":"exited"') ? process.kill(process.pid, 'SIGKILL') : write(fd, data, ...rest);`);
/** The result cannot be written while $D/full exists. */
const DISK_FULL = FAULT(`const write = fs.writeSync; fs.writeSync = (fd, data, ...rest) => { if (typeof data === 'string' && data.includes('"kind":"exited"') && fs.existsSync(process.argv[2] + '/full')) throw fail('ENOSPC'); return write(fd, data, ...rest); };`);
/** Every signal the supervisor sends is refused. */
const DENIED = FAULT(`const kill = process.kill.bind(process); process.kill = (pid, name) => { if (name === 0) return kill(pid, name); fs.appendFileSync(process.argv[2] + '/denied', name + ' '); throw fail('EPERM'); };`);
/** Waits for $D/go, at most 30 s, and says so with $D/paused. Blocks: nothing else may happen in between. */
const PAUSE = `fs.writeFileSync(process.argv[2] + '/paused', ''); for (let n = 0; n < 1500 && !fs.existsSync(process.argv[2] + '/go'); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;
const PAUSE_AFTER_LINK = FAULT(`const link = fsp.link; fsp.link = async (a, b) => { await link(a, b); if (String(b).endsWith('claim.json')) { ${PAUSE} } };`);
const PAUSE_BEFORE_LAST_LOOK = FAULT(`const stat = fs.statSync; fs.statSync = (f, ...rest) => { if (String(f).endsWith('claim.json')) { ${PAUSE} } return stat(f, ...rest); };`);
const PAUSE_BEFORE_SPAWN = FAULT(`const spawn = cp.spawn; cp.spawn = (f, ...rest) => { if (f === '/bin/bash') { ${PAUSE} } return spawn(f, ...rest); };`);
const NO_LINKS = FAULT(`fsp.link = async () => { throw fail('ENOTSUP'); };`);
const LOCKS_FAIL = FAULT(`const open = fs.openSync; fs.openSync = (f, flags, mode) => { if (String(f).endsWith('.lock')) throw fail('ENOTSUP'); return open(f, flags, mode); };`);
const LOCKS_IGNORED = FAULT(`const open = fs.openSync; fs.openSync = (f, flags, mode) => open(f, typeof flags === 'number' ? flags & ~0x30 : flags, mode);`);
const CANNOT_SPAWN = FAULT(`const spawn = cp.spawn; cp.spawn = (f, ...rest) => spawn(f === '/bin/bash' ? '/no/such/shell' : f, ...rest);`);

test('a healthy attempt: unclaimed, alive, then its real exit', async () => {
  const from = Date.now();
  const a = await attempt(LOOP);
  assert.deepEqual(await files.observe(a), { kind: 'unclaimed' });
  const p = a.launch({ env: { TMUX_PANE: '%12' } });
  await a.started();
  const running = await files.observe(a);
  assertTimes(running, from);
  assert.deepEqual(facts(running), { kind: 'alive', orphaned: false, pane: { id: '%12', pid: p.pid } });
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
    let found = await files.revoke(a, 'cancelled');
    await p.done;
    // It can find a supervisor that holds the locks but has not yet seen the withdrawal.
    if (found.kind === 'unknown') {
      assert.match(found.reason, /holds its locks/);
      found = await files.observe(a);
    }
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
  const orphaned = { kind: 'alive', orphaned: true, reason: `process ${worker} that this step started still runs` };
  assert.deepEqual(facts(await files.observe(a)), orphaned);

  // Nothing survives a restart, so a lock that is held contradicts another boot.
  const rebooted = withLookups({ bootSession: async () => ANOTHER_BOOT });
  assert.match(reasonOf(await rebooted.observe(a)), /before the last restart.*still runs/);
  assert.equal((await rebooted.forceStop(a)).kind, 'unknown');
  assert.equal(alive(worker), true, 'PIDs of another boot are never signalled');

  await files.requestStop(a);
  assert.deepEqual(facts(await files.observe(a)), orphaned, 'asking a dead supervisor changes nothing');
  assert.deepEqual(facts(await files.forceStop(a)), RELEASED);
  assert.equal(alive(worker), false);
  assert.equal(alive(bystander.pid), true);
  assert.equal(alive(reader.pid), true);
  assert.deepEqual(facts(await rebooted.observe(a)), { kind: 'dead', evidence: 'reboot' }, 'control: a restart is a proven end');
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

test('a stop ends a tree that ignores TERM, but spares a detached tool that hides its environment', async () => {
  const a = await attempt(`trap '' TERM HUP; (trap '' TERM HUP; echo $BASHPID; sh -c 'echo $PPID' > "$D/inner"; for n in {1..600}; do sleep .1; done) &
"${process.execPath}" -e 'require("child_process").spawn("/bin/zsh",["-c","trap \\"\\" TERM HUP; echo $$ > \\"$D/tool\\"; for n in {1..600}; do /bin/sleep .1; done"],{stdio:"ignore",detached:true}); setTimeout(()=>{},60000)' &
${LOOP}`);
  const p = a.launch();
  await a.started();
  await until(() => existsSync(a.at('tool')) && readFileSync(a.at('tool'), 'utf8') && existsSync(a.at('inner')) && readFileSync(a.at('inner'), 'utf8'), 'the whole tree');
  const [command, tool, inner] = [a.starts()[0], Number(readFileSync(a.at('tool'), 'utf8')), Number(readFileSync(a.at('inner'), 'utf8'))];
  groups.add(tool);
  assert.deepEqual([command, tool, inner].map(alive), [true, true, true]);
  await files.requestStop(a);
  await until(() => !alive(command) && !alive(inner), 'the work in the group to end');
  // It left the group, as a service does, so it is not the attempt's to end. The supervisor waits for it.
  await spared(tool);
  const waiting = await files.observe(a);
  assert.ok(waiting.kind === 'alive' && !waiting.orphaned, JSON.stringify(waiting));
  assert.deepEqual(waiting.ended && { ...waiting.ended, at: '' }, { at: '', code: 137, signal: 'SIGKILL', stopped: true });
  assert.match(reasonOf(waiting), new RegExp(`exit 137.*process ${tool} came from this step but runs apart from it.*does not stop it`));
  kill(tool);
  assert.equal(await p.done, 137);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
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

test('a lock file that is moved or replaced is still asked by its identity', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  const worker = await a.started();
  const claim = claimOf(a);
  renameSync(a.at('tree.lock'), a.at('moved'));
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false }, 'the supervisor still shows it');
  writeFileSync(a.at('tree.lock'), '');
  assert.deepEqual(facts(await files.observe(a)), { kind: 'alive', orphaned: false });
  renameSync(a.at('supervisor.lock'), a.at('moved too'));
  const blind = withLookups({ listProcesses: async () => { throw new Error('ps failed'); } });
  assert.deepEqual(facts(await blind.observe(a)), { kind: 'alive', orphaned: false }, 'its own lock still shows it, wherever the file is');
  assert.equal(alive(worker), true);

  renameSync(a.at('moved too'), a.at('supervisor.lock'));
  kill(p.pid);
  await p.done;
  assert.ok((await inheritorsOf(a, claim)).includes(worker), 'the original file, found by its identity');
  assert.match(reasonOf(await files.observe(a)), new RegExp(`process ${worker} that this step started still runs`));
  kill(worker);
  await until(() => !alive(worker), 'the worker to end');
  await until(async () => (await files.observe(a)).kind !== 'alive', 'its last sleep to end');
  // No result, and the original lock file is free: that is a loss, proven without its name.
  assert.deepEqual(facts(await files.observe(a)), RELEASED);
  rmSync(a.at('tree.lock'));
  assert.deepEqual(facts(await files.forceStop(a)), RELEASED);
  assert.equal(await a.launch().done, 75, 'the attempt stays claimed');
  assert.equal(a.starts().length, 1);
});

/** Makes this process see a disk without /.vol, where only names lead to a file. */
async function withoutVol(run: () => Promise<void>) {
  const { openSync } = fs;
  let asked = false;
  fs.openSync = ((file, ...rest) => {
    if (String(file).startsWith('/.vol/')) { asked = true; throw Object.assign(new Error('ENOENT: injected'), { code: 'ENOENT' }); }
    return openSync(file, ...rest);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => fs.openSync('/.vol/1/2', 'r'), /injected/);
    asked = false;
    await run();
    assert.equal(asked, false, 'the names answer first');
  } finally { fs.openSync = openSync; syncBuiltinESMExports(); }
}

test('a result counts when either name of the lock file is lost, but not without both: then only a restart proves the end', async () => {
  for (const lost of ['tree.lock', 'tree.lock.anchor']) {
    const a = await attempt(LOOP);
    const p = a.launch();
    await a.started();
    rmSync(a.at(lost));
    a.finish();
    assert.equal(await p.done, 7);
    const over = { kind: 'completed', code: 7, stopped: false };
    assert.deepEqual(facts(await files.observe(a)), over, lost);
    await withoutVol(async () => { assert.deepEqual(facts(await files.observe(a)), over, `${lost}, on a disk that /.vol does not show`); });
  }

  const a = await attempt(LOOP);
  const p = a.launch();
  await a.started();
  unname(a);
  a.finish();
  assert.equal(await p.done, 7, 'waiting would not help');
  assert.match(p.output(), /ended \(exit 7\), but tree\.lock and its second link are gone/);
  const ended = { at: resultAt(a), code: 7, stopped: false };
  for (const found of [await files.observe(a), await files.revoke(a, 'late'), await files.forceStop(a)]) {
    assert.ok(found.kind === 'unknown', JSON.stringify(found));
    assertUnfinished(found, ended, NAMELESS);
    assert.equal(found.noSurvivorsSeen, true);
    assert.equal(found.claimedAt, claimedAtOf(a), 'the doubt is about its end, not about its start');
  }
  const scanless = withLookups({ lockHoldersOf: async () => { throw new Error('lsof did not answer'); } });
  assertUnfinished(await scanless.observe(a), ended, /lsof did not answer/);
  const over = await restarted.observe(a);
  assert.ok(over.kind === 'completed', JSON.stringify(over));
  assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended });

  const b = await attempt(LOOP);
  assert.equal(await b.launch({ preload: DIE_BEFORE_WORK }).done, 'SIGKILL');
  assert.deepEqual(facts(await files.observe(b)), RELEASED, 'control');
  unname(b);
  const doubtful = await files.observe(b);
  assert.match(reasonOf(doubtful), NAMELESS, 'nor is a loss confirmed');
  assert.ok(doubtful.kind === 'unknown' && doubtful.claimedAt === claimedAtOf(b));
});

test('an attempt whose lock file cannot be given its second name starts nothing', async () => {
  const replaced = FAULT(`const link = fsp.link; fsp.link = async (a, b) => { if (String(b).endsWith('.anchor')) { fs.renameSync(a, a + '.away'); fs.writeFileSync(a, ''); } return link(a, b); };`);
  const refused = FAULT(`const link = fsp.link; fsp.link = async (a, b) => { if (String(b).endsWith('.anchor')) throw fail('EMLINK'); return link(a, b); };`);
  for (const [preload, why] of [[replaced, /tree\.lock was replaced/], [refused, /EMLINK/]] as const) {
    const a = await attempt(LOOP);
    assert.equal(await a.launch({ preload }).done, 78);
    const found = await files.observe(a);
    assert.match(found.kind === 'never-started' ? found.why : JSON.stringify(found), why);
    assert.deepEqual(a.starts(), []);
  }
});

test('evidence that cannot be read is unknown', async () => {
  const a = await attempt(LOOP);
  assert.equal(await a.launch({ preload: DIE_BEFORE_WORK }).done, 'SIGKILL');
  assert.deepEqual(facts(await files.observe(a)), RELEASED, 'control');
  assert.deepEqual(facts(await withLookups({ listProcesses: async () => { throw new Error('ps failed'); } }).observe(a)), { kind: 'unknown', reason: 'ps failed' });
  let fails = true;
  const flaky = withLookups({ bootSession: async () => { if (fails) throw new Error('sysctl failed'); return macProcesses.bootSession(); } });
  assert.deepEqual(facts(await flaky.observe(a)), { kind: 'unknown', reason: 'sysctl failed', noSurvivorsSeen: true });
  fails = false;
  assert.deepEqual(facts(await flaky.observe(a)), RELEASED, 'a failed lookup is not remembered');

  const claim = readFileSync(a.at('claim.json'), 'utf8');
  for (const [content, reason] of [
    ['', 'claim.json is incomplete or damaged'],
    ['{"attempt":"a1","kind":"started","at":"2026-01-01T00:00:00.000Z"}', 'claim.json is damaged'],
    [claim.replace('"a1"', '"b2"'), 'claim.json is about another attempt'],
  ]) {
    writeFileSync(a.at('claim.json'), content);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason, noSurvivorsSeen: true });
  }
  writeFileSync(a.at('claim.json'), claim);
  writeFileSync(a.at('completion.json'), '{"attempt":"b2","kind":"exited","code":0,"stopped":false,"at":"2026-01-01T00:00:00.000Z"}');
  assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason: 'completion.json is about another attempt', noSurvivorsSeen: true });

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

test('a result needs no new file in its directory', async () => {
  const a = await attempt('echo $$ >> "$D/starts"; until [ -e "$D/../exit" ]; do sleep .02; done; exit 7');
  const p = a.launch();
  await a.started();
  chmodSync(a.dir, 0o500);
  try {
    writeFileSync(path.join(a.stepDir, 'exit'), '');
    assert.equal(await p.done, 7);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
  } finally { chmodSync(a.dir, 0o700); }
  assert.equal(p.output().includes('cannot be saved'), false);
});

test('a result that cannot be written is kept until it can, and its supervisor is spared', async () => {
  const a = await attempt(LOOP);
  const p = a.launch({ preload: DISK_FULL });
  const worker = await a.started();
  writeFileSync(a.at('full'), '');
  await files.requestStop(a);
  await until(() => p.output().includes('cannot be saved'), 'the notice in the window');
  assert.match(p.output(), /exit 143/);
  await sleep(1500);
  assert.equal(p.output().split('cannot be saved').length, 2, 'it is said once, not at every try');
  const before = Date.now();
  const found = await files.forceStop(a);
  assert.ok(found.kind === 'alive' && !found.orphaned, JSON.stringify(found));
  assert.match(reasonOf(found), /exit 143.*cannot be saved in .*: ENOSPC.*tries again/);
  assert.equal(alive(worker), false);
  assert.equal(alive(p.pid), true, 'the only one that knows the result');
  rmSync(a.at('full'));
  assert.equal(await p.done, 143);
  const over = await files.observe(a);
  assert.ok(over.kind === 'completed', JSON.stringify(over));
  assert.ok(Date.parse(over.at) < before, 'the time of the ending, not of the write');
  assert.deepEqual(facts(over), { kind: 'completed', code: 143, signal: 'SIGTERM', stopped: true });
});

/** Writes a line to `$D/writes` every 50 ms until `$D/end` exists, deaf to TERM and HUP. */
const WRITER = `trap '' TERM HUP; for ((n = 0; n < 1200; n++)); do echo x >> "$D/writes"; [ -e "$D/end" ] && exit; sleep .05; done`;
const NODE_WRITER = `for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => {}); const fs = require('fs'); fs.appendFileSync('$D/worker', String(process.pid));
  let n = 0; setInterval(() => { fs.appendFileSync('$D/writes', 'x\\n'); if (fs.existsSync('$D/end') || n++ > 1200) process.exit(); }, 50)`;
const byNode = (detached: boolean) => `"${process.execPath}" "$D/starter.cjs" ${detached ? 'detached' : ''}`;
const STARTER = `require('child_process').spawn(process.execPath, [__dirname + '/writer.cjs'], { stdio: 'ignore', detached: process.argv[2] === 'detached' }).unref()`;

/** Exits 7 and leaves a worker writing. */
async function leavesWriter(start: string) {
  const a = await attempt(`${start}\nuntil [ -s "$D/worker" ]; do sleep .02; done; exit 7`);
  writeFileSync(a.at('writer.cjs'), NODE_WRITER.replaceAll('$D', a.dir));
  writeFileSync(a.at('starter.cjs'), STARTER);
  const p = a.launch();
  await until(() => hasResult(a), 'the result');
  const worker = Number(readFileSync(a.at('worker'), 'utf8'));
  const row = (await macProcesses.listProcesses()).find((q) => q.pid === worker);
  assert.ok(row, 'the worker is counted independently');
  if (row.pgid === worker) groups.add(worker);
  const writes = () => readFileSync(a.at('writes'), 'utf8').length;
  const assertWriting = async () => { const before = writes(); await until(() => writes() > before, 'another write'); assert.equal(alive(worker), true); };
  await assertWriting();
  const at = resultAt(a);
  return { a, p, worker, sameGroup: row.pgid === p.pid, assertWriting, ended: { at, code: 7, stopped: false } };
}
function assertUnfinished(found: Observation, ended: object, why: RegExp) {
  assert.ok(found.kind === 'alive' || found.kind === 'unknown', JSON.stringify(found));
  assert.deepEqual(found.ended, ended, 'the real result is kept');
  assert.match(reasonOf(found), why);
}

// Who still holds the lock, and who shows only in the process list. Only what stays in the group may be stopped.
const LEFT_BEHIND = {
  'in the group, with the lock': [`(${WRITER}) < /dev/null > /dev/null 2>&1 & echo $! > "$D/worker"`, true, true],
  'in the group, without the lock': [byNode(false), true, false],
  'detached, without the lock': [byNode(true), false, false],
  'detached, with the lock but no visible environment': [`/usr/bin/perl -MPOSIX -e 'setsid; $SIG{TERM} = $SIG{HUP} = "IGNORE"; system "echo $$ > \\"$D/worker\\""; for (1..1200) { system "echo x >> \\"$D/writes\\""; exit if -e "$D/end"; select undef, undef, undef, .05 }' &`, false, true],
} as const;
for (const [name, [start, inGroup, holdsLock]] of Object.entries(LEFT_BEHIND)) {
  const spares = new RegExp(inGroup ? 'that this step started still runs' : 'came from this step but runs apart from it.*does not stop it');

  test(`a command's exit does not end the attempt while its worker writes: ${name}`, async () => {
    const { a, p, worker, sameGroup, assertWriting, ended } = await leavesWriter(start);
    assert.equal(sameGroup, inGroup);
    assert.equal((await inheritorsOf(a)).includes(worker), holdsLock, 'it holds the lock that it inherited');
    await until(() => p.output().includes(`process ${worker}`), 'the notice in the window');
    assertUnfinished(await files.observe(a), ended, new RegExp(`exit 7.*process ${worker}`));
    await assertWriting();
    a.finish();
    const over = await settled(a);
    assert.ok(over.kind === 'completed');
    assert.equal(over.at, ended.at);
    assert.deepEqual(facts(over), { kind: 'completed', code: 7, stopped: false });
    assert.equal(alive(worker), false);
    assert.equal(await p.done, 7);
    assert.deepEqual(await files.observe(a), over, 'it stays that way');
  });

  test(`a stop ${inGroup ? 'ends' : 'spares'} the worker a command left behind, and its result stays: ${name}`, async () => {
    const { a, worker, assertWriting, ended } = await leavesWriter(start);
    await files.requestStop(a);
    if (!inGroup) {
      await spared(worker);
      await assertWriting();
      assertUnfinished(await files.observe(a), ended, new RegExp(`exit 7.*process ${worker} ${spares.source}`));
      a.finish();
    }
    const over = await settled(a);
    assert.ok(over.kind === 'completed');
    assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended });
    assert.equal(alive(worker), false);
  });

  test(`the same once its supervisor is killed: ${name}`, async () => {
    const { a, p, worker, assertWriting, ended } = await leavesWriter(start);
    kill(p.pid);
    await p.done;
    assertUnfinished(await files.observe(a), ended, spares);
    assertUnfinished(await withLookups({ listProcesses: async () => { throw new Error('ps failed'); } }).observe(a), ended, /ps failed/);
    await assertWriting();
    const forced = await files.forceStop(a);
    if (!inGroup) {
      assertUnfinished(forced, ended, spares);
      await assertWriting();
      a.finish();
    }
    const over = inGroup ? forced : await settled(a);
    assert.ok(over.kind === 'completed', JSON.stringify(over));
    assert.equal(over.at, ended.at);
    assert.equal(alive(worker), false);
  });
}

test('only proven work is stopped: not a process that quotes the step or opens its lock file', async () => {
  const a = await attempt(LOOP);
  const bystander = (code: string, env: Record<string, string> = {}) =>
    tracked(spawn(process.execPath, ['-e', `${code}; setTimeout(() => {}, 60_000)`], { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', ...env } }));
  const p = a.launch();
  const worker = await a.started();
  const claim = readFileSync(a.at('claim.json'), 'utf8');
  const quoting = bystander('', { WF_REQUEST: `look at WF_STEP_DIR=${a.stepDir} please` });
  const quotingClaim = bystander('', { WF_REQUEST: `look at ${claim} and WF_ATTEMPT=${(JSON.parse(claim) as { mark: string }).mark}` });
  const opener = bystander(`require('fs').openSync(${JSON.stringify(a.at('tree.lock'))}, 'r+'); require('fs').writeFileSync(${JSON.stringify(a.at('opened'))}, '')`);
  const innocents = [quoting, quotingClaim, opener].map((q) => q.pid);
  await until(() => existsSync(a.at('opened')), 'the lock file to be opened');
  await until(async () => (await macProcesses.listProcesses()).some((q) => q.pid === quoting.pid && macProcesses.mentionsStep(q, a.stepDir)), 'the quote to show');
  assert.deepEqual((await holdersOf(a)).filter((pid) => innocents.includes(pid)), []);
  assert.ok((await inheritorsOf(a)).includes(worker), 'control: the command inherited it');

  await files.requestStop(a);
  await until(() => p.output().includes(`process ${quoting.pid} names this step`), 'the notice in the window');
  assert.equal(alive(worker), false);
  assert.deepEqual(innocents.map(alive), [true, true, true]);
  const why = new RegExp(`process ${quoting.pid} names this step.*does not stop it`);
  // The supervisor and Rails agree: one waits for the other process to be checked, the other does not call it over.
  const waiting = await files.forceStop(a);
  assert.ok(waiting.kind === 'alive' && !waiting.orphaned && waiting.ended?.code === 143, JSON.stringify(waiting));
  assert.match(reasonOf(waiting), why);
  kill(p.pid);
  await p.done;
  const held = await files.forceStop(a);
  assert.ok(held.kind === 'unknown' && held.ended?.code === 143, JSON.stringify(held));
  assert.match(reasonOf(held), why);
  assert.deepEqual(innocents.map(alive), [true, true, true]);
  kill(quoting.pid);
  await quoting.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 143, signal: 'SIGTERM', stopped: true }, 'the others are no evidence at all');

  // The same for a forced stop, with the supervisor gone.
  const b = await attempt(LOOP);
  const q = b.launch();
  const orphan = await b.started();
  const reader = bystander(`require('fs').openSync(${JSON.stringify(b.at('tree.lock'))}, 'r+'); require('fs').writeFileSync(${JSON.stringify(b.at('opened'))}, '')`);
  await until(() => existsSync(b.at('opened')), 'the lock file to be opened');
  kill(q.pid);
  await q.done;
  const blind = withLookups({ listProcesses: async () => { throw new Error('ps failed'); } });
  await blind.forceStop(b);
  assert.equal(alive(orphan), true, 'a failed lookup gives no right to signal');
  assert.deepEqual(facts(await files.forceStop(b)), RELEASED);
  assert.equal(alive(orphan), false);
  assert.deepEqual([reader.pid, opener.pid].map(alive), [true, true]);
});

test('a process left in the group of a dead supervisor blocks the end, but is not signalled without proof', async () => {
  // An Apple shell started by Node: no lock, no visible environment, only the group number.
  const { a, worker } = await survivor('/bin/zsh', ['-c', `echo $$ >> '$D/starts'; for n in {1..1200}; do [ -e '$D/end' ] && exit; /bin/sleep .05; done`], false);
  for (const found of [await files.observe(a), await files.forceStop(a)]) {
    assert.ok(found.kind === 'alive' && found.orphaned, JSON.stringify(found));
    assert.match(reasonOf(found), /cannot be proven.*end it yourself/);
  }
  assert.equal(alive(worker), true);
  a.finish();
  assert.deepEqual(facts(await settled(a)), RELEASED);
});

test('a directory that refuses new files keeps neither a forced stop nor a result from being recorded', async () => {
  for (const supervisorDies of [false, true]) {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    chmodSync(a.dir, 0o500);
    try {
      await assert.rejects(files.requestStop(a), /EACCES/, 'a request needs a new file');
      if (supervisorDies) { kill(p.pid); await p.done; }
      const forced = await files.forceStop(a);
      assert.equal(alive(worker), false);
      if (supervisorDies) assert.deepEqual(facts(forced), RELEASED, 'its supervisor died before the command did');
      else {
        assert.equal(await p.done, 137);
        assert.deepEqual(facts(await settled(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
      }
    } finally { chmodSync(a.dir, 0o700); }
  }
});

test('the work of a suspended supervisor can be stopped, and the stop is counted even when asked for twice', async () => {
  const a = await attempt(LOOP);
  const p = a.launch();
  const worker = await a.started();
  process.kill(p.pid, 'SIGSTOP');
  await files.requestStop(a);
  await sleep(500);
  assert.equal(alive(worker), true, 'it does not act');
  const request = readFileSync(a.at('stop.json'), 'utf8');
  const forced = files.forceStop(a);
  await until(() => !alive(worker), 'the forced stop');
  await files.requestStop(a);
  assert.equal(readFileSync(a.at('stop.json'), 'utf8'), request, 'the first request stands');
  await forced;
  assert.equal(await p.done, 137);
  const over = await settled(a);
  assert.deepEqual(facts(over), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
  const sent = sentTo(a);
  assert.deepEqual(sent.filter((r) => r.pid === worker).map((r) => r.state), ['sending', 'accepted']);
  assert.ok(over.kind === 'completed' && Date.parse(sent[0].at) <= Date.parse(over.at), 'the send began before the recorded ending');
});

test('a supervisor records the result of an attempt whose directory was moved or deleted', async () => {
  for (const deleted of [false, true]) {
    const a = await attempt('echo $$ >> "$D/starts"; while [ -e "$D/run.sh" ]; do sleep .05; done; exit 5');
    const p = a.launch();
    await a.started();
    const away = `${a.dir}.away`;
    renameSync(a.dir, away);
    if (deleted) rmSync(away, { recursive: true });
    assert.equal(await p.done, 5);
    assert.equal(p.output().includes('cannot be saved'), false);
    if (!deleted) {
      renameSync(away, a.dir);
      assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 5, stopped: false });
    }
  }
});

/** Makes file operations of this process fail for as long as `run` takes. */
async function withFaults(faults: Partial<typeof fsp>, run: () => Promise<void>) {
  const kept = Object.fromEntries(Object.keys(faults).map((k) => [k, fsp[k as keyof typeof fsp]]));
  Object.assign(fsp, faults);
  syncBuiltinESMExports();
  try { await run(); } finally { Object.assign(fsp, kept); syncBuiltinESMExports(); }
}
const EIO = () => { throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }); };

test('a withdrawal that fails halfway never lets the attempt start, and can be finished', async () => {
  const { open } = fsp;
  const link = async () => EIO();
  /** Which of our own writes fails to reach the disk. */
  const unsynced = (fails: (file: string) => boolean) => (async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (fails(String(args[0]))) handle.sync = async () => EIO();
    return handle;
  }) as typeof open;
  const faults: [string, (a: Attempt) => Partial<typeof fsp>][] = [
    ['its content', () => ({ link, open: unsynced((f) => path.basename(f).startsWith('.claim.json')) })],
    ['its place', () => ({ link, rename: async () => EIO() })],
    ['the directory', (a) => ({ link, open: unsynced((f) => f === a.dir) })],
    ['the directory, with links', (a) => ({ open: unsynced((f) => f === a.dir) })],
  ];
  for (const [name, fault] of faults) {
    const a = await attempt(LOOP);
    const seen: Observation[] = [];
    await withFaults(fault(a), async () => {
      let done = false;
      const reader = (async () => { while (!done) { seen.push(await files.observe(a)); await sleep(0); } })();
      try { seen.push(await files.revoke(a, 'cancelled')); } finally {
        done = true;
        await reader;
      }
    });
    seen.push(await files.observe(a));
    const first = seen.findIndex((o) => o.kind === 'never-started');
    if (first >= 0) assert.deepEqual(seen.slice(first).filter((o) => o.kind === 'unclaimed'), [], `${name}: what was seen closed stays closed`);
    assert.equal(await a.launch().done, 75, name);
    assert.deepEqual(a.starts(), [], name);
    assert.deepEqual(await files.revoke(a, 'cancelled'), { kind: 'never-started', why: 'cancelled' }, name);
    assert.equal(await a.launch().done, 75, name);
    assert.deepEqual(a.starts(), [], name);
  }
});

test('an incomplete claim is completed only when nothing had started', async () => {
  const a = await attempt(LOOP);
  writeFileSync(a.at('claim.json'), '{"attempt":"a1","kind":"rev');
  assert.equal((await files.observe(a)).kind, 'unknown');
  assert.equal(await a.launch().done, 75);
  assert.equal((await files.revoke(a, 'cancelled')).kind, 'never-started');

  const b = await attempt(LOOP);
  await b.launch({ preload: DIE_BEFORE_WORK }).done;
  writeFileSync(b.at('claim.json'), '');
  assert.deepEqual(facts(await files.revoke(b, 'cancelled')), { kind: 'unknown', reason: 'claim.json is incomplete or damaged', noSurvivorsSeen: true });
});

async function assertStaysOpen(a: Attempt, name: string) {
  for (let n = 0; n < 2; n++) {
    const found = await createAttemptFiles().revoke(a, 'cancelled');
    assert.ok(found.kind === 'unknown' && found.claimedAt === undefined && found.reason.includes(a.dir) && /tries again/.test(found.reason), `${name}: ${JSON.stringify(found)}`);
  }
}

test('a withdrawal that failed says what it needs, and succeeds once it has that', async () => {
  const ways: [string, (a: Attempt) => void, (a: Attempt) => void][] = [
    ['no access', (a) => chmodSync(a.dir, 0), (a) => chmodSync(a.dir, 0o700)],
    ['the directory was moved', (a) => renameSync(a.dir, `${a.dir}.away`), (a) => renameSync(`${a.dir}.away`, a.dir)],
  ];
  for (const [name, spoil, restore] of ways) {
    const a = await attempt(LOOP);
    spoil(a);
    await assertStaysOpen(a, name);
    restore(a);
    assert.deepEqual(await files.revoke(a, 'cancelled'), { kind: 'never-started', why: 'cancelled' }, name);
    assert.equal(await a.launch().done, 75, `${name}: a launch that arrives now`);
    assert.deepEqual(a.starts(), [], name);
  }
});

test('a withdrawal without the files of the attempt stays open, and their return shows what the work did', async () => {
  for (const name of ['the directory is gone', 'only a trace of the start is left']) {
    const a = await attempt(LOOP), away = `${a.dir}.away`;
    const p = a.launch();
    await until(() => a.starts().length === 1, 'the work');
    a.finish();
    assert.equal(await p.done, 7);
    renameSync(a.dir, away);
    if (name !== 'the directory is gone') { mkdirSync(a.dir); writeFileSync(a.at('completion.json'), ''); }
    await assertStaysOpen(a, name);
    assert.equal(existsSync(a.dir), name !== 'the directory is gone', 'Rails does not make it anew');
    rmSync(a.dir, { recursive: true, force: true });
    renameSync(away, a.dir);
    assert.deepEqual(facts(await files.revoke(a, 'cancelled')), { kind: 'completed', code: 7, stopped: false }, name);
    assert.equal(a.starts().length, 1);
  }
});

test('where an attempt was launched is kept with it, and is told apart from not being known', async () => {
  const a = await attempt(LOOP);
  const terminal = { server: { path: '/tmp/s', boot: '00000000-1111-2222-3333-444444444444', pid: 12, startedAt: 34 }, session: '$5' };
  assert.equal(await files.terminalOf(a), undefined);
  await files.bindTerminal(a, terminal);
  assert.deepEqual(await createAttemptFiles().terminalOf(a), terminal);
  assert.deepEqual(await files.observe(a), { kind: 'unclaimed' });
  for (const bad of ['', '{"half', JSON.stringify({ attempt: 'another', at: new Date().toISOString(), ...terminal }), JSON.stringify({ attempt: a.attemptId, at: new Date().toISOString(), session: '$5', server: { ...terminal.server, pid: '12' } })]) {
    writeFileSync(a.at('terminal.json'), bad);
    await assert.rejects(files.terminalOf(a), /terminal\.json/, bad);
  }
  rmSync(a.dir, { recursive: true });
  await assert.rejects(files.terminalOf(a));
  await assert.rejects(files.bindTerminal(a, terminal));
});

test('losing or damaging the claim of running work neither withdraws nor repeats it', async () => {
  const damage: [string, (a: Attempt, claim: string) => void][] = [
    ['lost', () => {}],
    ['empty', (a) => writeFileSync(a.at('claim.json'), '')],
    ['another boot text', (a, claim) => writeFileSync(a.at('claim.json'), claim.replace(/"boot":"[^"]+"/, '"boot":"broken"'))],
    ['a withdrawal', (a) => writeFileSync(a.at('claim.json'), '{"attempt":"a1","kind":"revoked","why":"cancelled","at":"2026-01-01T00:00:00.000Z"}')],
  ];
  for (const [name, spoil] of damage) {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    const claim = readFileSync(a.at('claim.json'), 'utf8');
    const before = await files.observe(a);
    renameSync(a.at('claim.json'), a.at('claim.away'));
    spoil(a, claim);
    assert.deepEqual(await files.observe(a), before, name);
    assert.deepEqual(await files.revoke(a, 'cancelled'), before, name);
    assert.equal(existsSync(a.at('claim.json')), name !== 'lost', 'a withdrawal that came too late leaves no record of one');
    assert.equal(await a.launch().done, 75, name);
    assert.equal(alive(worker), true);
    assert.equal((await inheritorsOf(a, JSON.parse(claim) as Claimed)).includes(worker), true);
    a.finish();
    assert.equal(await p.done, 7);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false }, `${name}: the real exit is not hidden`);
    assert.equal(await a.launch().done, 75, `${name}: nor can it run again once its locks are free`);
    renameSync(a.at('claim.away'), a.at('claim.json'));
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
    assert.equal(a.starts().length, 1);
  }
});

test('without its claim a lost attempt is not confirmed as lost', async () => {
  const a = await attempt(LOOP);
  await a.launch({ preload: DIE_BEFORE_WORK }).done;
  renameSync(a.at('claim.json'), a.at('claim.away'));
  assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason: 'claim.json is missing, but this attempt was started', noSurvivorsSeen: true });
  for (const name of ['tree.lock', 'supervisor.lock']) {
    renameSync(a.at(name), a.at('lock.away'));
    assert.equal((await files.revoke(a, 'cancelled')).kind, 'unknown', `the rest still shows it without ${name}`);
    assert.equal(await a.launch().done, 75);
    rmSync(a.at(name), { force: true });
    renameSync(a.at('lock.away'), a.at(name));
  }
  renameSync(a.at('claim.away'), a.at('claim.json'));
  assert.deepEqual(facts(await files.observe(a)), RELEASED);
  assert.deepEqual(a.starts(), []);
});

test('a supervisor that died before its claim leaves the attempt free to start', async () => {
  const a = await attempt(LOOP);
  await a.launch({ preload: FAULT(`fsp.link = async () => process.kill(process.pid, 'SIGKILL');`) }).done;
  assert.equal(existsSync(a.at('tree.lock')), true);
  assert.deepEqual(await files.observe(a), { kind: 'unclaimed' });
  const p = a.launch();
  await a.started();
  a.finish();
  assert.equal(await p.done, 7);
});

test('only another valid boot name proves a restart', async () => {
  const a = await attempt(LOOP);
  await a.launch({ preload: DIE_BEFORE_WORK }).done;
  const claim = readFileSync(a.at('claim.json'), 'utf8');
  const named = (boot: string) => writeFileSync(a.at('claim.json'), claim.replace(/"boot":"[^"]+"/, `"boot":"${boot}"`));
  assert.deepEqual(facts(await files.observe(a)), RELEASED, 'the same boot');
  named(ANOTHER_BOOT);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'dead', evidence: 'reboot' });
  named('broken');
  assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason: 'claim.json is damaged', noSurvivorsSeen: true });
  writeFileSync(a.at('claim.json'), claim);
  assert.equal((await withLookups({ bootSession: async () => 'broken' }).observe(a)).kind, 'unknown');
});

test('a stop that reached nobody leaves the command its own exit 0', async () => {
  const deny = FAULT(`const kill = process.kill.bind(process); process.kill = (pid, name) => { if (name === 0) return kill(pid, name); fs.appendFileSync(process.argv[2] + '/denied', name + ' '); throw fail('EPERM'); };`);
  const a = await attempt('echo $$ >> "$D/starts"; for ((n = 0; n < 1200; n++)); do [ -s "$D/denied" ] && sleep .3 && exit 0; sleep .05; done; exit 98');
  const p = a.launch({ preload: deny });
  await a.started();
  await files.requestStop(a);
  assert.equal(await p.done, 0);
  assert.match(readFileSync(a.at('denied'), 'utf8'), /SIGTERM/);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 0, stopped: false });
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
  test(`a ${detached ? 'detached' : 'same-group'} grandchild without the lock still counts as alive, and ${detached ? 'is spared' : 'can be stopped'}`, async () => {
    const { a, p, worker } = await survivor(process.execPath, ['-e', NODE_WORK], detached);
    assert.deepEqual(await holdersOf(a), [], 'the lock does not show it');
    assert.equal((await ps(worker))?.pgid, detached ? worker : p.pid);
    assert.equal(alive(worker), true);
    const found = await files.observe(a);
    assert.ok(found.kind === 'alive' && found.orphaned);
    assert.match(reasonOf(found), new RegExp(`process ${worker} ${detached ? 'came from this step but runs apart from it' : 'that this step started still runs'}`));
    const forced = await files.forceStop(a);
    if (detached) {
      assert.deepEqual(facts(forced), facts(found));
      assert.equal(alive(worker), true, 'it may serve other work');
      kill(worker);
      await until(() => !alive(worker), 'the worker to end');
    }
    assert.deepEqual(facts(detached ? await files.observe(a) : forced), RELEASED);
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
  assert.equal(tool.environment, '', 'without a visible environment');
  assert.equal(processes.some((q) => q.pgid === p.pid), false);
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

// Check 14: the interval between a won claim and the start of the work.
test('a winner whose claim is taken away before its work starts nothing, and no reader calls it withdrawn before then', async () => {
  const cases = [
    ['after the link, claim moved', PAUSE_AFTER_LINK, true, false],
    ['after the link, claim intact', PAUSE_AFTER_LINK, false, true],
    ['before the last look, claim moved', PAUSE_BEFORE_LAST_LOOK, true, false],
    ['between the last look and the start, claim moved', PAUSE_BEFORE_SPAWN, true, true],
  ] as const;
  for (const [name, preload, move, runs] of cases) {
    const a = await attempt(LOOP);
    const p = a.launch({ preload });
    await until(() => existsSync(a.at('paused')), 'the pause');
    if (move) renameSync(a.at('claim.json'), a.at('claim.away'));
    const seen: Observation[] = [];
    let done = false;
    const reader = (async () => { while (!done) { seen.push(await files.observe(a)); await sleep(5); } })();
    try {
      try {
        const revoked = await files.revoke(a, 'cancelled');
        seen.push(revoked);
        // Before its copy is in the lock file, only the held locks show the winner. After it, the copy does.
        assert.equal(revoked.kind, name === 'after the link, claim moved' ? 'unknown' : 'alive', `${name}: ${JSON.stringify(revoked)}`);
        assert.equal(await a.launch().done, 75, `${name}: a repeated launch`);
      } finally { writeFileSync(a.at('go'), ''); }
      if (runs) { await a.started(); a.finish(); }
      else {
        // A winner that wrongly starts the work is ended at once, so that the failure shows without waiting for its loop.
        await Promise.race([p.done, until(() => a.starts().length > 0, 'a wrong start', 20_000).catch(() => {})]);
        a.finish();
      }
      assert.equal(await p.done, runs ? 7 : 78, name);
    } finally {
      done = true;
      await reader;
    }
    const after = await files.observe(a);
    seen.push(after);
    assert.deepEqual(a.starts().length, runs ? 1 : 0, name);
    assert.deepEqual(seen.filter((o) => o.kind === 'unclaimed'), [], `${name}: a held lock is never unclaimed`);
    const first = seen.findIndex((o) => o.kind === 'never-started' || o.kind === 'completed');
    assert.ok(first >= 0, name);
    assert.deepEqual(new Set(seen.slice(first).map((o) => o.kind)), new Set([runs ? 'completed' : 'never-started']), `${name}: one ending, for good`);
    if (!runs) assert.match(after.kind === 'never-started' ? after.why : '', /claim was moved or replaced before its command started/);
    assert.equal(await a.launch().done, 75, `${name}: never again`);
    assert.deepEqual(a.starts().length, runs ? 1 : 0, name);
  }
});

test('a winner that dies before its work leaves a withdrawal that holds, also when repeated', async () => {
  const a = await attempt(LOOP);
  const p = a.launch({ preload: PAUSE_AFTER_LINK });
  await until(() => existsSync(a.at('paused')), 'the pause');
  kill(p.pid);
  await p.done;
  renameSync(a.at('claim.json'), a.at('claim.away'));
  assert.deepEqual(await files.revoke(a, 'cancelled'), { kind: 'never-started', why: 'cancelled' });
  assert.deepEqual(await files.revoke(a, 'again'), { kind: 'never-started', why: 'cancelled' });
  assert.equal(await a.launch().done, 75);
  assert.deepEqual(a.starts(), []);
});

test('a slow reader does not take a withdrawal written after the work ran and ended for the truth', async () => {
  const a = await attempt('echo $$ >> "$D/starts"; exit 3');
  const p = a.launch({ preload: PAUSE_AFTER_LINK });
  await until(() => existsSync(a.at('paused')), 'the pause');
  const { readFile } = fsp;
  let found!: Observation;
  // The reader has seen no start yet. Before it reads claim.json, the winner runs, ends, and its claim is replaced.
  const slow = (async (file: Parameters<typeof readFile>[0], ...rest: unknown[]) => {
    if (String(file).endsWith('claim.json') && !existsSync(a.at('claim.away'))) {
      writeFileSync(a.at('go'), '');
      assert.equal(await p.done, 3);
      renameSync(a.at('claim.json'), a.at('claim.away'));
      writeFileSync(a.at('claim.json'), JSON.stringify({ attempt: a.attemptId, kind: 'revoked', why: 'cancelled', at: new Date().toISOString() }));
    }
    return (readFile as (...args: unknown[]) => Promise<string>)(file, ...rest);
  }) as typeof readFile;
  await withFaults({ readFile: slow }, async () => { found = await files.observe(a); });
  assert.equal(a.starts().length, 1);
  assert.equal(found.kind, 'unknown', JSON.stringify(found));
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 3, stopped: false });
});

test('a supervisor that saves its result late still finds a lock-only worker after the lock file was deleted', async () => {
  const a = await attempt(`${LEFT_BEHIND['detached, with the lock but no visible environment'][0]}\nuntil [ -s "$D/worker" ] && [ -e "$D/../exit" ]; do sleep .02; done; exit 7`);
  const p = a.launch({ preload: DISK_FULL });
  await until(() => existsSync(a.at('worker')) && readFileSync(a.at('worker'), 'utf8'), 'the worker');
  const worker = Number(readFileSync(a.at('worker'), 'utf8'));
  groups.add(worker);
  writeFileSync(a.at('full'), '');
  unname(a);
  writeFileSync(path.join(a.stepDir, 'exit'), '');
  await until(() => p.output().includes('cannot be saved'), 'the failed write');
  // Its first look came before the result was written, while it still held the lock itself, so it did not ask the lock.
  // Only a full listing of open files finds the worker now.
  rmSync(a.at('full'));
  await until(() => hasResult(a), 'the result');
  await spared(worker, p.pid);
  const ended = { at: resultAt(a), code: 7, stopped: false };
  assertUnfinished(await files.observe(a), ended, new RegExp(`process ${worker} came from this step`));
  a.finish();
  assert.equal(await p.done, 7);
  assertUnfinished(await files.observe(a), ended, NAMELESS);
});

// Check 15: a lock-holding worker after its supervisor died and the lock file lost its name.
const LOCK_WRITERS = {
  'detached, so spared': [LEFT_BEHIND['detached, with the lock but no visible environment'][0], false],
  'in the group, so stopped': [LEFT_BEHIND['in the group, with the lock'][0], true],
} as const;
for (const [kind, [start, stoppable]] of Object.entries(LOCK_WRITERS)) {
  test(`a worker that holds the lock is found by the file's identity when the lock file was moved, replaced or deleted: ${kind}`, async () => {
    for (const damage of ['moved', 'replaced', 'deleted', 'without any name'] as const) {
      const { a, p, worker, assertWriting, ended } = await leavesWriter(start);
      const claim = claimOf(a);
      kill(p.pid);
      await p.done;
      renameSync(a.at('tree.lock'), a.at('lock.away'));
      if (damage === 'replaced') writeFileSync(a.at('tree.lock'), '');
      if (damage === 'deleted' || damage === 'without any name') rmSync(a.at('lock.away'));
      if (damage === 'without any name') rmSync(a.at('tree.lock.anchor'));
      // With whatever it runs at the moment: a child inherits the descriptor too.
      assert.ok((await inheritorsOf(a, claim)).includes(worker), `${damage}: the original file and descriptor`);
      for (const found of [await files.observe(a), await files.revoke(a, 'late')]) assertUnfinished(found, ended, new RegExp(`process ${worker}`));
      const scanless = withLookups({ lockHoldersOf: async () => { throw new Error('lsof did not answer'); } });
      assertUnfinished(await scanless.observe(a), ended, /lsof did not answer/);
      await assertWriting();
      const forced = await files.forceStop(a);
      if (!stoppable) {
        assertUnfinished(forced, ended, new RegExp(`process ${worker} came from this step but runs apart from it`));
        await assertWriting();
        if (damage === 'moved') renameSync(a.at('lock.away'), a.at('tree.lock'));
        a.finish();
      }
      let over = stoppable ? forced : await settled(a);
      assert.equal(alive(worker), false);
      if (damage === 'without any name') {
        assertUnfinished(over, ended, NAMELESS);
        over = await restarted.observe(a);
      }
      assert.ok(over.kind === 'completed', `${damage}: ${JSON.stringify(over)}`);
      assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended }, damage);
    }
  });
}

test('a supervisor whose lock file is moved before its first look still waits for the worker', async () => {
  const a = await attempt(`${LEFT_BEHIND['detached, with the lock but no visible environment'][0]}\nuntil [ -s "$D/worker" ] && [ -e "$D/../exit" ]; do sleep .02; done; exit 7`);
  const p = a.launch();
  await until(() => existsSync(a.at('worker')) && readFileSync(a.at('worker'), 'utf8'), 'the worker');
  const worker = Number(readFileSync(a.at('worker'), 'utf8'));
  groups.add(worker);
  renameSync(a.at('tree.lock'), a.at('lock.away'));
  writeFileSync(path.join(a.stepDir, 'exit'), '');
  await until(() => p.output().includes(`process ${worker}`), 'the notice in the window');
  await spared(worker, p.pid);
  assertUnfinished(await files.observe(a), { at: resultAt(a), code: 7, stopped: false }, new RegExp(`exit 7.*process ${worker} came from this step`));
  a.finish();
  assert.equal(await p.done, 7);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
});

// Check 16: a later exclusive locker has the lock flag, but not the position of the original descriptor.
const LOCKER = (file: string) => `const fs = require('fs');
  for (;;) { try { fs.openSync(${JSON.stringify(file)}, fs.constants.O_RDWR | 0x20 | 0x4); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } }
  fs.writeFileSync(${JSON.stringify(`${file}.taken`)}, ''); setTimeout(() => {}, 60_000)`;
const locker = (a: Attempt) => tracked(spawn(process.execPath, ['-e', LOCKER(a.at('tree.lock'))], { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } }));

test('a later locker of the lock file is never signalled by a forced stop, yet keeps the attempt open', async () => {
  const a = await attempt('echo $$ >> "$D/starts"; exit 0');
  assert.equal(await a.launch().done, 0);
  const claim = claimOf(a);
  const done = { kind: 'completed', code: 0, stopped: false };
  assert.deepEqual(facts(await files.observe(a)), done);
  const stranger = locker(a);
  await until(() => existsSync(a.at('tree.lock.taken')), 'the new lock');
  const [held, ...more] = await macProcesses.lockHoldersOf(a.at('tree.lock'), claim.treeLock);
  assert.deepEqual([held?.pid, more], [stranger.pid, []], 'it holds the lock as an inheritor would');
  assert.notEqual(held.position, claim.treePosition, 'but not with the position of the original');
  for (const found of [await files.observe(a), await files.forceStop(a)]) {
    assert.ok(found.kind === 'alive' && found.orphaned && found.ended?.code === 0, JSON.stringify(found));
    assert.match(reasonOf(found), new RegExp(`process ${stranger.pid} holds the lock file of this step, but nothing shows that this step started it, so Rails does not stop it`));
  }
  assert.equal(alive(stranger.pid), true);
  kill(stranger.pid);
  await stranger.done;
  assert.deepEqual(facts(await files.observe(a)), done);
});

test('a stop by the supervisor ends the work but spares a later locker of the lock file', async () => {
  const { a, p, worker, ended } = await leavesWriter(byNode(false));
  const stranger = locker(a);
  await until(() => existsSync(a.at('tree.lock.taken')), 'the new lock');
  await files.requestStop(a);
  await until(() => !alive(worker), 'the worker to be stopped');
  await spared(stranger.pid, p.pid);
  assertUnfinished(await files.observe(a), ended, new RegExp(`process ${stranger.pid} holds the lock file of this step.*does not stop it`));
  kill(stranger.pid);
  assert.equal(await p.done, 7);
  const over = await files.observe(a);
  assert.ok(over.kind === 'completed');
  assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended });
});

// Check 17: a service that the step started, which other clients use as well.
test('a tmux server that the step starts, and a session another client opens in it, survive every stop; its end lets the result count', async () => {
  const home = mkdtempSync('/tmp/rails-svc-');
  const socket = path.join(home, 's');
  const env: Record<string, string | undefined> = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
  const tmux = (...args: string[]) => spawnSync('tmux', ['-f', '/dev/null', '-S', socket, ...args], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', env });
  try {
    const a = await attempt(`unset TMUX TMUX_PANE; tmux -f /dev/null -S '${socket}' new-session -d -s fromstep /bin/sleep 600 || exit 9; echo $$ >> "$D/starts"; exit 0`);
    const p = a.launch();
    await until(() => hasResult(a), 'the result');
    const server = Number(tmux('display-message', '-p', '#{pid}').stdout);
    assert.ok(server > 1);
    assert.equal(tmux('new-session', '-d', '-s', 'external', '/bin/sleep', '600').status, 0, 'another client, later');
    const external = Number(tmux('list-panes', '-t', 'external', '-F', '#{pane_pid}').stdout);
    const ended = { at: resultAt(a), code: 0, stopped: false };
    // What makes it look like work of the step: it inherited the lock, at its position. What sets it apart: its own group.
    assert.ok((await inheritorsOf(a)).includes(server));
    assert.equal((await ps(server))?.pgid, server);
    const sessions = () => tmux('list-sessions', '-F', '#{session_name}').stdout.trim().split('\n').sort();
    const why = new RegExp(`exit 0.*process ${server} came from this step but runs apart from it, maybe as a service.*does not stop it`);
    await files.requestStop(a);
    await spared(server, external);
    assertUnfinished(await files.observe(a), ended, why);
    assertUnfinished(await files.forceStop(a), ended, why);
    kill(p.pid);
    await p.done;
    assertUnfinished(await files.forceStop(a), ended, new RegExp(`process ${server} came from this step but runs apart from it`));
    assert.deepEqual(sessions(), ['external', 'fromstep']);
    assert.deepEqual([server, external].map(alive), [true, true]);
    tmux('kill-server');
    await until(() => !alive(server), 'the server to end');
    const over = await settled(a);
    assert.ok(over.kind === 'completed', JSON.stringify(over));
    assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended });
  } finally {
    tmux('kill-server');
    rmSync(home, { recursive: true, force: true });
  }
});

// Check 18: the result is written once into a file made before the work, apart from the note.
test('a result survives a supervisor killed halfway through a note, while its directory refuses new files', async () => {
  const torn = FAULT(`const write = fs.writeSync; fs.writeSync = (fd, data, ...rest) => { if (typeof data === 'string' && data.includes('"why"') && data.includes('not over')) { write(fd, data.slice(0, 12), ...rest); process.kill(process.pid, 'SIGKILL'); } return write(fd, data, ...rest); };`);
  const a = await attempt(`${byNode(false)}\nuntil [ -s "$D/writes" ] && [ -e "$D/../exit" ]; do sleep .02; done; exit 7`);
  writeFileSync(a.at('writer.cjs'), NODE_WRITER.replaceAll('$D', a.dir));
  writeFileSync(a.at('starter.cjs'), STARTER);
  const p = a.launch({ preload: torn });
  await until(() => existsSync(a.at('writes')), 'the worker');
  const worker = Number(readFileSync(a.at('worker'), 'utf8'));
  chmodSync(a.dir, 0o500);
  try {
    writeFileSync(path.join(a.stepDir, 'exit'), '');
    assert.equal(await p.done, 'SIGKILL');
    assert.throws(() => JSON.parse(readFileSync(a.at('supervisor.lock'), 'utf8')), 'the note was cut short');
    assertUnfinished(await files.observe(a), { at: resultAt(a), code: 7, stopped: false }, new RegExp(`process ${worker} that this step started still runs`));
    assert.equal(alive(worker), true);
  } finally { chmodSync(a.dir, 0o700); }
  const at = resultAt(a);
  a.finish();
  const over = await settled(a);
  assert.ok(over.kind === 'completed', JSON.stringify(over));
  assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', at, code: 7, stopped: false });
});

test('a torn result is doubt, an empty one is none, and a damaged note says nothing', async () => {
  const a = await attempt('echo $$ >> "$D/starts"; exit 4');
  assert.equal(await a.launch().done, 4);
  const result = readFileSync(a.at('completion.json'), 'utf8');
  writeFileSync(a.at('supervisor.lock'), '{"attem');
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 4, stopped: false });
  writeFileSync(a.at('completion.json'), result.slice(0, 20));
  assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason: 'completion.json is incomplete or damaged', noSurvivorsSeen: true });
  writeFileSync(a.at('completion.json'), '');
  assert.deepEqual(facts(await files.observe(a)), RELEASED, 'as if the supervisor died before it wrote the result');
  writeFileSync(a.at('completion.json'), result);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 4, stopped: false });
});

// Check 19: whether Rails' own stop ended the command is told from its records, in either order.
const addSent = (a: Attempt, record: object) => writeFileSync(a.at('signals.log'), `\n${JSON.stringify({ attempt: a.attemptId, signal: 'SIGKILL', ...record })}`, { flag: 'a' });

test('a refused forced stop, then a kill by someone else, is no stop of Rails', async () => {
  const a = await attempt(LOOP);
  const p = a.launch({ preload: DENIED });
  const worker = await a.started();
  const refused = withLookups({ signal: () => false });
  const found = await refused.forceStop(a);
  assert.equal(found.kind, 'alive');
  assert.equal(alive(worker), true);
  assert.ok(sentTo(a).some((r) => r.pid === worker && r.state === 'failed'));
  kill(worker);
  assert.equal(await p.done, 137);
  assert.deepEqual(facts(await settled(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: false });
});

test('an outcome of a forced stop that comes after the recorded exit leaves the stop open until it comes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const late = withLookups({ signal: async (pid, name) => { const accepted = macProcesses.signal(pid, name); await gate; return accepted; } });
  const a = await attempt(LOOP);
  const p = a.launch({ preload: DENIED });
  await a.started();
  const forced = late.forceStop(a);
  assert.equal(await p.done, 137);
  const open = await files.observe(a);
  assert.ok(open.kind === 'unknown', JSON.stringify(open));
  assert.deepEqual(open.ended && { ...open.ended, at: '' }, { at: '', code: 137, signal: 'SIGKILL', stopped: 'unresolved' });
  assert.match(open.reason, /began to send SIGKILL.*did not learn whether it arrived/);
  release();
  assert.deepEqual(facts(await forced), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
});

test('a forced stop cut short leaves the stop open, and its outcome found later settles it, once or twice', async () => {
  const cut = withLookups({ signal: (pid, name) => { macProcesses.signal(pid, name); throw new Error('Rails was cut short'); } });
  const a = await attempt(LOOP);
  const p = a.launch({ preload: DENIED });
  const worker = await a.started();
  await assert.rejects(cut.forceStop(a), /cut short/);
  assert.equal(await p.done, 137);
  const open = await settled(a);
  assert.ok(open.kind === 'unknown' && open.ended?.stopped === 'unresolved' && open.ended.code === 137, JSON.stringify(open));
  const [sending] = sentTo(a).filter((r) => r.pid === worker);
  assert.equal(sending.state, 'sending');
  for (let i = 0; i < 2; i++) {
    addSent(a, { ...sending, state: 'accepted', at: new Date().toISOString() });
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
  }
});

test('a forced stop after the command ended leaves its result as it was, and a send to a process that still runs is settled', async () => {
  const { a, worker, ended } = await leavesWriter(LEFT_BEHIND['in the group, with the lock'][0]);
  const over = await files.forceStop(a);
  assert.equal(alive(worker), false);
  assert.ok(over.kind === 'completed', JSON.stringify(over));
  assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended }, 'a later kill of a survivor is not what ended the command');
  assert.ok(sentTo(a).some((r) => r.pid === worker && r.state === 'accepted' && Date.parse(r.at) > Date.parse(ended.at)));

  const bystander = tracked(spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }));
  await until(async () => (await ps(bystander.pid))?.args.includes('sleep'), 'the bystander');
  const row = await ps(bystander.pid);
  addSent(a, { send: 'open', state: 'sending', pid: bystander.pid, startedAt: row?.startedAt, at: '2000-01-01T00:00:00.000Z', tick: 1 });
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false }, 'its target still runs, so the kill never reached it');
  kill(bystander.pid);
  await bystander.done;
  const unsettled = await files.observe(a);
  assert.ok(unsettled.kind === 'unknown' && unsettled.ended?.stopped === 'unresolved', JSON.stringify(unsettled));
  addSent(a, { send: 'open', state: 'failed', pid: bystander.pid, startedAt: row?.startedAt, at: new Date().toISOString() });
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
});

// Check 20: a worker that passes the locked descriptor on faster than anyone can list processes.
/** Leaves its group, then writes "pid device:inode" for the descriptor it inherited, each time from a new process once $D/churn exists. */
const RELAY = `/usr/bin/perl -MPOSIX -e '
  setsid() or die; open my $h, "+<&=3" or die; my $start = time;
  while (time - $start < 60 && ! -e "$D/end") {
    my @s = stat($h); open W, ">>$D/writes"; print W "$$ $s[0]:$s[1]\\n"; close W;
    select undef, undef, undef, .02;
    if (-e "$D/churn") { my $parent = $$; my $n = fork(); die unless defined $n; exit if $n; while (getppid() == $parent) { select undef, undef, undef, .001 } }
  }' &
until [ -s "$D/writes" ]; do sleep .02; done; exit 7`;
for (const lost of ['nothing', 'tree.lock', 'both names'] as const) {
  test(`a result does not count while a detached worker hands the lock from process to process: lost ${lost}`, async () => {
    const a = await attempt(RELAY);
    const p = a.launch();
    await until(() => hasResult(a), 'the result');
    const claim = claimOf(a), ended = { at: resultAt(a), code: 7, stopped: false };
    const writes = () => readFileSync(a.at('writes'), 'utf8').trim().split('\n').map((line) => line.split(' '));
    try {
      writeFileSync(a.at('churn'), '');
      if (lost === 'tree.lock') rmSync(a.at('tree.lock'));
      if (lost === 'both names') unname(a);
      else {
        await spared(p.pid); // the supervisor waits as well
        assertUnfinished(await files.observe(a), ended, /exit 7.*not over/);
        kill(p.pid);
      }
      await p.done;
      const signalled: number[] = [];
      const reader = withLookups({ signal: (pid) => { signalled.push(pid); return false; } });
      // A listing that succeeds and still misses the worker.
      const missed = withLookups({ lockHoldersOf: async () => [] });
      for (const look of [() => reader.observe(a), () => reader.revoke(a, 'late'), () => reader.forceStop(a), () => missed.observe(a)]) {
        const before = writes().length;
        const found = await look();
        await until(() => writes().length > before + 2, 'more writes');
        assert.ok(new Set(writes().slice(before).map(([pid]) => pid)).size > 1, 'by one process after another');
        assert.deepEqual([...new Set(writes().slice(before).map(([, id]) => id))], [claim.treeLock], 'which hold the locked file');
        assertUnfinished(found, ended, /./);
      }
      assert.deepEqual(signalled, []);
      // Once it stays in one process, that is found, at the position of the original descriptor.
      rmSync(a.at('churn'));
      await sleep(200);
      const last = Number(writes().at(-1)![0]);
      assert.ok((await inheritorsOf(a, claim)).includes(last));
      assertUnfinished(await files.observe(a), ended, new RegExp(`process ${last} came from this step`));
    } finally { a.finish(); }
    let over = await settled(a);
    if (lost === 'both names') {
      await until(async () => (over = await files.observe(a)).kind === 'unknown', 'the worker to end');
      assertUnfinished(over, ended, NAMELESS);
      over = await restarted.observe(a);
    }
    assert.ok(over.kind === 'completed', JSON.stringify(over));
    assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended });
  });
}

// Check 21: a target is asked again right before its signal.
/** Writes its PID to $D/worker. Leaves its group when $D/leave appears, and says so with $D/left. Deaf to TERM and HUP. Exits 7 at $D/end. */
const LEAVER = `/usr/bin/perl -MPOSIX -e '$SIG{TERM} = $SIG{HUP} = "IGNORE"; open F, ">$D/worker"; print F $$; close F;
  for (1..2400) { if (! -e "$D/left" && -e "$D/leave") { setsid() or die; open F, ">$D/left"; close F } exit 7 if -e "$D/end"; select undef, undef, undef, .025 }'`;
/** In the supervisor: the worker leaves the group after it was listed, before the lock's holders are read for a stop. */
const LEAVES_DURING_LOOKUP = FAULT(`const spawn = cp.spawn; cp.spawn = (f, ...rest) => { const dir = process.argv[2];
  if (f === '/usr/sbin/lsof' && fs.existsSync(dir + '/stop.json') && !fs.existsSync(dir + '/leave')) { fs.writeFileSync(dir + '/leave', ''); for (let n = 0; n < 500 && !fs.existsSync(dir + '/left'); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
  return spawn(f, ...rest); };`);
/** In the supervisor: `what` fails while $D/blind exists. */
const BLIND = (what: string) => FAULT(`const spawn = cp.spawn; cp.spawn = (f, args, ...rest) => fs.existsSync(process.argv[2] + '/blind') && f === '/bin/ps' && ${what} ? spawn('/bin/sh', ['-c', 'echo injected >&2; exit 1'], ...rest) : spawn(f, args, ...rest);`);
async function workerOf(a: Attempt) {
  await until(() => existsSync(a.at('worker')) && readFileSync(a.at('worker'), 'utf8'), 'the worker');
  const worker = Number(readFileSync(a.at('worker'), 'utf8'));
  return worker;
}

test('a worker that leaves the group while a stop looks at it is spared, by the supervisor and by a forced stop', async () => {
  const start = `${LEAVER} &\nuntil [ -s "$D/worker" ]; do sleep .02; done; exit 7`;
  for (const by of ['supervisor', 'forced stop'] as const) {
    const a = await attempt(start);
    const p = a.launch({ preload: LEAVES_DURING_LOOKUP });
    const worker = await workerOf(a);
    await until(() => hasResult(a), 'the result');
    const ended = { at: resultAt(a), code: 7, stopped: false };
    assert.equal((await ps(worker))?.pgid, p.pid, 'a target when it is listed');
    groups.add(worker);
    if (by === 'supervisor') await files.requestStop(a);
    else {
      kill(p.pid);
      await p.done;
      let looks = 0;
      // The first look is only an observation, the second chooses the targets.
      const late = withLookups({
        lockHoldersOf: async (...args) => {
          if (++looks === 2) { writeFileSync(a.at('leave'), ''); await until(() => existsSync(a.at('left')), 'it to leave'); }
          return macProcesses.lockHoldersOf(...args);
        },
      });
      await late.forceStop(a);
      assert.ok(looks >= 2);
      assert.ok(sentTo(a).length >= 2 && sentTo(a).every((r) => r.state === 'sending' || r.state === 'failed'), 'it was chosen, then withheld');
    }
    await until(() => existsSync(a.at('left')), 'it to leave');
    await spared(worker);
    assert.equal((await ps(worker))?.pgid, worker);
    assertUnfinished(await files.observe(a), ended, new RegExp(`process ${worker} came from this step but runs apart from it`));
    a.finish();
    const over = await settled(a);
    assert.ok(over.kind === 'completed', JSON.stringify(over));
    assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', ...ended }, by);
  }
});

test('a failed lookup stops nothing, not even the command, and the stop goes on once it works', async () => {
  for (const apart of [false, true]) {
    const a = await attempt(`exec ${LEAVER}`);
    const p = a.launch({ preload: BLIND('true') });
    const worker = await workerOf(a);
    if (apart) { writeFileSync(a.at('leave'), ''); await until(() => existsSync(a.at('left')), 'it to leave'); groups.add(worker); }
    assert.equal((await ps(worker))?.pgid, apart ? worker : p.pid);
    writeFileSync(a.at('blind'), '');
    await files.requestStop(a);
    await spared(worker);
    await sleep(1000);
    const blind = await files.observe(a);
    assert.ok(blind.kind === 'alive' && !blind.orphaned && !blind.ended, JSON.stringify(blind));
    assert.match(reasonOf(blind), /could not be read: injected.*Nothing is stopped until that is known/);
    rmSync(a.at('blind'));
    if (apart) {
      await until(() => p.output().includes(`Stopping, but process ${worker} came from this step but runs apart from it`), 'the notice in the window');
      await spared(worker);
      a.finish();
    }
    assert.equal(await p.done, apart ? 7 : 137);
    assert.deepEqual(facts(await files.observe(a)), apart ? { kind: 'completed', code: 7, stopped: false } : { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
  }
});

test('a target that cannot be checked again is not signalled, and the reason says so', async () => {
  const a = await attempt(`exec ${LEAVER}`);
  const p = a.launch({ preload: BLIND(`args[0] === '-p'`) });
  const worker = await workerOf(a);
  writeFileSync(a.at('blind'), '');
  const why = new RegExp(`process ${worker} is not stopped, because Rails cannot check that it still belongs to this step`);
  await files.requestStop(a);
  await until(() => why.test(p.output()), 'the notice in the window');
  await spared(worker);
  const unchecked = withLookups({ isUnchanged: async () => { throw new Error('ps failed'); } });
  const found = await unchecked.forceStop(a);
  assert.ok(found.kind === 'alive', JSON.stringify(found));
  assert.match(reasonOf(found), why);
  assert.equal(alive(worker), true);
  assert.deepEqual(sentTo(a).map((r) => r.state), ['sending', 'failed']);
  rmSync(a.at('blind'));
  assert.equal(await p.done, 137);
  assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true });
});

test('a worker that moved the position of its inherited lock is not proven, so a forced stop spares it', async () => {
  const a = await attempt(`/usr/bin/perl -MPOSIX -e 'POSIX::lseek(3, 42, 0); open F, ">$D/worker"; print F $$; close F; for (1..2400) { exit if -e "$D/end"; select undef, undef, undef, .025 }' &\nuntil [ -s "$D/worker" ]; do sleep .02; done; exit 7`);
  const p = a.launch();
  const worker = await workerOf(a);
  await until(() => hasResult(a), 'the result');
  const ended = { at: resultAt(a), code: 7, stopped: false };
  kill(p.pid);
  await p.done;
  assert.ok((await holdersOf(a)).includes(worker) && !(await inheritorsOf(a)).includes(worker));
  assertUnfinished(await files.forceStop(a), ended, new RegExp(`process ${worker} holds the lock file of this step, but nothing shows that this step started it`));
  assert.equal(alive(worker), true);
  a.finish();
  assert.deepEqual(facts(await settled(a)), { kind: 'completed', code: 7, stopped: false });
});

// Check 22: the system can write a part of the result and report no error.
/** While $D/full exists, the result is cut to `bytes`, or with `once` only the first time. Keeps what should have been written, and counts the tries. */
const SHORT = (bytes: number, once: boolean) => FAULT(`const write = fs.writeSync; let cut = false; fs.writeSync = (fd, data, ...rest) => {
  if (typeof data !== 'string' || !data.includes('"kind":"exited"')) return write(fd, data, ...rest);
  fs.appendFileSync(process.argv[2] + '/tries', data + '\\n');
  if (${once} ? cut : !fs.existsSync(process.argv[2] + '/full')) return write(fd, data, ...rest);
  cut = true; return ${bytes} ? write(fd, data.slice(0, ${bytes}), ...rest) : 0; };`);

test('a result that is written only in part is written again, the same, before its supervisor lets go', async () => {
  for (const [bytes, once] of [[18, true], [18, false], [0, false]] as const) {
    const a = await attempt(LOOP);
    const p = a.launch({ preload: SHORT(bytes, once) });
    await a.started();
    const tries = () => readFileSync(a.at('tries'), 'utf8').trim().split('\n');
    if (!once) writeFileSync(a.at('full'), '');
    a.finish();
    if (!once) {
      await until(() => p.output().includes(`only ${bytes} of`), 'the notice in the window');
      await sleep(2500);
      assert.equal(alive(p.pid), true, 'the only one that knows the result');
      assert.ok(tries().length >= 2 && tries().length <= 5, `it tries about once a second: ${tries().length}`);
      const waiting = await files.observe(a);
      assert.ok(waiting.kind === 'alive' && !waiting.orphaned, JSON.stringify(waiting));
      assert.match(reasonOf(waiting), /exit 7.*cannot be saved.*tries again/);
      rmSync(a.at('full'));
    }
    assert.equal(await p.done, 7);
    assert.equal(new Set(tries()).size, 1, 'the same result every time');
    assert.equal(readFileSync(a.at('completion.json'), 'utf8'), tries()[0]);
    const over = await files.observe(a);
    assert.ok(over.kind === 'completed', JSON.stringify(over));
    assert.deepEqual({ ...facts(over), at: over.at }, { kind: 'completed', at: (JSON.parse(tries()[0]) as { at: string }).at, code: 7, stopped: false });
  }
  // With its recorder gone, a part stays a part.
  const a = await attempt(LOOP);
  const p = a.launch({ preload: SHORT(18, false) });
  await a.started();
  writeFileSync(a.at('full'), '');
  a.finish();
  await until(() => p.output().includes('only 18 of'), 'the notice in the window');
  kill(p.pid);
  await p.done;
  assert.deepEqual(facts(await files.observe(a)), { kind: 'unknown', reason: 'completion.json is incomplete or damaged', noSurvivorsSeen: true });
});

// Check 23: a line of signals.log that was cut short.
/** Cuts what this process adds to signals.log to `size(record)` bytes, or leaves it whole. */
async function withShortLog(size: (record: Sent) => number | undefined, run: () => Promise<void>) {
  const { writeSync } = fs;
  fs.writeSync = ((fd: number, data: unknown, ...rest: unknown[]) => {
    const whole = writeSync as (...args: unknown[]) => number;
    const record = typeof data === 'string' && data.includes('"send"') ? JSON.parse(data) as Sent : undefined;
    const cut = record && size(record);
    return whole(fd, cut === undefined ? data : (data as string).slice(0, cut), ...rest);
  }) as typeof fs.writeSync;
  syncBuiltinESMExports();
  try { await run(); } finally { fs.writeSync = writeSync; syncBuiltinESMExports(); }
}
/** The lines of signals.log that are whole. */
const wholeSent = (a: Attempt) => readFileSync(a.at('signals.log'), 'utf8').split('\n').flatMap((line) => { try { return [JSON.parse(line) as Sent]; } catch { return []; } });

test('a line cut short in the log of signals does not hide the next stop, also after a restart of Rails', async () => {
  for (const torn of ['{"attempt":"a1","send":"interrupted', '\n{"attempt":"a1","send":"interrup', '']) {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    process.kill(p.pid, 'SIGSTOP');
    writeFileSync(a.at('signals.log'), torn, { flag: 'a' });
    await files.forceStop(a);
    assert.equal(alive(worker), false);
    assert.equal(await p.done, 137);
    assert.deepEqual(wholeSent(a).filter((r) => r.pid === worker).map((r) => r.state), ['sending', 'accepted']);
    for (const reader of [files, createAttemptFiles()]) assert.deepEqual(facts(await reader.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true }, JSON.stringify(torn));
  }
});

test('a signal whose record is not whole is not sent, and an ending that follows is the command\'s own', async () => {
  // One byte short is the most that can look whole.
  for (const short of [20, -1]) {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    process.kill(p.pid, 'SIGSTOP');
    await withShortLog((r) => (r.state === 'sending' ? short : undefined), async () => {
      const found = await files.forceStop(a);
      assert.ok(found.kind === 'alive', JSON.stringify(found));
      assert.match(reasonOf(found), new RegExp(`process ${worker} is not stopped, because Rails cannot record the signal.*only \\d+ of \\d+ bytes`));
    });
    assert.equal(alive(worker), true);
    rmSync(a.at('stop.json'));
    process.kill(p.pid, 'SIGCONT');
    a.finish();
    assert.equal(await p.done, 7);
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 7, stopped: false });
  }
});

test('an outcome that is cut short is written again, and stays open only when that never works', async () => {
  for (const recovers of [true, false]) {
    const a = await attempt(LOOP);
    const p = a.launch();
    const worker = await a.started();
    process.kill(p.pid, 'SIGSTOP');
    let cuts = 0;
    await withShortLog((r) => (r.state === 'accepted' && r.pid === worker && (cuts++ < 2 || !recovers) ? 30 : undefined), async () => { await files.forceStop(a); });
    assert.ok(cuts > 2);
    assert.equal(await p.done, 137);
    const found = await createAttemptFiles().observe(a);
    if (recovers) { assert.deepEqual(facts(found), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true }); continue; }
    assert.ok(found.kind === 'unknown' && found.ended?.stopped === 'unresolved' && found.ended.code === 137, JSON.stringify(found));
    const [sending] = wholeSent(a).filter((r) => r.pid === worker);
    addSent(a, { ...sending, state: 'accepted', at: new Date().toISOString() });
    assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 137, signal: 'SIGKILL', stopped: true }, 'a late outcome settles it');
  }
});

// Check 24: only a termination that was accepted before the command ended makes its ending a stop.
/** Suspends itself, deaf to TERM and HUP, and exits 0 once something wakes it. One process, no children. */
const SLEEPER = `exec /usr/bin/perl -e '$SIG{TERM} = $SIG{HUP} = "IGNORE"; open F, ">$D/starts"; print F "$$\\n"; close F; kill "STOP", $$; open W, ">$D/awake"; close W; exit 0'`;
/** The supervisor's signals that match `accepted` really go out, the others are refused. Each is noted in $D/sent. */
const ACCEPTS = (accepted: RegExp) => FAULT(`const kill = process.kill.bind(process); process.kill = (pid, name) => { if (name === 0) return kill(pid, name);
  const ok = ${accepted}.test(name); fs.appendFileSync(process.argv[2] + '/sent', pid + ' ' + name + ' ' + ok + '\\n'); if (!ok) throw fail('EPERM'); return kill(pid, name); };`);

test('a stop wakes a suspended command only after it was asked to end, and waking it alone is no stop', async () => {
  for (const [accepted, stopped] of [[/./, true], [/HUP|CONT/, true], [/CONT/, false], [/^$/, false]] as const) {
    const a = await attempt(SLEEPER);
    const p = a.launch({ preload: ACCEPTS(accepted) });
    const command = await a.started();
    const isSuspended = () => spawnSync('/bin/ps', ['-p', String(command), '-o', 'stat='], { encoding: 'utf8' }).stdout.startsWith('T');
    await until(isSuspended, 'the command to suspend itself');
    await files.requestStop(a);
    const sent = () => (existsSync(a.at('sent')) ? readFileSync(a.at('sent'), 'utf8').trim().split('\n') : []);
    if (!stopped) {
      // Two rounds: nothing that the first one left behind wakes it either.
      await until(() => existsSync(a.at('awake')) || sent().filter((line) => line.includes('SIGHUP')).length > 1, 'two refused rounds');
      assert.equal(existsSync(a.at('awake')), false, 'nobody asked it to end, so nobody wakes it');
      assert.equal(isSuspended(), true);
      assert.ok(sent().every((line) => line.endsWith('false')), sent().join());
      process.kill(command, 'SIGCONT');
    }
    assert.equal(await p.done, 0);
    if (stopped) assert.deepEqual(sent(), [`${command} SIGTERM ${accepted.test('SIGTERM')}`, `${command} SIGHUP true`, `${command} SIGCONT true`]);
    for (const reader of [files, createAttemptFiles()]) assert.deepEqual(facts(await reader.observe(a)), { kind: 'completed', code: 0, stopped }, String(accepted));
  }
});

test('a forced stop counts when it was sent before the command ended, not when it was only prepared or confirmed then', async () => {
  for (const first of ['send', 'exit'] as const) {
    const a = await attempt('/bin/sleep 60 &\necho "$$ $!" > "$D/ids"\nwait "$!"\nexit 0');
    const p = a.launch({ preload: DENIED });
    await until(() => existsSync(a.at('ids')) && readFileSync(a.at('ids'), 'utf8').endsWith('\n'), 'the worker');
    const [command, worker] = readFileSync(a.at('ids'), 'utf8').trim().split(' ').map(Number);
    let before = '', killed = 0;
    const changed = withLookups({
      // The worker is stopped first. Its end lets the command end by itself.
      listProcesses: async () => (await macProcesses.listProcesses()).sort((x, y) => Number(y.pid === worker) - Number(x.pid === worker)),
      isUnchanged: async (target) => {
        if (target.pid === worker && first === 'exit') {
          assert.deepEqual(sentTo(a).map((r) => [r.pid, r.state]), [[worker, 'sending']], 'the signal is prepared');
          assert.equal(hasResult(a), false);
          process.kill(command, 'SIGKILL');
          await until(() => hasResult(a), 'the result');
        }
        return macProcesses.isUnchanged(target);
      },
      signal: async (pid, name) => {
        if (pid !== worker) return macProcesses.signal(pid, name);
        killed++;
        before = readFileSync(a.at('completion.json'), 'utf8');
        const accepted = macProcesses.signal(pid, name);
        await until(() => hasResult(a), 'the result'); // so the outcome is always recorded after it
        return accepted;
      },
    });
    const found = await changed.forceStop(a);
    await p.done;
    assert.equal(killed, 1);
    assert.equal(before !== '', first === 'exit', 'the order that this case is about');
    const at = resultAt(a);
    const outcome = sentTo(a).find((r) => r.pid === worker && r.state === 'accepted');
    assert.ok(outcome && Date.parse(outcome.at) >= Date.parse(at));
    const ending = first === 'send' ? { code: 0, stopped: true } : { code: 137, signal: 'SIGKILL', stopped: false };
    for (const seen of [found, await files.observe(a), await createAttemptFiles().observe(a)]) {
      assert.ok(seen.kind === 'completed', JSON.stringify(seen));
      assert.deepEqual({ ...facts(seen), at: seen.at }, { kind: 'completed', at, ...ending }, first);
    }
  }
});

test('what came first is told by a clock that nobody sets, finer than the time of day', async () => {
  const a = await attempt('exit 5');
  assert.equal(await a.launch().done, 5);
  const { at, tick } = JSON.parse(readFileSync(a.at('completion.json'), 'utf8')) as { at: string; tick: number };
  const shifted = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
  const log = readFileSync(a.at('signals.log'), 'utf8');
  // The same millisecond, and a clock that was set an hour back or forward in between.
  for (const shown of [at, shifted(-3_600_000), shifted(3_600_000)]) {
    for (const [sent, stopped] of [[tick - 1, true], [tick + 1, false]] as const) {
      writeFileSync(a.at('signals.log'), log);
      const send = { send: 'x', pid: 99_999, startedAt: 0, at: shown };
      addSent(a, { ...send, state: 'sending', tick: tick - 2 });
      const open = await files.observe(a);
      assert.ok(open.kind === 'unknown' && open.ended?.stopped === 'unresolved' && open.ended.code === 5, JSON.stringify(open));
      addSent(a, { ...send, state: 'accepted', at: shifted(9_000_000), tick: sent });
      assert.deepEqual(facts(await createAttemptFiles().observe(a)), { kind: 'completed', code: 5, stopped });
      // Prepared only after the end: no outcome is needed to tell.
      writeFileSync(a.at('signals.log'), log);
      addSent(a, { ...send, state: 'sending', tick: tick + 1 });
      assert.deepEqual(facts(await files.observe(a)), { kind: 'completed', code: 5, stopped: false });
    }
  }
});

test('a kill sent in the very moment that was recorded for the end leaves the stop open, unless another one was sent earlier', async () => {
  for (const [script, code, ending] of [
    ['exit 0', 0, { code: 0 }],
    ['kill -KILL $$', 137, { code: 137, signal: 'SIGKILL' }],
  ] as const) {
    const a = await attempt(script);
    assert.equal(await a.launch().done, code);
    const { at, tick } = JSON.parse(readFileSync(a.at('completion.json'), 'utf8')) as { at: string; tick: number };
    const log = readFileSync(a.at('signals.log'), 'utf8');
    const target = { pid: 99_999, startedAt: 0, at };
    const sending = { ...target, send: 'x', state: 'sending', tick: tick - 5 };
    const accepted = (by: number) => ({ ...target, send: 'x', state: 'accepted', tick: tick + by });
    const earlier = [{ ...target, send: 'y', state: 'sending', tick: tick - 9 }, { ...target, send: 'y', state: 'accepted', tick: tick - 3 }];
    // A target that is still listed settles only a send without an outcome, not the order of one that was accepted.
    const listed = withLookups({ listProcesses: async () => [...await macProcesses.listProcesses(), { pid: 99_999, ppid: 1, pgid: 99_999, startedAt: 0, args: 'sleep' }] });
    for (const [name, records, stopped] of [
      ['the same moment', [sending, accepted(0)], 'unresolved'],
      ['the same moment, its outcome recorded twice', [sending, accepted(0), accepted(0)], 'unresolved'],
      ['just before', [sending, accepted(-1), accepted(-1)], true],
      ['just after', [sending, accepted(1), accepted(1)], false],
      ['the same moment, then one sent earlier', [sending, accepted(0), ...earlier], true],
      ['one sent earlier, then the same moment', [...earlier, sending, accepted(0)], true],
    ] as const) {
      writeFileSync(a.at('signals.log'), log);
      for (const r of records) addSent(a, r);
      for (const seen of [await files.observe(a), await files.observe(a), await createAttemptFiles().observe(a), await listed.observe(a), await files.forceStop(a), await files.revoke(a, 'x')]) {
        if (stopped === 'unresolved') {
          assert.ok(seen.kind === 'unknown', `${name}: ${JSON.stringify(seen)}`);
          assert.deepEqual(seen.ended, { at, ...ending, stopped }, name);
          assert.match(seen.reason, /same moment.*cannot tell which came first/, name);
        } else {
          assert.ok(seen.kind === 'completed', `${name}: ${JSON.stringify(seen)}`);
          assert.deepEqual({ ...facts(seen), at: seen.at }, { kind: 'completed', at, ...ending, stopped }, name);
        }
      }
    }
  }
});

// What a step owes: wait for what it starts, end it, or hand it over.
test('a service that a step hands over is no longer its work: the step is over at once and no stop touches it', async () => {
  // As the prompt says it, in the shells that a script and an agent's tools use.
  for (const shell of ['/bin/bash', '/bin/zsh']) {
    const a = await attempt(`cd "$D"; ${shell} hand-over.sh; until [ -s "$D/worker" ]; do sleep .02; done; exit 0`);
    writeFileSync(a.at('hand-over.sh'), `${HAND_OVER.replace('<command>', `"${process.execPath}" service.cjs`)}\n`);
    writeFileSync(a.at('service.cjs'), `require('fs').writeFileSync('worker', String(process.pid)); setTimeout(() => {}, 60_000)`);
    const p = a.launch();
    const service = await workerOf(a);
    groups.add(service);
    assert.equal(await p.done, 0, shell);
    assert.equal(alive(service), true);
    const over = { kind: 'completed', code: 0, stopped: false };
    assert.deepEqual(facts(await files.observe(a)), over, shell);
    await files.requestStop(a);
    assert.deepEqual(facts(await files.forceStop(a)), over, shell);
    assert.equal(alive(service), true);
    kill(service);
  }
});

test('inside a real terminal: the command owns it, a closed window is a real ending, and a thawed server starts work once', async () => {
  // tmux puts its socket at most about 100 characters deep.
  const home = mkdtempSync('/tmp/rails-sup-');
  const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
  let patience = 10_000;
  const tmux = (...args: string[]) => spawnSync('tmux', ['-f', '/dev/null', '-S', path.join(home, 's'), ...args], { encoding: 'utf8', timeout: patience, killSignal: 'SIGKILL', env });
  const open = (a: Attempt) => tmux('-N', 'new-window', '-d', '-P', '-F', '#{window_id} #{pane_id} #{pane_pid}', '-t', 'run:', process.execPath, SUPERVISOR, a.dir, a.attemptId);
  let server = 0;
  try {
    tmux('new-session', '-d', '-s', 'run', '/bin/cat', ';', 'set-option', '-g', 'remain-on-exit', 'on');
    server = Number(tmux('display-message', '-p', '#{pid}').stdout);
    assert.ok(server > 1);

    const typed = await attempt('tty -s || exit 99; ps -o pgid=,tpgid= -p $$ > "$D/fg"; echo $$ >> "$D/starts"; read -r line; [ "$line" = typed ] && exit 3; exit 98');
    const [, pane, pid] = open(typed).stdout.trim().split(' ');
    await typed.started();
    const [group, foreground] = readFileSync(typed.at('fg'), 'utf8').trim().split(/\s+/);
    assert.equal(group, foreground, 'it can read the terminal and receives Ctrl-C');
    const running = await files.observe(typed);
    assert.deepEqual(facts(running), { kind: 'alive', orphaned: false, pane: { id: pane, pid: Number(pid) } });
    tmux('send-keys', '-t', pane, 'typed', 'Enter');
    await until(() => hasResult(typed), 'the typed line');
    assert.deepEqual(facts(await settled(typed)), { kind: 'completed', code: 3, stopped: false });

    const closed = await attempt(LOOP);
    const [window] = open(closed).stdout.trim().split(' ');
    const worker = await closed.started();
    tmux('kill-window', '-t', window);
    await until(() => hasResult(closed), 'the result of the closed window');
    assert.deepEqual(facts(await settled(closed)), { kind: 'completed', code: 129, signal: 'SIGHUP', stopped: false });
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
    assert.equal((await settled(repeated)).kind, 'completed');
  } finally {
    if (server > 1) { try { process.kill(server, 'SIGCONT'); } catch { /* ended */ } tmux('kill-server'); }
    rmSync(home, { recursive: true, force: true });
  }
});
