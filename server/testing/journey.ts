// A stage for journeys through the real engine, store, supervisor and Claude wrapper with its Stop hook, on a private tmux server.
// Only `claude` and the broker are stubs. Whether work runs is asked of the work itself, by the PIDs that it wrote.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Run, Step } from '../../shared/types';
import { TERMINAL } from '../domain/ending';
import type { Store, WorkloadPort } from '../interfaces';
import { createEngine } from '../engine';
import { createFsm } from '../fsm';
import { createHarnessAdapters, createScriptRunner } from '../harness/index';
import { createStore } from '../store';
import { createTerminalAccess, type TerminalAccessService } from '../terminal/access';
import { createTerminalRecords } from '../terminal/records';
import { attemptDir } from '../workload/attemptFiles';
import { createLegacyWorkload } from '../workload/legacy';
import { createSupervisedWorkload } from '../workload/supervised';
import { until } from './contracts';
import { FakeBrokerClient } from './fakes';
import { linesOf, privateTmux } from './privateTmux';

const { claude } = JSON.parse(readFileSync(fileURLToPath(new URL('../../broker.json', import.meta.url)), 'utf8')).harnesses;
const options = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 90_000 };
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Works until `go.<step>` exists, ends its turn as the real one does, then waits at its prompt for /exit. Ends by itself after a minute. */
const CLAUDE = String.raw`#!/bin/bash
if [ "$1" = -p ]; then
  # Batch: the prompt comes on stdin, and the result goes to stdout as stream-json.
  name=$(sed -n 's/^do //p' | head -1)
  echo $$ >> "$STAGE/starts.$name"
  pwd -P > "$STAGE/pwd.$name"
  [ -t 0 ] && echo tty > "$STAGE/stdin.$name"
  printf '%s\0' "$@" > "$STAGE/argv.$name"
  for ((n = 0; n < 1200; n++)); do [ -e "$STAGE/go.$name" ] && break; sleep .05; done
  echo '{"type":"system","subtype":"init","session_id":"b-1"}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"DONE","session_id":"b-1"}'
  exit 0
fi
name=$(sed -n 's/^do //p' <<< "${'$'}{@: -1}" | head -1)
echo $$ >> "$STAGE/starts.$name"
pwd -P > "$STAGE/pwd.$name"
[ -t 0 ] && echo tty > "$STAGE/stdin.$name"
printf '%s\0' "$@" > "$STAGE/argv.$name"
[ -e "$STAGE/crash.$name" ] && exit 0
settings=; prev=; for a in "$@"; do [ "$prev" = --settings ] && settings=$a; prev=$a; done
for ((n = 0; n < 1200; n++)); do [ -e "$STAGE/go.$name" ] && break; sleep .05; done
echo '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"text","text":"from the transcript"}]}}' > "$STAGE/transcript"
"$NODE" -e 'const [, f, t] = process.argv; const cmd = JSON.parse(require("fs").readFileSync(f, "utf8")).hooks.Stop[0].hooks[0].command;
  require("child_process").execSync(cmd, { stdio: ["pipe", "inherit", "inherit"], input: JSON.stringify({ last_assistant_message: "DONE", transcript_path: t, session_id: "s-1" }) })' "$settings" "$STAGE/transcript"
while read -r -t 60 line; do echo "$line" >> "$STAGE/typed.$name"; [ "$line" = /exit ] && exit 0; done
exit 9
`;

/** What a test puts between one Rails and its runs or its work, so that this Rails dies or waits at a point of the test's choice. */
export interface Between {
  runs?: (runs: Store['runs']) => Store['runs'];
  workload?: (workload: WorkloadPort) => WorkloadPort;
}

/**
 * `terminals`: also the owner's view of the terminal (terminal/access.ts), on the same workload, told of each launch as in index.ts.
 * `driver`: how agent steps run `claude`.
 */
async function stage(t: TestContext, { terminals = false, driver = 'interactive' as 'interactive' | 'batch' } = {}) {
  const tmux = await privateTmux();
  const listeners: Server[] = [];
  // Listeners first: when close fails, a later hook would not run, and an open listener keeps the test worker alive.
  t.after(() => {
    for (const server of listeners) { server.closeAllConnections(); server.close(); }
    return tmux.close();
  });
  const file = (name: string) => path.join(tmux.dir, name);
  const stubs = file('stubs');
  mkdirSync(stubs);
  mkdirSync(file('repo'));
  writeFileSync(path.join(stubs, 'claude'), CLAUDE, { mode: 0o755 });
  Object.assign(tmux.env, { PATH: `${stubs}:${tmux.env.PATH}`, STAGE: tmux.dir, NODE: process.execPath, CLAUDE_STEP_EXIT_DELAY_MS: '100' });
  const store = createStore(file('data'));
  const broker = new FakeBrokerClient();
  const requestRunner = broker.requestRunner.bind(broker);
  broker.requestRunner = async (request) => {
    const answer = await requestRunner(request);
    if (answer.kind === 'runner') Object.assign(answer.runner, { driver, modelArgs: "--model 'haiku'", env: {}, command: { run: claude.drivers[driver].command, resume: claude.drivers[driver].resume } });
    return answer;
  };
  const config = { port: 0, tickMs: 1000, broker: { url: 'unused' }, maxStepsPerRun: 30, maxParallel: 4, quotaAskAfterMs: 600_000 };
  let skew = 0;
  let access: TerminalAccessService | undefined;
  /** As after a restart: what was not saved is gone. */
  const boot = (between: Between = {}) => {
    const now = () => Date.now() + skew;
    const host = tmux.another({ timeoutMs: 1500 });
    const records = createTerminalRecords({ store, now });
    const workload = (between.workload ?? ((w) => w))(createSupervisedWorkload({ host, replacements: records, now }));
    const shown = access = terminals ? createTerminalAccess({ store, records, host, workload, terminalSocket: tmux.socket, now }) : undefined;
    return createEngine({
      store: between.runs ? { ...store, runs: between.runs(store.runs) } : store, broker, fsm: createFsm(), harnesses: createHarnessAdapters(), scripts: createScriptRunner(), config, now,
      workload, terminalSocket: tmux.socket, legacy: createLegacyWorkload(), terminalOpened: shown && ((id) => shown.opened(id)),
    });
  };
  const at = new Date().toISOString();
  await store.contexts.put({ id: 'ctx', name: 'ctx', cwd: file('repo'), text: '', createdAt: at, updatedAt: at });
  const s = {
    t, tmux, store, file, boot, broker, engine: boot(),
    /** The terminal access of the latest boot. Only with `terminals`. */
    get access(): TerminalAccessService {
      if (!access) throw new Error('this stage has no terminal access');
      return access;
    },
    /** Passes the time that Rails waits before it looks again. */
    skip: (ms: number) => { skew += ms; },
    async start(steps: Step[], edges: [string, string][] = []): Promise<string> {
      const id = `wf-${steps.map((x) => x.id).join('-')}`;
      await store.workflows.put({ id, name: id, version: 1, initialStepId: steps[0].id, variables: [], steps, createdAt: at, updatedAt: at,
        edges: edges.map(([from, to]) => ({ id: `${from}-${to}`, from, to, rule: { kind: 'always' } })) });
      return (await s.engine.start({ workflowId: id, contextId: 'ctx', request: '' })).id;
    },
    run: async (id: string): Promise<Run> => (await store.runs.get(id))!,
    pids: (name: string) => linesOf(file(`starts.${name}`)).map(Number),
    writers: (name: string) => s.pids(name).filter(isAlive).length,
    go: (name: string) => writeFileSync(file(`go.${name}`), ''),
    /** Ticks until it holds. */
    reach: async (id: string, holds: (run: Run) => boolean, what: string): Promise<Run> => {
      let run!: Run;
      await until(async () => { await s.engine.tick(); run = await s.run(id); return holds(run); }, what);
      return run;
    },
    attemptFile: async (id: string, index: number, name: string) => path.join(attemptDir({ stepDir: store.stepDir(id, index), attemptId: (await s.run(id)).history[index].attempt!.id }), name),
    async delivery(id: string, index = 0) {
      const saved = await s.attemptFile(id, index, 'close-delivery.json');
      return existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')) : undefined;
    },
    /** Listens on loopback until the test ends. Returns the port. */
    async listen(server: Server): Promise<number> {
      listeners.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as AddressInfo).port;
    },
    move: (to: 'away' | 'back') => (to === 'away' ? renameSync(tmux.socketPath, `${tmux.socketPath}.away`) : renameSync(`${tmux.socketPath}.away`, tmux.socketPath)),
  };
  return s;
}
export type Stage = Awaited<ReturnType<typeof stage>>;

const position = { x: 0, y: 0 };
export const agent = (id: string): Step => ({ id, name: id, kind: 'agent', model: 'opus', dispatch: `do ${id}`, script: '', position });
/** Works until `go.<id>` exists and then exits with what that says, or 0. Ends by itself after a minute. Writes where it runs to `pwd.<id>`. */
export const script = (id: string, code = 0): Step => ({ id, name: id, kind: 'script', model: '', dispatch: '', position,
  script: `echo $$ >> "$STAGE/starts.${id}"\npwd -P > "$STAGE/pwd.${id}"\nfor ((n = 0; n < 1200; n++)); do [ -e "$STAGE/go.${id}" ] && exit ${code}; sleep .05; done\nexit 98` });
export const split: Step = { id: 'split', name: 'split', kind: 'split', model: '', dispatch: '', script: '', position };
export const journey = (what: string, run: (s: Stage) => Promise<void>, with_: { terminals?: boolean; driver?: 'interactive' | 'batch' } = {}) => void test(what, options, async (t) => run(await stage(t, with_)));
export const over = (run: Run) => TERMINAL.has(run.status);

export async function working(s: Stage, name: string): Promise<string> {
  const id = await s.start([agent(name)]);
  await s.reach(id, (r) => r.history[0]?.attempt?.lifecycle.kind === 'running' && s.writers(name) === 1, 'the agent works');
  return id;
}
export async function assertFinished(s: Stage, id: string, name: string): Promise<void> {
  const r = await s.reach(id, over, 'the step ends');
  assert.deepEqual([r.status, r.history[0].exitCode, r.error, r.history.length], ['done', 0, undefined, 1]);
  assert.equal(await readFile(path.join(s.store.artifactsDir(id), `0-${name}.md`), 'utf8'), 'DONE');
  assert.match(await readFile(path.join(s.store.stepDir(id, 0), 'log.txt'), 'utf8'), /from the transcript/);
  assert.equal(await readFile(path.join(s.store.stepDir(id, 0), 'session'), 'utf8'), 's-1');
  assert.deepEqual([linesOf(s.file(`stdin.${name}`)), s.pids(name).length, linesOf(s.file(`typed.${name}`))], [['tty'], 1, ['/exit']]);
}
