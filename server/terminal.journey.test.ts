// What an owner sees and does with a run's terminal through the HTTP API: its state, how to attach, rename and reconnect, while the
// real engine runs real steps on a private tmux server. Whatever happens to the terminal, the run's own file stays byte for byte as it
// was, its steps keep their processes, and Rails never touches a server that took the place of the run's own.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { TestContext } from 'node:test';
import express from 'express';
import type { RunView, TerminalView } from '../shared/api';
import { resumePlan } from '../shared/recovery';
import type { Run } from '../shared/types';
import { apiErrorHandler, createApi, toRunView } from './api';
import { dueEffects } from './domain/attempt';
import type { WorkloadPort } from './interfaces';
import { until } from './testing/contracts';
import { linesOf, reader } from './testing/privateTmux';
import { agent, assertFinished, journey, over, script, split, working, type Stage } from './testing/journey';

const terminals = { terminals: true };

/** The API of the stage's current boot, also after a restart. */
async function api(t: TestContext, s: Stage) {
  const app = () => express().use(express.json()).use('/api', createApi({ store: s.store, broker: s.broker, runs: s.engine, terminals: s.access })).use(apiErrorHandler);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => app()(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return async <T = TerminalView>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const reply = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: reply.status, body: (await reply.json()) as T };
  };
}
type Call = Awaited<ReturnType<typeof api>>;

const runFile = (s: Stage, id: string) => path.join(s.store.runDir(id), 'run.json');
const bytes = (s: Stage, id: string) => readFileSync(runFile(s, id));
const sessionName = (s: Stage, id: string) => s.tmux.tmux('list-sessions', '-F', '#{@rails_run} #{session_name}').split('\n').find((l) => l.startsWith(`${id} `))?.slice(id.length + 1);
const sessionNames = (s: Stage) => s.tmux.tmux('list-sessions', '-F', '#{session_name}').split('\n');

/** Syncs until the API shows what holds. */
async function seen(s: Stage, call: Call, id: string, holds: (v: TerminalView) => boolean, what: string): Promise<TerminalView> {
  let view!: TerminalView;
  await until(async () => { await s.access.sync(); view = (await call("GET", `/runs/${id}/terminal`)).body; return holds(view); }, what).catch((err: Error) => { throw new Error(`${err.message}: ${JSON.stringify(view)}`); });
  return view;
}
/** Asks the API until it shows what holds, as the run page does every few seconds. Nothing else: no sync, no other call. */
async function viewed(call: Call, id: string, holds: (v: TerminalView) => boolean, what: string): Promise<TerminalView> {
  let view!: TerminalView;
  await until(async () => { view = (await call('GET', `/runs/${id}/terminal`)).body; return holds(view); }, what).catch((err: Error) => { throw new Error(`${err.message}: ${JSON.stringify(view)}`); });
  return view;
}
const saved = (s: Stage, id: string) => JSON.parse(readFileSync(path.join(s.store.runDir(id), 'terminal.json'), 'utf8'));
async function scriptRunning(s: Stage, name: string): Promise<{ id: string; pid: number; run: Run }> {
  const id = await s.start([script(name)]);
  const run = await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers(name) === 1, 'the step works');
  return { id, pid: s.pids(name)[0], run };
}

journey('rename while the socket is gone: 200, kept across a restart, and shown once reconnect made the same server listen again; the step is untouched', async (s) => {
  const call = await api(s.t, s);
  const { id, pid } = await scriptRunning(s, 'w');
  const connected = await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  assert.match(connected.attachCommand ?? '', /^tmux -N -S \S+ if-shell -F .* "attach-session -t '\\\$\d+'"/, 'the attach command names the session by its id, on that server');
  assert.deepEqual(connected.actions, ['attach']);
  const server = s.tmux.serverPid(), before = bytes(s, id), updatedAt = (await s.run(id)).updatedAt;

  await s.tmux.lose();
  const renamed = await call('POST', `/runs/${id}/rename`, { name: '  Fix login #1  ' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.body.name && { text: renamed.body.name.text, revision: renamed.body.name.revision }, { text: 'Fix login #1', revision: 1 });
  const lost = await seen(s, call, id, (v) => v.state === 'disconnected', 'the loss to be seen');
  assert.deepEqual([lost.actions, lost.attachCommand, lost.name?.applied], [['reconnect'], undefined, false], 'no attach command for a server that is not proven now');
  assert.match(lost.reason!, /The steps go on: .*Reconnect makes this very server listen again/);
  assert.ok(lost.nextCheckAt && Date.parse(lost.nextCheckAt) > Date.parse(lost.checkedAt!), 'it says when Rails looks again');

  s.engine = s.boot(); // a restart of Rails
  const after = (await call('GET', `/runs/${id}/terminal`)).body;
  assert.deepEqual([after.name?.text, after.name?.applied, after.state], ['Fix login #1', false, 'disconnected'], 'the name and what was seen survive the restart');

  const back = await call('POST', `/runs/${id}/terminal/reconnect`);
  assert.equal(back.status, 200);
  assert.deepEqual([back.body.state, back.body.name?.applied, s.tmux.serverPid()], ['connected', true, server], 'the same server listens again');
  assert.equal(sessionName(s, id), 'Fix login #1', 'a # is shown as it was typed');
  assert.deepEqual([s.pids('w'), s.writers('w')], [[pid], 1], 'the step keeps its one process');
  assert.ok(bytes(s, id).equals(before), 'run.json is byte for byte as it was');
  assert.equal((await s.run(id)).updatedAt, updatedAt);
  assert.match((await call<{ name?: string }[]>('GET', '/runs')).body.find((r) => 'id' in r && r.id === id)?.name ?? '', /^Fix login #1$/);

  s.go('w');
  assert.equal((await s.reach(id, over, 'the step ends')).status, 'done');
}, terminals);

journey('a replacement with the same session id keeps its own name, gets no repair and no attach, and the failed run still resumes with the version it showed', async (s) => {
  const call = await api(s.t, s);
  const id = await s.start([script('bad', 3)]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running', 'the step works');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  s.go('bad');
  const failed = await s.reach(id, over, 'the run fails');
  assert.equal(failed.status, 'failed');
  const before = bytes(s, id);

  await s.tmux.replace('other');
  const intruder = s.tmux.serverPid();
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'stolen' })).status, 200);
  const replaced = await seen(s, call, id, (v) => v.state === 'replaced', 'the replacement to be seen');
  assert.deepEqual([replaced.actions, replaced.attachCommand, replaced.name?.applied], [[], undefined, false]);
  assert.match(replaced.reason!, /That other server is not repaired, renamed or typed into\. The steps go on/);
  const refused = await call<{ error: string }>('POST', `/runs/${id}/terminal/reconnect`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /There is nothing to reconnect to/);
  await s.access.sync();
  assert.deepEqual([sessionNames(s), s.tmux.serverPid(), await s.tmux.strayKeys()], [['other'], intruder, []], 'the other server is as it was');
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'x'.repeat(81) })).status, 400);
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'a\u0007b' })).status, 400);
  assert.ok(bytes(s, id).equals(before), 'run.json is byte for byte as it was');

  const resumed = await s.engine.resume(id, { expectedUpdatedAt: failed.updatedAt });
  assert.equal(resumed.status, 'running', 'the version the owner saw is still the current one');
}, terminals);

journey('three renames while the server is frozen: the last one is shown, and the late answer for the first changes nothing', async (s) => {
  const call = await api(s.t, s);
  const { id, pid } = await scriptRunning(s, 'w');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  const before = bytes(s, id);
  await s.tmux.freeze();
  for (const name of ['first', 'second', 'third']) assert.equal((await call('POST', `/runs/${id}/rename`, { name })).status, 200);
  const waiting = (await call('GET', `/runs/${id}/terminal`)).body;
  assert.deepEqual(waiting.name && [waiting.name.text, waiting.name.revision, waiting.name.applied], ['third', 3, false]);
  // The engine does not wait for the terminal.
  const started = Date.now();
  await s.engine.tick();
  assert.ok(Date.now() - started < 1000, `an engine pass took ${Date.now() - started} ms`);
  await s.tmux.thaw();
  const shown = await seen(s, call, id, (v) => v.name?.applied === true, 'the latest name to be shown');
  assert.deepEqual([shown.name?.text, shown.name?.revision, sessionName(s, id)], ['third', 3, 'third']);
  await s.access.sync();
  assert.equal(sessionName(s, id), 'third', 'a late first or second rename changes nothing');
  assert.deepEqual([s.pids('w'), s.writers('w')], [[pid], 1]);
  assert.ok(bytes(s, id).equals(before), 'run.json is byte for byte as it was');
  s.go('w');
}, terminals);

journey('a frozen terminal delays no engine pass, and reconnect answers with the reason and what helps', async (s) => {
  const call = await api(s.t, s);
  const { id } = await scriptRunning(s, 'w');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  await s.tmux.freeze();
  const reconnecting = call('POST', `/runs/${id}/terminal/reconnect`);
  const syncing = s.access.sync();
  const started = Date.now();
  for (let n = 0; n < 3; n++) await s.engine.tick();
  assert.ok(Date.now() - started < 1500, `three engine passes took ${Date.now() - started} ms`);
  const answer = await reconnecting;
  assert.equal(answer.status, 200);
  assert.equal(answer.body.state, 'disconnected');
  assert.match(answer.body.reason!, /suspended\. To let it go on: kill -CONT \d+/);
  await syncing;
  await s.tmux.thaw();
  assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).body.state, 'connected');
  s.go('w');
  assert.equal((await s.reach(id, over, 'the step ends')).status, 'done', 'the step went on all along');
}, terminals);

journey('a name given before any terminal is kept across a restart, and only the latest one is shown on the first open', async (s) => {
  const call = await api(s.t, s);
  const id = await s.start([script('w')]);
  for (const name of ['early', 'late']) assert.equal((await call('POST', `/runs/${id}/rename`, { name })).status, 200);
  const none = (await call('GET', `/runs/${id}/terminal`)).body;
  assert.deepEqual([none.state, none.name?.text, none.name?.applied, none.actions], ['none', 'late', false, []]);
  assert.match(none.reason!, /No step of this run has opened a terminal yet/);
  s.engine = s.boot();
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running', 'the step works');
  const shown = await seen(s, call, id, (v) => v.name?.applied === true, 'the name to be shown');
  assert.deepEqual([shown.state, shown.name?.revision, sessionName(s, id)], ['connected', 2, 'late']);
  assert.equal(s.tmux.tmux('show-options', '-v', '-t', `${shown.attachCommand!.match(/\$\d+/)![0]}:`, '@rails_name_revision'), '2', 'it was sent as the latest revision');
  s.go('w');
}, terminals);

journey('C1: an agent that waits to be closed shows why after a restart, and a reconnect to its own server lets Rails close it at once', async (s) => {
  const call = await api(s.t, s);
  const id = await working(s, 'a');
  const server = s.tmux.serverPid();
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  await s.tmux.lose();
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.reason !== undefined; }, 'the wait to be saved');
  // Rails tries again later each time.
  for (let n = 0; n < 4; n++) { s.skip(70_000); await s.engine.tick(); }
  s.engine = s.boot();
  await s.engine.tick();
  const view = await seen(s, call, id, (v) => v.closes.length === 1 && v.state === 'disconnected', 'the wait to be shown');
  const [close] = view.closes;
  assert.deepEqual([close.index, close.stepName, close.state, close.actions], [0, 'a', 'waiting', ['repair', 'cancel']]);
  assert.match(close.reason!, /^The agent finished its turn and waits to be closed, but its terminal cannot be reached: /);
  assert.ok(Date.parse(close.nextTryAt!) - Date.parse(view.checkedAt!) > 20_000, 'without a wake it would wait a while yet');
  assert.deepEqual([(await s.run(id)).status, s.writers('a')], ['running', 1]);

  const back = await call('POST', `/runs/${id}/terminal/reconnect`);
  assert.deepEqual([back.body.state, s.tmux.serverPid()], ['connected', server]);
  await assertFinished(s, id, 'a');
  assert.deepEqual((await call('GET', `/runs/${id}/terminal`)).body.closes, []);
}, terminals);

journey('R7: an agent whose terminal was replaced by one with the same ids: the API offers Cancel only, and the other server gets no keys and no repair', async (s) => {
  const call = await api(s.t, s);
  const id = await working(s, 'a');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  await s.tmux.replace();
  const intruder = s.tmux.serverPid();
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.state === 'refused'; }, 'the close to be refused');
  s.engine = s.boot();
  const view = await seen(s, call, id, (v) => v.state === 'replaced' && v.closes.length === 1, 'the wait to be shown');
  assert.deepEqual([view.closes[0].state, view.closes[0].actions, view.actions, view.attachCommand], ['refused', ['cancel'], [], undefined]);
  assert.deepEqual([view.closes[0].replaced, view.closes[0].messageSaved], [true, true], 'R7, and the stub hook saved DONE for this turn');
  assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).status, 409);
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'mine' })).status, 200);
  for (let n = 0; n < 3; n++) { await s.engine.tick(); await s.access.sync(); }
  assert.deepEqual([await s.tmux.strayKeys(), s.tmux.serverPid(), sessionNames(s).includes('mine')], [[], intruder, false]);
  assert.deepEqual([(await s.run(id)).status, s.writers('a')], ['running', 1], 'the agent is known to run');
}, terminals);

// Unit 7 check 9 (finished-run-terminal-skipped). Windows are kept after a run is over, for inspection. The timer leaves such runs alone,
// so that it never asks the terminal about the whole archive; looking at one is what has it checked.
journey('a run that is over is checked while it is viewed: an old run finds its kept session, and a lost socket turns attach into Reconnect', async (s) => {
  const id = await s.start([script('x')]);
  await s.reach(id, () => s.writers('x') === 1, 'the step works');
  const call = await api(s.t, s);
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  s.go('x');
  const done = await s.reach(id, over, 'the run ends');
  assert.equal(done.status, 'done');
  // Runs from before attempts had a supervisor: one that is over and one that runs, each with its session on the saved socket.
  for (const [old, status] of [['historic', 'done'], ['control', 'running']] as const) {
    const { attempt: _none, ...rec } = done.history[0];
    await s.store.runs.put({ ...done, execution: undefined, id: old, status, history: [rec], sessionNamespace: s.tmux.socket });
    s.tmux.tmux('new-session', '-d', '-s', `wf-${old}`, 'sleep 90');
  }
  const before = { id: bytes(s, id), historic: bytes(s, 'historic'), names: sessionNames(s).sort() };
  s.engine = s.boot();
  s.skip(70_000);
  const checked = saved(s, id).access.checkedAt;
  for (let n = 0; n < 3; n++) await s.access.sync();
  assert.equal(saved(s, id).access.checkedAt, checked, 'the timer asks nothing about a run that is over');
  assert.equal(existsSync(path.join(s.store.runDir('historic'), 'terminal.json')), false);
  assert.ok((await call('GET', '/runs/control/terminal')).body.attachCommand, 'a run that runs is found by the timer');

  const historic = await viewed(call, 'historic', (v) => v.state === 'connected', 'the old session to be found');
  assert.deepEqual(historic.actions, ['attach']);
  assert.match(historic.attachCommand!, /if-shell -F .* "attach-session -t '\\\$\d+'"/);
  const fresh = await viewed(call, id, (v) => v.checkedAt !== checked, 'the done run to be checked again');
  assert.deepEqual([fresh.state, fresh.actions], ['connected', ['attach']]);

  const server = s.tmux.serverPid();
  s.move('away');
  s.skip(70_000);
  const lost = await viewed(call, id, (v) => v.state === 'disconnected', 'the lost socket to be seen');
  assert.deepEqual([lost.actions, lost.attachCommand], [['reconnect'], undefined]);
  const back = await call('POST', `/runs/${id}/terminal/reconnect`);
  assert.deepEqual([back.status, back.body.state, s.tmux.serverPid()], [200, 'connected', server], 'the very server listens again');
  assert.deepEqual(
    [bytes(s, id).equals(before.id), bytes(s, 'historic').equals(before.historic), sessionNames(s).sort(), s.pids('x').length, (await s.run(id)).updatedAt],
    [true, true, before.names, 1, done.updatedAt], 'nothing is renamed, started again or written to a run');
}, terminals);

// Unit 7 check 10 (replacement-decision-split). Whoever sees first that another server took the place of the binding decides for both.
for (const first of ['reconnect', 'rename']) journey(`a replacement seen by ${first} first: once the original listens again after a restart, the finished turn is refused and nothing is typed`, async (s) => {
  const call = await api(s.t, s);
  const id = await working(s, 'a');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  const original = s.tmux.serverPid();
  s.move('away');
  s.tmux.tmux('new-session', '-d', '-s', 'foreign', ...reader(s.file('stray')));
  const foreign = s.tmux.serverPid();
  assert.notEqual(foreign, original);
  const before = bytes(s, id);
  if (first === 'rename') {
    assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'pending' })).status, 200);
    // No sync or reconnect to rediscover what the rename guard saw.
    const result = await viewed(call, id, (v) => !!v.name?.problem || v.state === 'replaced', 'the rename answer');
    assert.deepEqual([result.state, result.attachCommand], ['replaced', undefined]);
  } else {
    const replaced = await call('POST', `/runs/${id}/terminal/reconnect`);
    assert.deepEqual([replaced.status, replaced.body.state, replaced.body.actions], [200, 'replaced', []]);
  }
  // The other server goes aside, and the original one is back where it was.
  renameSync(s.tmux.socketPath, `${s.tmux.socketPath}.foreign`);
  s.move('back');
  assert.equal(s.tmux.serverPid(), original);

  s.engine = s.boot();
  s.skip(70_000);
  await s.access.sync();
  assert.ok(bytes(s, id).equals(before));
  if (first === 'rename') {
    const view = (await call('GET', `/runs/${id}/terminal`)).body;
    assert.deepEqual(view.name, { text: 'pending', revision: 1, applied: false });
    assert.equal(sessionName(s, id), `wf-${id}`);
  }
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.state === 'refused'; }, 'the close to be refused');
  for (let n = 0; n < 4; n++) { s.skip(70_000); await s.engine.tick(); await s.access.sync(); }
  const view = (await call('GET', `/runs/${id}/terminal`)).body;
  assert.deepEqual([view.state, view.actions, view.attachCommand, view.closes.map((c) => [c.state, c.actions])], ['replaced', [], undefined, [['refused', ['cancel']]]]);
  assert.deepEqual([linesOf(s.file('typed.a')), (await s.run(id)).status, s.writers('a'), s.pids('a').length], [[], 'running', 1, 1], 'one agent, still at its prompt');
  assert.equal((await s.delivery(id)).tries, 0, 'never typed');
  assert.equal(saved(s, id).replaced.length, 1);
  assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).status, 409);
  assert.equal(s.tmux.serverPid(), original, 'the original is not touched either');
  s.move('away');
  renameSync(`${s.tmux.socketPath}.foreign`, s.tmux.socketPath);
  assert.deepEqual([s.tmux.serverPid(), sessionNames(s), await s.tmux.strayKeys()], [foreign, ['foreign'], []], 'the other server is as it was');
}, terminals);

journey('a replacement seen by the close first: once the other server moved aside, after a restart the view says replaced and Reconnect repairs nothing', async (s) => {
  const call = await api(s.t, s);
  const id = await working(s, 'a');
  await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
  const original = s.tmux.serverPid();
  await s.tmux.replace('foreign');
  const foreign = s.tmux.serverPid();
  assert.notEqual(foreign, original);
  s.go('a');
  await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.state === 'refused'; }, 'the close to be refused');
  renameSync(s.tmux.socketPath, `${s.tmux.socketPath}.foreign`);

  s.engine = s.boot();
  s.skip(70_000);
  await s.access.sync();
  const view = (await call('GET', `/runs/${id}/terminal`)).body;
  assert.deepEqual([view.state, view.actions, view.attachCommand, view.closes.map((c) => [c.state, c.actions])], ['replaced', [], undefined, [['refused', ['cancel']]]]);
  const refused = await call<{ error: string }>('POST', `/runs/${id}/terminal/reconnect`);
  assert.equal(refused.status, 409);
  for (let n = 0; n < 3; n++) { s.skip(70_000); await s.engine.tick(); await s.access.sync(); await call('GET', `/runs/${id}/terminal`); }
  assert.equal(existsSync(s.tmux.socketPath), false, 'nothing made the original listen again');
  assert.deepEqual([linesOf(s.file('typed.a')), s.writers('a'), s.pids('a').length, saved(s, id).replaced.length], [[], 1, 1, 1]);
  assert.ok([original, foreign].every((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }), 'both servers still run');
  renameSync(`${s.tmux.socketPath}.foreign`, s.tmux.socketPath);
  assert.deepEqual([s.tmux.serverPid(), sessionNames(s), await s.tmux.strayKeys()], [foreign, ['foreign'], []], 'the other server is as it was');
}, terminals);

for (const [first, prior] of [['none'], ['access'], ['launch'], ['none', 'unreadable'], ['access', 'unreadable'], ['access', 'missing']] as const)
journey(`a later launch after socket loss, replacement seen by ${first}${prior ? `, where the step before was started is ${prior}` : ''}`, async (s) => {
  const id = await s.start([script('x'), agent('a')], [['x', 'a']]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('x') === 1, 'the first writer');
  const call = await api(s.t, s);
  await viewed(call, id, (v) => !!v.attachCommand, 'the first binding');
  const { binding } = saved(s, id);
  const socket = s.tmux.socketPath;
  const snapshot = () => s.tmux.tmux('list-panes', '-a', '-F', '#{pid} #{session_id} #{session_name} [#{@rails_run}] #{window_id} #{pane_id} #{pane_pid}');
  const answered = (r: Run, sends: number) => {
    const launch = r.history[1]?.attempt?.lifecycle;
    return launch?.kind === 'launching' && launch.sends >= sends && !!launch.problem;
  };
  let foreign: string | undefined;
  if (first === 'none') await s.tmux.lose();
  else {
    await s.tmux.replace('foreign');
    assert.notEqual(s.tmux.serverPid(), binding.server.pid);
    foreign = snapshot();
    if (first === 'access') {
      assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).body.state, 'replaced');
    } else {
      s.go('x');
      await s.reach(id, (r) => answered(r, 1), 'the first launch problem');
    }
    assert.deepEqual(saved(s, id).replaced?.map((r: { binding: unknown }) => r.binding), [binding]);
    renameSync(socket, `${socket}.foreign`);
  }

  s.engine = s.boot();
  s.skip(30_000);
  if (first !== 'none') assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).status, 409);
  assert.equal(existsSync(socket), false);
  const before = await s.attemptFile(id, 0, 'terminal.json');
  if (prior === 'unreadable') chmodSync(before, 0);
  if (prior === 'missing') renameSync(before, `${before}.away`);
  if (first !== 'launch') s.go('x');
  const count = first === 'launch' ? 2 : 1;
  const run = await s.reach(id, (r) => answered(r, count) || s.writers('a') > 0 || over(r), 'the launch answer');
  assert.equal(s.writers('x'), 0);
  if (first === 'none') {
    assert.deepEqual([s.tmux.serverPid(), s.writers('a'), s.pids('a').length], [binding.server.pid, 1, 1]);
    const { server, session } = JSON.parse(readFileSync(await s.attemptFile(id, 1, 'terminal.json'), 'utf8'));
    assert.deepEqual({ server, session }, binding);
  } else {
    assert.ok(answered(run, count), 'the launch was tried and its problem saved');
    const refused = () => assert.deepEqual([existsSync(socket), s.pids('a'), saved(s, id).access.state], [false, [], 'replaced']);
    refused();
    if (prior) {
      // The refusal is the run's. It depends neither on this boot nor on that file.
      for (const [sends, readable] of [[2, false], [3, true]] as const) {
        if (readable && prior === 'unreadable') chmodSync(before, 0o600);
        if (readable && prior === 'missing') renameSync(`${before}.away`, before);
        s.engine = s.boot();
        s.skip(30_000);
        assert.ok(answered(await s.reach(id, (r) => answered(r, sends) || s.writers('a') > 0 || over(r), 'the next launch answer'), sends));
        refused();
      }
    }
    renameSync(`${socket}.foreign`, socket);
    assert.deepEqual([snapshot(), await s.tmux.strayKeys()], [foreign, []]);
  }
}, terminals);

for (const replaced of [false, true]) journey(`a step that had no session yet when its later sibling opened one is launched again after ${replaced ? 'a replacement' : 'socket loss'}`, async (s) => {
  const ahead = s.file('left');
  mkdirSync(ahead);
  const id = await s.start([split, { ...script('left'), cwd: ahead }, script('right')], [['split', 'left'], ['split', 'right']]);
  const call = await api(s.t, s);
  const { tmux } = s, socket = tmux.socketPath, { another } = tmux;
  tmux.tmux('new-session', '-d', '-s', 'fixture', 'sleep 90');
  const original = tmux.serverPid();
  // Only the order is arranged: the real host asks the frozen server for the first step, and the thawed one for the second.
  // The engine asks for both at once, so the first one is told by its directory.
  const answers: Record<string, string> = {};
  let goOn!: () => void;
  const first = new Promise<void>((resolve) => { goOn = resolve; });
  tmux.another = (changed) => {
    const host = another(changed);
    return { ...host, async ensureSession(run) {
      const isFirst = run.cwd === ahead;
      // Its sibling may need another send. Until that runs, this one gets no second chance.
      if (isFirst && answers.left) return { kind: 'unknown', why: 'not yet' };
      if (isFirst) await tmux.freeze();
      else await first;
      const answer = await host.ensureSession(run);
      answers[isFirst ? 'left' : 'right'] = answer.kind;
      if (isFirst) { await tmux.thaw(); goOn(); }
      return answer;
    } };
  };
  s.engine = s.boot();
  const before = await s.reach(id, () => s.writers('right') === 1, 'the later sibling');
  assert.deepEqual(answers, { left: 'unknown', right: 'ready' }, 'control: the first one got no session');
  assert.equal(existsSync(await s.attemptFile(id, 1, 'terminal.json')), false);
  await viewed(call, id, (v) => !!v.attachCommand, 'the session of the sibling');
  const { binding } = saved(s, id), right = s.pids('right');
  tmux.another = another;

  let foreign: string | undefined;
  const snapshot = () => tmux.tmux('list-panes', '-a', '-F', '#{pid} #{session_id} #{session_name} [#{@rails_run}] #{window_id} #{pane_id} #{pane_pid}');
  if (replaced) {
    await tmux.replace('foreign');
    foreign = snapshot();
    assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).body.state, 'replaced');
    renameSync(socket, `${socket}.foreign`);
  } else await tmux.lose();

  const sendsOf = (r: Run) => { const launch = r.history[1].attempt!.lifecycle; return launch.kind === 'launching' ? launch.sends : 0; };
  for (let sends = sendsOf(before) + 1, n = 0; n < (replaced ? 2 : 1); n++, sends++) {
    s.engine = s.boot();
    s.skip(30_000);
    if (replaced) assert.equal((await call('POST', `/runs/${id}/terminal/reconnect`)).status, 409);
    assert.equal(existsSync(socket), false);
    const run = await s.reach(id, (r) => {
      const launch = r.history[1].attempt!.lifecycle;
      return s.writers('left') > 0 || over(r) || (launch.kind === 'launching' && launch.sends >= sends && !!launch.problem && launch.problem !== 'not yet');
    }, 'the answer to the next launch');
    const launch = run.history[1].attempt!.lifecycle;
    assert.deepEqual([s.pids('right'), s.writers('right')], [right, 1], 'the sibling goes on');
    if (replaced) {
      assert.ok(launch.kind === 'launching' && launch.sends >= sends && /another terminal server/.test(launch.problem ?? ''), JSON.stringify(launch));
      assert.deepEqual([existsSync(socket), s.pids('left'), saved(s, id).access.state], [false, [], 'replaced']);
    } else {
      assert.deepEqual([tmux.serverPid(), s.pids('left').length, s.writers('left')], [original, 1, 1]);
      const { server, session } = JSON.parse(readFileSync(await s.attemptFile(id, 1, 'terminal.json'), 'utf8'));
      assert.deepEqual({ server, session }, binding);
    }
  }
  if (replaced) {
    renameSync(`${socket}.foreign`, socket);
    assert.deepEqual([snapshot(), await tmux.strayKeys()], [foreign, []]);
  }
  s.go('left');
  s.go('right');
  await until(() => s.writers('left') + s.writers('right') === 0, 'both to end');
}, terminals);

// Unit 7 check 16 (successor-terminal-skipped). The run's terminal is the one of its latest launch, whatever that step's index is, and
// whether or not anyone heard of the launch. One that ended hides no other.

/** From here on only time, sync and a restart: nothing that the owner does. Then the terminal of the run is the one that `name` works in. */
async function assertSuccessor(s: Stage, call: Call, id: string, { name, index, label, old }: { name: string; index: number; label: string; old: { server: { pid: number } } }) {
  const live = s.tmux.serverPid(), before = bytes(s, id);
  const { server, session } = JSON.parse(readFileSync(await s.attemptFile(id, index, 'terminal.json'), 'utf8'));
  assert.equal(server.pid, live, 'control: the step was started there');
  assert.notEqual(live, old.server.pid);
  const view = await seen(s, call, id, (v) => v.state === 'connected' && !!v.name?.applied, 'the new terminal and its name');
  assert.ok(view.attachCommand!.includes(`/${live}/`) && view.attachCommand!.includes(`attach-session -t '\\${session}'`), view.attachCommand);
  assert.deepEqual([saved(s, id).binding, sessionName(s, id)], [{ server, session }, label]);
  // Nothing about the old one is true of this one, also after another restart and when it is said late.
  s.engine = s.boot();
  s.skip(70_000);
  await s.access.sync();
  const back = await call('POST', `/runs/${id}/terminal/reconnect`);
  assert.deepEqual([back.status, back.body.state, saved(s, id).binding, s.tmux.serverPid()], [200, 'connected', { server, session }, live]);
  assert.deepEqual([s.pids(name).length, s.writers(name), bytes(s, id).equals(before)], [1, 1, true]);
}

for (const early of ['left', 'right']) for (const told of [true, false]) journey(`the ${early} one of two parallel steps is launched again on a new server after its sibling and their server ended${told ? '' : ', and nobody hears of it'}`, async (s) => {
  const late = early === 'left' ? 'right' : 'left', index = early === 'left' ? 1 : 2;
  const ahead = s.file('ahead');
  mkdirSync(ahead);
  const id = await s.start([split, ...['left', 'right'].map((n) => (n === early ? { ...script(n), cwd: ahead } : script(n)))], [['split', 'left'], ['split', 'right']]);
  const call = await api(s.t, s);
  const { tmux } = s, { another } = tmux;
  tmux.tmux('new-session', '-d', '-s', 'fixture', 'sleep 90');
  // As above, only the order is arranged: the server is frozen for the one, and answers the other after that.
  let goOn!: () => void, asked = false;
  const first = new Promise<void>((resolve) => { goOn = resolve; });
  tmux.another = (changed) => {
    const host = another(changed);
    return { ...host, async ensureSession(run) {
      if (run.cwd !== ahead) { await first; return host.ensureSession(run); }
      if (asked) return { kind: 'unknown', why: 'not yet' };
      asked = true;
      await tmux.freeze();
      try { return await host.ensureSession(run); } finally { await tmux.thaw(); goOn(); }
    } };
  };
  s.engine = s.boot();
  await s.reach(id, () => s.writers(late) === 1, 'the sibling');
  assert.equal(existsSync(await s.attemptFile(id, index, 'terminal.json')), false, 'control: no session yet');
  await viewed(call, id, (v) => !!v.attachCommand, 'the session of the sibling');
  const old = saved(s, id).binding;
  s.go(late);
  await until(async () => s.writers(late) === 0 && existsSync(await s.attemptFile(id, 3 - index, 'completion.json')), 'the sibling to end');
  await tmux.end();

  tmux.another = another;
  s.engine = s.boot();
  if (!told) s.access.opened = () => {};
  s.skip(30_000);
  await seen(s, call, id, (v) => v.state === 'ended', 'the end of the old server');
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'current' })).status, 200);
  await s.reach(id, (r) => s.writers(early) === 1 && r.history[index].attempt?.lifecycle.kind === 'running', 'the other one');
  await assertSuccessor(s, call, id, { name: early, index, label: 'current', old });
  assert.deepEqual([s.pids(late).length, s.writers(late)], [1, 0]);
  s.go(early);
  await until(() => s.writers(early) === 0, 'it to end');
}, terminals);

for (const told of [true, false]) journey(`a later step opens a terminal after the one before was seen to end, ${told ? 'and the owner\'s view is told' : 'and Rails stops before anyone is told'}`, async (s) => {
  const id = await s.start([script('one'), script('two')], [['one', 'two']]);
  const call = await api(s.t, s);
  await s.reach(id, (r) => s.writers('one') === 1 && r.history[0].attempt?.lifecycle.kind === 'running', 'the first step');
  await viewed(call, id, (v) => !!v.attachCommand, 'the first terminal');
  const old = saved(s, id).binding;
  s.go('one');
  await until(async () => s.writers('one') === 0 && existsSync(await s.attemptFile(id, 0, 'completion.json')), 'it to end');
  await s.tmux.end();
  s.skip(30_000);
  await seen(s, call, id, (v) => v.state === 'ended', 'the end to be seen');
  assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'incoming' })).status, 200);
  const { opened } = s.access;
  let launches = 0;
  s.access.opened = (runId) => { launches++; if (told) opened(runId); };
  await s.reach(id, (r) => s.writers('two') === 1 && r.history[1]?.attempt?.lifecycle.kind === 'running', 'the second step');
  assert.equal(launches, 1);
  if (told) await viewed(call, id, (v) => v.state === 'connected' && !!v.name?.applied, 'what the notice brought');
  else s.engine = s.boot();
  await assertSuccessor(s, call, id, { name: 'two', index: 1, label: 'incoming', old });
  s.go('two');
  assert.equal((await s.reach(id, over, 'the run ends')).status, 'done');
  assert.deepEqual([s.writers('one'), s.writers('two')], [0, 0]);
}, terminals);

for (const inspect of [true, false]) journey(`a new run cannot adopt an unmarked namesake on ${inspect ? 'Reconnect' : 'first launch'}`, async (s) => {
  const call = await api(s.t, s);
  const id = await s.start([agent('retry')]);
  s.broker.answers.set(`${id}/0`, { kind: 'none', reason: 'unavailable' });
  const failed = await s.reach(id, over, 'runner refusal');
  assert.equal(failed.error, 'no runner: unavailable');
  assert.equal(failed.history[0].attempt, undefined);
  s.tmux.tmux('new-session', '-d', '-s', `wf-${id}`, ...reader(s.file('other')));
  const original = () => s.tmux.tmux('list-panes', '-t', '$0:', '-F', '#{session_name} #{@rails_run} #{pane_pid}');
  const before = original();
  if (inspect) {
    assert.equal((await call('POST', `/runs/${id}/rename`, { name: 'Wanted' })).status, 200);
    const view = await call('POST', `/runs/${id}/terminal/reconnect`);
    assert.equal(view.status, 200);
    assert.deepEqual([view.body.state, view.body.name?.applied], ['none', false]);
    assert.equal(original(), before);
  }
  s.engine = s.boot();
  assert.equal((await call('POST', `/runs/${id}/resume`, { expectedUpdatedAt: failed.updatedAt })).status, 200);
  await s.reach(id, () => s.writers('retry') === 1, 'one supervised writer');
  await seen(s, call, id, (v) => v.state === 'connected' && (!inspect || !!v.name?.applied), 'the new session');
  assert.notEqual(saved(s, id).binding.session, '$0');
  assert.equal(original(), before);
  assert.equal(s.pids('retry').length, 1);
  if (inspect) assert.equal(sessionName(s, id), 'Wanted');
  s.go('retry');
  assert.equal((await s.reach(id, over, 'retry ends')).status, 'done');
}, terminals);

for (const alias of [false, true]) journey(`Pause racing the first tick with ${alias ? 'an alias' : 'the exact run ID'} leaves one writer after Resume`, async (s) => {
  const call = await api(s.t, s);
  const id = await s.start([script('one')]);
  await s.start([script('peer')]);
  const put = s.store.runs.put.bind(s.store.runs);
  let release!: () => void, reachedSave!: () => void, held = false;
  const saving = new Promise<void>((resolve) => { reachedSave = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  s.store.runs.put = async (run) => {
    if (run.id === id && run.pauseRequested && !held) {
      held = true;
      reachedSave();
      await gate;
    }
    await put(run);
  };
  try {
    const pending = call('POST', `/runs/${alias ? id.toUpperCase() : id}/pause`);
    await Promise.race([pending, saving]);
    const first = s.engine.tick();
    // Another run must progress even while this save is blocked.
    await until(() => s.writers('peer') === 1, 'the peer to start');
    const launched = (await s.run(id)).history[0]?.attempt?.id;
    release();
    await first;
    const pause = await pending;
    const after = await s.run(id);
    assert.equal((await call('POST', `/runs/${id}/resume`)).status, 200);
    const live = await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers('one') > 0, 'the resumed writer');
    assert.deepEqual([s.pids('one').length, s.writers('one'), live.history.length], [1, 1, 1]);
    assert.deepEqual(readdirSync(s.store.stepDir(id, 0)).filter((f) => f.startsWith('attempt-')), [`attempt-${live.history[0].attempt!.id}`]);
    assert.deepEqual([pause.status, held, after.pauseRequested], alias ? [404, false, false] : [200, true, true]);
    assert.equal(after.history.length, alias ? 1 : 0);
    if (launched) assert.equal(after.history[0]?.attempt?.id, launched, 'Pause cannot erase a launch');
  } finally {
    release();
    s.store.runs.put = put;
    s.go('one');
    s.go('peer');
    await until(() => !s.writers('one') && !s.writers('peer'), 'both writers to exit');
  }
}, terminals);

journey('one run ID owns concurrent rename revisions, replacement and failed Resume across restart', async (s) => {
  const call = await api(s.t, s);
  const id = await s.start([script('failure', 3)]);
  const alias = id.toUpperCase();
  const live = await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running', 'the step to start');
  await seen(s, call, id, (v) => v.state === 'connected', 'the original terminal');
  const before = bytes(s, id);
  await assert.rejects(s.engine.cancel(alias), { status: 404 });
  await assert.rejects(s.engine.confirmEnded(alias, 0, { attemptId: live.history[0].attempt!.id, expectedUpdatedAt: live.updatedAt }), { status: 404 });
  await assert.rejects(s.access.reconnect(alias), { status: 404 });
  await assert.rejects(s.access.rename(alias, 'ignored'), { status: 404 });
  assert.deepEqual(bytes(s, id), before);

  s.go('failure');
  const failed = await s.reach(id, over, 'the failure');
  assert.equal(failed.status, 'failed');
  const version = { expectedUpdatedAt: failed.updatedAt };
  await s.tmux.replace('foreign');
  await call('POST', `/runs/${id}/terminal/reconnect`);
  await seen(s, call, id, (v) => v.state === 'replaced', 'replacement');
  const keys = [id, alias, id];
  const names = await Promise.all(keys.map((key, n) => call('POST', `/runs/${key}/rename`, { name: `name ${n}` })));
  assert.deepEqual(names.map((r) => r.status), [200, 404, 200]);
  const accepted = names.filter((r) => r.status === 200).map((r) => r.body.name!).sort((a, b) => a.revision - b.revision);
  assert.deepEqual(accepted.map((n) => n.revision), [1, 2]);
  s.engine = s.boot();
  const current = await s.access.view(id);
  assert.deepEqual([current.name, current.state, sessionNames(s)], [accepted[1], 'replaced', ['foreign']]);
  const replies = await Promise.all(keys.map((key) => call('POST', `/runs/${key}/resume`, version)));
  assert.equal(replies[1].status, 404);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 404, 409]);
  assert.equal((await s.run(id)).status, 'running');
}, terminals);

// Lap 28 review (close-message-evidence). The real Stop hook says in its request whether it saved the message of this turn; the view
// reports a saved message only for that request, across a restart of Rails. A missing message is not reported as saved.
for (const mode of ['disconnected', 'replaced', 'replaced, no message'] as const) {
  journey(`a close that waits on a ${mode} terminal reports the message as saved only when this turn's hook saved one`, async (s) => {
    const message = mode !== 'replaced, no message';
    if (!message) {
      const stub = s.file('stubs/claude');
      const before = readFileSync(stub, 'utf8');
      const after = before.replace('last_assistant_message: "DONE",', '');
      assert.notEqual(after, before, 'the stub sends the message this way');
      writeFileSync(stub, after);
    }
    const id = await working(s, 'a');
    await until(async () => { await s.access.sync(); return (await s.access.view(id)).state === 'connected'; }, 'the terminal to be checked');
    if (mode === 'disconnected') await s.tmux.lose(); else await s.tmux.replace();
    s.go('a');
    await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.reason; }, 'the hook and a first try');
    s.skip(70_000);
    s.engine = s.boot();
    await s.engine.tick();
    await s.access.sync();
    const view = await s.access.view(id);
    const last = path.join(s.store.stepDir(id, 0), 'last.md');
    assert.equal(existsSync(last) ? readFileSync(last, 'utf8') : null, message ? 'DONE' : null);
    assert.equal(view.closes.length, 1);
    assert.deepEqual([view.closes[0].messageSaved, view.closes[0].replaced], [message ? true : undefined, mode === 'disconnected' ? undefined : true]);
    assert.doesNotMatch(view.closes[0].reason ?? '', /saved/);
    assert.equal(s.writers('a'), 1);
    if (mode === 'disconnected') {
      await s.access.reconnect(id);
      await assertFinished(s, id, 'a');
    } else {
      assert.deepEqual(await s.tmux.strayKeys(), []);
      await s.engine.cancel(id);
      assert.equal((await s.reach(id, over, 'cancel')).status, 'cancelled');
    }
    assert.equal(s.writers('a'), 0);
  }, terminals);
}

// Lap 28 review (replacement-close-advice). R7 is a fact of the step's binding, not of the delivery: with the hook's request
// unreadable after the replacement, the view still offers only Cancel and says R7, also after a restart. Nothing is typed.
journey('a replaced terminal and an unreadable close request: Cancel only, R7, no keys, after a restart too', async (s) => {
  const id = await working(s, 'a');
  await until(async () => { await s.access.sync(); return (await s.access.view(id)).state === 'connected'; }, 'the terminal to be checked');
  await s.tmux.replace();
  s.go('a');
  const request = await s.attemptFile(id, 0, 'close.json');
  await until(() => existsSync(request), 'the hook request');
  writeFileSync(request, '{');
  s.skip(70_000);
  await s.access.sync();
  await s.engine.tick();
  s.engine = s.boot();
  const view = await s.access.view(id);
  assert.equal(view.state, 'replaced');
  assert.deepEqual([view.closes[0]?.state, view.closes[0]?.actions, view.closes[0]?.replaced, view.closes[0]?.messageSaved], ['unreadable', ['cancel'], true, undefined]);
  assert.equal(s.writers('a'), 1);
  assert.deepEqual(await s.tmux.strayKeys(), []);
  await s.engine.cancel(id);
  assert.equal((await s.reach(id, over, 'cancel')).status, 'cancelled');
}, terminals);

// Lap 29 binding decision (replacement-close-advice, Unit 8 check 12). The step's own binding is in its attempt's terminal.json. When
// that cannot be read and the run has seen a replacement, nothing proves which session was replaced: the API offers Cancel only, says
// it may be the step's (mayBeReplaced, not replaced), keeps the reason and the saved message, and types nothing. Restored, it is R7 again.
for (const request of ['sent', 'unreadable'] as const) {
  journey(`a replaced terminal whose step binding is missing, damaged or restored, with a ${request} close request, after a restart: Cancel only, no keys`, async (s) => {
    if (request === 'sent') {
      // An agent that does not end on /exit, so the verified send leaves it running.
      const stub = s.file('stubs/claude'), before = readFileSync(stub, 'utf8'), after = before.replace('[ "$line" = /exit ] && exit 0', 'true');
      assert.notEqual(after, before, 'control: the stub ends on /exit');
      writeFileSync(stub, after);
    }
    const call = await api(s.t, s);
    const id = await working(s, 'a');
    await seen(s, call, id, (v) => v.state === 'connected', 'the terminal to be checked');
    s.go('a');
    if (request === 'sent') {
      await until(async () => { await s.engine.tick(); return (await s.delivery(id))?.state === 'sent' && existsSync(s.file('typed.a')); }, 'the verified send');
      s.skip(12_000);
      await s.engine.tick();
      const early = (await call('GET', `/runs/${id}/terminal`)).body.closes[0];
      assert.deepEqual([early?.state, early?.actions, early?.mayBeReplaced], ['sent', ['exit-by-hand', 'cancel'], undefined], 'control: before any replacement');
    } else {
      const file = await s.attemptFile(id, 0, 'close.json');
      await until(() => existsSync(file), 'the hook request');
      writeFileSync(file, '{');
    }
    await s.tmux.replace();
    s.skip(70_000);
    await s.access.sync();
    await s.engine.tick();
    const binding = await s.attemptFile(id, 0, 'terminal.json'), original = readFileSync(binding, 'utf8');
    const shown = async () => {
      s.engine = s.boot();
      await s.engine.tick();
      const view = (await call('GET', `/runs/${id}/terminal`)).body;
      assert.equal(view.closes.length, 1, JSON.stringify(view));
      return view.closes[0]!;
    };
    const saved = request === 'sent' ? true : undefined;
    const known = await shown();
    assert.deepEqual([known.state, known.actions, known.replaced, known.mayBeReplaced, known.messageSaved], [request, ['cancel'], true, undefined, saved], 'readable: R7');
    for (const [what, damage] of [['missing', () => renameSync(binding, `${binding}.held`)], ['invalid', () => writeFileSync(binding, '{')]] as const) {
      damage();
      const unknown = await shown();
      assert.deepEqual([unknown.state, unknown.actions, unknown.replaced, unknown.mayBeReplaced, unknown.messageSaved, !!unknown.reason], [request, ['cancel'], undefined, true, saved, true], what);
      if (what === 'missing') renameSync(`${binding}.held`, binding);
    }
    writeFileSync(binding, original);
    const restored = await shown();
    assert.deepEqual([restored.actions, restored.replaced, restored.mayBeReplaced], [['cancel'], true, undefined], 'restored: R7 again');
    assert.deepEqual([await s.tmux.strayKeys(), s.writers('a')], [[], 1], 'nothing typed on the other server; the agent runs');
    await s.engine.cancel(id);
    assert.equal((await s.reach(id, over, 'cancel')).status, 'cancelled');
    assert.equal(s.writers('a'), 0);
  }, terminals);
}

// Lap 29 binding decision (recovery-guidance). A launch is refused by a server that was made elsewhere and now answers at the run's
// socket. The reason on the run says to leave it alone, and nothing to end or delete; the step's wait says how many more launches Rails
// sends by itself (lap 31: the reason itself promises no retry and names no Cancel, which hold only while launches are left). Once whoever runs that server takes it away from the path, the launch goes on in Rails' own server, and the other server
// and its panes are as they were. One writer per run at most, all along.
for (const made of ['alias', 'moved'] as const) {
  journey(`a launch blocked by a server made elsewhere (${made}) says to leave it alone, and goes on once its owner takes it away`, async (s) => {
    const FORMAT = '#{pid}/#{pane_pid}/#{session_name}/#{socket_path}';
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const first = await working(s, 'a');
    const original = s.tmux.serverPid();
    await s.tmux.replace('foreign', made);
    const other = s.tmux.serverPid();
    assert.notEqual(other, original);
    const before = s.tmux.tmux('list-panes', '-a', '-F', FORMAT);
    const id = await s.start([script('b')]);
    await s.reach(id, (r) => !!toRunView(r).standing?.[0]?.wait, 'the launch to wait');
    const wait = toRunView(await s.run(id)).standing![0]!.wait!;
    assert.match(wait.reason, new RegExp(`process ${other}, which was made at .*leave it alone\\. Rails opens nothing there`));
    assert.doesNotMatch(wait.reason, /tries again|Cancel/, 'the reason is what is so; the wait says what Rails does next');
    assert.equal(wait.sendsLeft, 4);
    assert.doesNotMatch(wait.reason, /kill|delete|remove/, 'nothing to do to the other server or its socket');
    assert.deepEqual([s.writers('a'), s.writers('b')], [1, 0]);
    s.skip(12_000);
    await s.engine.tick();
    assert.deepEqual([s.writers('a'), s.writers('b'), s.tmux.tmux('list-panes', '-a', '-F', FORMAT)], [1, 0, before], 'a retry while it is there changes nothing');

    const away = made === 'moved' ? `${s.tmux.socketPath}-elsewhere` : `${s.tmux.socketPath}-away`;
    renameSync(s.tmux.socketPath, away);
    s.skip(70_000);
    await s.reach(id, () => s.writers('b') === 1, 'the second run to start');
    const after = spawnSync('tmux', ['-f', '/dev/null', '-N', '-S', away, 'list-panes', '-a', '-F', FORMAT], { env: s.tmux.env, encoding: 'utf8', timeout: 5000 }).stdout.trim();
    assert.deepEqual([after, alive(other)], [before, true], 'the other server and its panes are as they were');
    assert.equal(s.tmux.serverPid(), original, 'Rails\' own server is used again');
    assert.deepEqual([s.writers('a'), s.writers('b')], [1, 1], 'one writer per run');
    s.go('a'); s.go('b');
    for (const run of [first, id]) assert.equal((await s.reach(run, over, 'done')).status, 'done');
    assert.deepEqual([s.writers('a'), s.writers('b')], [0, 0]);
  }, terminals);
}

// review-30-limit (recovery-guidance). The fifth and last launch is refused; the owner takes the other server away before Rails withdraws
// the launch. Rails sends no sixth one: the step never starts and the run fails. Nothing on the way says that Rails tries again or offers
// Cancel once that no longer holds; explicit Resume then launches it in Rails' own server, and the other server is as it was.
journey('the last refused launch says that Rails sends no more: clearing the path then needs Resume, and the failure promises no retry', async (s) => {
  const call = await api(s.t, s);
  const FORMAT = '#{pid}/#{pane_pid}/#{session_name}';
  const first = await working(s, 'a');
  const original = s.tmux.serverPid();
  await s.tmux.replace('private-other', 'moved');
  const before = s.tmux.tmux('list-panes', '-a', '-F', FORMAT);
  const id = await s.start([script('b')]);
  const read = async () => (await call<RunView>('GET', `/runs/${id}`)).body;
  for (let i = 1; i <= 5; i++) {
    await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'launching' && r.history[0].attempt.lifecycle.sends === i, `send ${i}`);
    const { wait } = (await read()).standing![0]!;
    assert.deepEqual([wait?.kind, wait?.sendsLeft], ['launch', 5 - i], `send ${i}: launches left`);
    assert.match(wait!.reason, /leave it alone/);
    assert.doesNotMatch(wait!.reason, /tries again|Cancel/, `send ${i}: the reason promises nothing`);
    assert.equal(s.writers('b'), 0);
    if (i < 5) s.skip(50_000);
  }
  const away = `${s.tmux.socketPath}-elsewhere`;
  renameSync(s.tmux.socketPath, away);
  s.skip(50_000);
  const failed = await s.reach(id, over, 'the withdrawal');
  const view = await read();
  assert.equal(failed.status, 'failed');
  assert.deepEqual(view.standing!.map((x) => [x.index, x.phase]), [[0, 'never-started']]);
  for (const text of [view.error!, view.history[0]!.error!]) {
    assert.match(text, /no terminal started it after 5 tries\. The last one: .*leave it alone/);
    assert.doesNotMatch(text, /tries again|Cancel/, 'a failed launch promises no retry and offers no Cancel');
  }
  assert.equal(s.writers('b'), 0, 'clearing the path did not start it');
  const plan = resumePlan(failed);
  assert.ok(plan.ok && plan.pending.some((entry) => entry.retry?.stepIndex === 0), 'Resume is offered, and starts the step again');

  assert.equal((await call('POST', `/runs/${id}/resume`, { expectedUpdatedAt: view.updatedAt })).status, 200);
  await s.reach(id, () => s.writers('b') === 1, 'Resume to start it');
  const after = spawnSync('tmux', ['-f', '/dev/null', '-N', '-S', away, 'list-panes', '-a', '-F', FORMAT], { encoding: 'utf8', timeout: 5000, env: s.tmux.env }).stdout.trim();
  assert.deepEqual([after, s.tmux.serverPid()], [before, original], 'the other server is as it was, and Rails\' own server is used');
  assert.deepEqual([s.writers('a'), s.writers('b')], [1, 1], 'one writer per run');
  s.go('a'); s.go('b');
  for (const run of [first, id]) assert.equal((await s.reach(run, over, 'done')).status, 'done');
  assert.deepEqual([s.writers('a'), s.writers('b')], [0, 0]);
}, terminals);

// review-31 (recovery-guidance). Cancel after the first and after the last refused launch, with the real withdrawal held at the workload
// port so that the saved stopping record stays readable. Every HTTP view of it, also the Cancel reply, keeps the reason and shows neither
// the old send count nor the old send time: the domain only withdraws it, also after that time. Released, the withdrawal ends the run as
// cancelled. Nothing starts, the other server's panes are as they were, and the other run goes on.
for (const send of [1, 5] as const) {
  journey(`Cancel after refused launch ${send} of 5 shows the withdrawal and not the old launch schedule while it is on its way`, async (s) => {
    const call = await api(s.t, s);
    const FORMAT = '#{pid}/#{pane_pid}/#{session_name}';
    // A script, so that the other run can end while the other server holds the socket path.
    const { id: first } = await scriptRunning(s, 'a');
    await s.tmux.replace('foreign', 'moved');
    const before = s.tmux.tmux('list-panes', '-a', '-F', FORMAT);
    const id = await s.start([script('b')]);
    const read = async () => (await call<RunView>('GET', `/runs/${id}`)).body;
    for (let i = 1; i <= send; i++) {
      if (i > 1) s.skip(50_000);
      await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'launching' && r.history[0].attempt.lifecycle.sends === i, `send ${i}`);
    }
    const waiting = (await read()).standing![0]!.wait!;
    assert.deepEqual([waiting.kind, waiting.sendsLeft, typeof waiting.nextCheckAt], ['launch', 5 - send, 'string'], 'control: while it waits, the count and time show');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let revokes = 0;
    s.engine = s.boot({ workload: (w): WorkloadPort => ({ ...w, async revoke(ref, why) { revokes++; await gate; return w.revoke(ref, why); } }) });
    const cancel = call<RunView>('POST', `/runs/${id}/cancel`, {});
    try {
      await until(async () => revokes > 0, 'the withdrawal to be on its way');
      for (const [what, view] of [['a poll', await read()], ['the Cancel reply', (await cancel).body]] as const) {
        const standing = view.standing![0]!;
        assert.deepEqual([view.ending?.kind, standing.phase, standing.unclaimed], ['cancel', 'stopping', true], what);
        assert.deepEqual(standing.wait, { kind: 'launch', reason: waiting.reason }, `${what}: the reason stays, without a send count or send time`);
        const later = Date.parse(waiting.nextCheckAt!) + 60_000;
        assert.deepEqual(dueEffects(view.history[0]!.attempt!, later).map((e) => e.kind), ['revoke'], `${what}: the domain only withdraws it`);
      }
    } finally {
      release();
    }
    const done = await s.reach(id, over, 'the withdrawal');
    assert.equal(done.status, 'cancelled');
    assert.deepEqual((await read()).standing!.map((x) => x.phase), ['never-started']);
    assert.ok(revokes >= 1);
    assert.deepEqual([s.pids('b'), s.tmux.tmux('list-panes', '-a', '-F', FORMAT)], [[], before], 'nothing started; the other server is as it was');
    assert.equal(s.writers('a'), 1);
    s.go('a');
    assert.equal((await s.reach(first, over, 'the other run')).status, 'done');
  }, terminals);
}

journey('a launch blocked by a server made elsewhere can be cancelled while it waits: nothing starts there, and that server is as it was', async (s) => {
  const FORMAT = '#{pid}/#{pane_pid}/#{session_name}/#{socket_path}';
  const first = await working(s, 'a');
  await s.tmux.replace('foreign', 'alias');
  const other = s.tmux.serverPid();
  const before = s.tmux.tmux('list-panes', '-a', '-F', FORMAT);
  const id = await s.start([script('b')]);
  await s.reach(id, (r) => !!toRunView(r).standing?.[0]?.wait, 'the launch to wait');
  await s.engine.cancel(id);
  const done = await s.reach(id, over, 'Cancel to end the wait');
  assert.equal(done.status, 'cancelled');
  s.skip(70_000);
  await s.engine.tick();
  assert.deepEqual([s.writers('a'), s.writers('b'), s.tmux.tmux('list-panes', '-a', '-F', FORMAT), s.tmux.serverPid()], [1, 0, before, other]);
  // The interactive agent of run a cannot be closed through a socket that another server holds: Cancel ends it too.
  await s.engine.cancel(first);
  assert.deepEqual([(await s.reach(first, over, 'cancel a')).status, s.writers('a'), s.tmux.tmux('list-panes', '-a', '-F', FORMAT)], ['cancelled', 0, before]);
}, terminals);
