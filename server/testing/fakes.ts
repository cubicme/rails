// In-memory fakes of the engine's dependencies, for tests only.
// Run, step and artifact directories are real (under a temp root) because the engine writes
// prompt and message files there and the fake executor signals completion through the same
// `exit` file as the real one.

import { mkdirSync, mkdtempSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  Account,
  Assignment,
  AttemptReport,
  Catalog,
  Driver,
  Effort,
  Harness,
  HarnessKind,
  Runner,
  RunnerRequest,
  TokenUsage,
} from '../../shared/broker';
import { EFFORT_LEVELS } from '../../shared/broker';
import type { EndingSoFar, LaunchAnswer, Observation } from '../../shared/attempt';
import { RESERVED_VARS } from '../../shared/types';
import { BrokerRequestError } from '../brokerClient';
import { createFsm } from '../fsm';
import { attachCommand } from '../terminal/attach';
import { openWithdrawal } from '../workload/attemptFiles';
import type {
  AgentFailure,
  Context,
  Prompt,
  PromptSection,
  Protocol,
  Report,
  Run,
  RunContext,
  Vars,
  Workflow,
} from '../../shared/types';
import type {
  AgentInvocation,
  AttemptRef,
  BrokerClient,
  Collection,
  Executor,
  Fsm,
  HarnessAdapter,
  HarnessAdapters,
  PromptInput,
  RunStepOptions,
  ScriptRunner,
  Store,
  TerminalAccess,
  TerminalHost,
  TerminalPlan,
  TerminalServer,
  TerminalSession,
  TerminalWindow,
  Transition,
  WorkloadPort,
  WorkloadSpec,
} from '../interfaces';

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class MemoryCollection<T extends { id: string }> implements Collection<T> {
  readonly items = new Map<string, T>();
  /** When set, `get` throws for this id (simulates a corrupt record). */
  failOn?: string;

  async list(): Promise<T[]> {
    return [...this.items.values()].map((v) => structuredClone(v));
  }
  async get(id: string): Promise<T | undefined> {
    if (id === this.failOn) throw new Error(`corrupt record ${id}`);
    const v = this.items.get(id);
    return v === undefined ? undefined : structuredClone(v);
  }
  async put(item: T): Promise<void> {
    this.items.set(item.id, structuredClone(item));
  }
  async remove(id: string): Promise<void> {
    this.items.delete(id);
  }
}

/** Collections in memory; run, step and artifact directories on disk under `root` (a fresh temp dir by default). */
export class MemoryStore implements Store {
  contexts = new MemoryCollection<Context>();
  workflows = new MemoryCollection<Workflow>();
  runs = new MemoryCollection<Run>();
  readonly root: string;

  constructor(root?: string) {
    this.root = root ?? mkdtempSync(path.join(os.tmpdir(), 'rails-memory-store-'));
  }
  runDir(runId: string): string {
    const dir = path.join(this.root, 'runs', runId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  stepDir(runId: string, index: number): string {
    const dir = path.join(this.runDir(runId), 'steps', String(index));
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  artifactsDir(runId: string): string {
    const dir = path.join(this.runDir(runId), 'artifacts');
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  /** Removes `root` and everything under it. */
  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Script runner
// ---------------------------------------------------------------------------

/** Script runner whose "script" output is whatever the test writes to logFile. */
export class FakeScriptRunner implements ScriptRunner {
  readonly calls: { inv: AgentInvocation; source: string }[] = [];
  async command(inv: AgentInvocation, scriptSource: string): Promise<string> {
    this.calls.push({ inv, source: scriptSource });
    const file = path.join(path.dirname(inv.promptFile), 'script.sh');
    await writeFile(file, scriptSource);
    return `bash "${file}" 2>&1 | tee "${inv.logFile}"`;
  }
  async readLastMessage(inv: AgentInvocation): Promise<string | undefined> {
    return (await readIfExists(inv.logFile))?.trim();
  }
}

// ---------------------------------------------------------------------------
// Executor: sessions are a set of run ids; nothing is executed.
// ---------------------------------------------------------------------------

export class FakeExecutor implements Executor {
  /** Run ids whose session is "alive". */
  readonly sessions = new Set<string>();
  readonly ensured: { runId: string; cwd: string }[] = [];
  readonly steps: RunStepOptions[] = [];
  readonly killed: string[] = [];
  /** When set, runStep rejects with this message. */
  failRunStep?: string;
  /** An inconclusive session probe must prevent both cleanup and new launches. */
  failSessionProbe?: string;

  async ensureSession(runId: string, cwd: string): Promise<void> {
    if (this.failSessionProbe) throw new Error(this.failSessionProbe);
    this.ensured.push({ runId, cwd });
    this.sessions.add(runId);
  }
  async runStep(opts: RunStepOptions): Promise<void> {
    if (this.failRunStep) throw new Error(this.failRunStep);
    if (!this.sessions.has(opts.runId)) throw new Error(`no session for run ${opts.runId}`);
    this.steps.push(structuredClone(opts));
  }
  async stepExit(stepDir: string): Promise<number | undefined> {
    const raw = await readIfExists(path.join(stepDir, 'exit'));
    if (raw === undefined || !/^\s*-?\d+\s*$/.test(raw)) return undefined;
    return Number.parseInt(raw, 10);
  }
  async isSessionAlive(runId: string): Promise<boolean> {
    if (this.failSessionProbe) throw new Error(this.failSessionProbe);
    return this.sessions.has(runId);
  }
  async killSession(runId: string): Promise<void> {
    if (this.failSessionProbe) throw new Error(this.failSessionProbe);
    this.killed.push(runId);
    this.sessions.delete(runId);
  }
  attachCommand(runId: string): string {
    return `tmux attach -t wf-${runId}`;
  }

  /** The options the step with `index` of `runId` was launched with (latest launch wins). */
  launched(runId: string, index: number): RunStepOptions | undefined {
    return [...this.steps].reverse().find((s) => s.runId === runId && s.stepIndex === index);
  }
  /** Test helper: simulates the step's run.sh finishing with `code`. */
  async finish(stepDir: string, code: number): Promise<void> {
    await writeFile(path.join(stepDir, 'exit'), `${code}\n`);
  }
}

interface FakeWindow { window: string; pane: string; panePid: number; label: string; argv: string[]; live: boolean; synchronized: boolean; typed: string[] }
interface FakeSession { session: string; runId: string; name: string; revision: number; windows: FakeWindow[] }
interface FakeServer { server: TerminalServer; lost: boolean; frozen: boolean; sessions: FakeSession[]; queued: (() => void)[] }

/**
 * Terminal servers in memory. It keeps the promises of TerminalHost: see contracts.ts, which runs the same tests on this one and on
 * real tmux. A call to a frozen server is answered at once as timed out, and is carried out when it thaws.
 */
export class FakeTerminalHost implements TerminalHost {
  private readonly listening = new Map<string, FakeServer>();
  /** They run, but another one has their path. */
  private displaced: FakeServer[] = [];
  /** The server that Rails uses, by path. */
  private readonly used = new Map<string, TerminalServer>();
  private pid = 1000;

  // What tests do to the server on a socket.
  lose(socket: string): void { this.on(socket).lost = true; }
  freeze(socket: string): void { this.on(socket).frozen = true; }
  thaw(socket: string): void {
    const it = this.on(socket);
    it.frozen = false;
    for (const late of it.queued.splice(0)) late();
  }
  end(socket: string): void { this.listening.delete(socket); }
  /** Another server takes the path. Its ids are the same as those of the first one, and its first session has this name. `made`: it says that its own path is another one. */
  replace(socket: string, name = 'other', made?: string): void {
    const before = this.on(socket);
    const copy = structuredClone(before.sessions).map((s, i) => ({ ...s, runId: '', name: i ? `other ${s.session}` : name, windows: s.windows.map((w) => ({ ...w, panePid: ++this.pid, typed: [] })) }));
    this.displaced.push(before);
    const it = this.made(socket);
    if (made !== undefined) it.server.path = `/fake/${made}/${socket}`;
    this.listening.set(socket, { ...it, sessions: copy });
  }
  endDisplaced(): void { this.displaced = []; }
  synchronize(window: TerminalWindow, on: boolean): void { this.running(window.server)!.sessions.flatMap((s) => s.windows).find((w) => w.pane === window.pane)!.synchronized = on; }
  sessionsOn(socket: string): readonly FakeSession[] { return this.on(socket).sessions; }
  windowsOf({ server, session }: TerminalSession): readonly FakeWindow[] { return this.running(server)?.sessions.find((s) => s.session === session)?.windows ?? []; }

  private on(socket: string): FakeServer {
    const it = this.listening.get(socket);
    if (!it) throw new Error(`no fake terminal server on ${socket}`);
    return it;
  }
  private made(socket: string): FakeServer {
    return { server: { path: `/fake/${socket}`, boot: 'boot', pid: ++this.pid, startedAt: this.pid }, lost: false, frozen: false, sessions: [], queued: [] };
  }
  private running({ pid, startedAt, boot, path: at }: TerminalServer): FakeServer | undefined {
    return [...this.listening.values(), ...this.displaced].find(({ server: s }) => s.pid === pid && s.startedAt === startedAt && s.boot === boot && s.path === at);
  }
  private access(server: TerminalServer): TerminalAccess {
    const it = this.running(server);
    if (!it) return { kind: 'ended', why: 'the fake server ended' };
    if (this.displaced.includes(it)) return { kind: 'replaced', why: 'another fake server listens' };
    if (it.frozen) return { kind: 'disconnected', why: 'the fake server is frozen', repairable: false };
    return it.lost ? { kind: 'disconnected', why: 'the fake socket is missing', repairable: true } : { kind: 'connected' };
  }
  /** Carries it out now, or when the server thaws. */
  private ask(server: TerminalServer, act: (it: FakeServer) => void): TerminalAccess {
    const access = this.access(server), it = this.running(server)!;
    if (access.kind === 'connected') act(it);
    else if (access.kind === 'disconnected' && !access.repairable) it.queued.push(() => act(it));
    return access;
  }
  /** The server for a run. Started if `start` and there is none. */
  private serverFor(socket: string, bound: TerminalServer | undefined, start: boolean): FakeServer | { why: string } {
    const before = bound && this.running(bound) ? bound : this.used.get(`/fake/${socket}`);
    if (before && this.running(before)) {
      const access = start ? this.repaired(before) : this.access(before);
      return access.kind === 'connected' ? this.running(before)! : { why: access.why };
    }
    if (!this.listening.has(socket)) {
      if (!start) return { why: 'no fake server listens' };
      this.listening.set(socket, this.made(socket));
    }
    const it = this.on(socket), access = this.access(it.server);
    if (access.kind !== 'connected') return { why: access.why };
    if (it.server.path !== `/fake/${socket}`) return { why: `another fake server listens, which was made at ${it.server.path}` };
    this.used.set(it.server.path, it.server);
    return it;
  }
  private repaired(server: TerminalServer): TerminalAccess {
    const access = this.access(server);
    if (access.kind === 'disconnected' && access.repairable) this.running(server)!.lost = false;
    return this.access(server);
  }
  private sessionOf(it: FakeServer, runId: string, byName: boolean): FakeSession | undefined {
    const session = it.sessions.find((s) => s.runId === runId) ?? (byName ? it.sessions.find((s) => s.runId === '' && s.name === `wf-${runId}`) : undefined);
    if (session) session.runId = runId;
    return session;
  }
  /** No two sessions have the same name. */
  private free(it: FakeServer, name: string, session: string): string { return it.sessions.some((s) => s.session !== session && s.name === name) ? `${name} ${session}` : name; }

  ensureSession: TerminalHost['ensureSession'] = async ({ socket, runId, bound }) => {
    const it = this.serverFor(socket, bound, true);
    if ('why' in it) return { kind: 'unknown', why: it.why };
    let session = this.sessionOf(it, runId, !bound);
    if (!session) {
      const id = `$${it.sessions.length}`;
      it.sessions.push(session = { session: id, runId, name: this.free(it, `wf-${runId}`, id), revision: 0, windows: [] });
    }
    return { kind: 'ready', terminal: { server: it.server, session: session.session } };
  };

  open: TerminalHost['open'] = async ({ terminal: { server, session }, label, argv }) => {
    let window: FakeWindow | undefined;
    const access = this.ask(server, (it) => {
      const ids = it.sessions.flatMap((s) => s.windows).length + 1;
      const made: FakeWindow = { window: `@${ids}`, pane: `%${ids}`, panePid: ++this.pid, label, argv, live: true, synchronized: false, typed: [] };
      const to = it.sessions.find((s) => s.session === session);
      to?.windows.push(made);
      window = to && made;
    });
    if (access.kind !== 'connected') return { kind: 'unknown', why: access.why };
    return window ? { kind: 'opened', window: { server, session, window: window.window, pane: window.pane, panePid: window.panePid } } : { kind: 'unknown', why: 'no such session' };
  };

  find: TerminalHost['find'] = async ({ socket, runId, bound }) => {
    if (bound && !this.running(bound)) return { kind: 'missing' };
    const it = this.serverFor(socket, bound, false);
    if ('why' in it) return { kind: 'unknown', why: it.why };
    const session = this.sessionOf(it, runId, !bound);
    return session ? { kind: 'found', terminal: { server: it.server, session: session.session } } : { kind: 'missing' };
  };

  locate: TerminalHost['locate'] = async (server, pane) => {
    const access = this.access(server);
    if (access.kind === 'ended') return { kind: 'missing' };
    if (access.kind !== 'connected') return { kind: 'unknown', why: access.why };
    for (const s of this.running(server)!.sessions) {
      const w = s.windows.find((x) => x.pane === pane.id && x.panePid === pane.pid);
      if (w) return { kind: 'found', window: { server, session: s.session, window: w.window, pane: w.pane, panePid: w.panePid } };
    }
    return { kind: 'missing' };
  };

  probe: TerminalHost['probe'] = async (server) => this.access(server);

  repair: TerminalHost['repair'] = async (server) => this.repaired(server);

  rename: TerminalHost['rename'] = async ({ server, session }, { text, revision }) => {
    let answer: 'applied' | 'superseded' | 'gone' = 'gone';
    const access = this.ask(server, (at) => {
      const it = at.sessions.find((s) => s.session === session);
      if (!it) return;
      answer = revision < it.revision ? 'superseded' : 'applied';
      if (answer === 'applied') Object.assign(it, { name: this.free(at, text, session), revision });
    });
    return access.kind === 'connected' ? { kind: answer } : { kind: 'failed', why: access.why };
  };

  attachCommand: TerminalHost['attachCommand'] = attachCommand;

  sendExit: TerminalHost['sendExit'] = async (window: TerminalWindow) => {
    let problem: string | undefined = 'no such pane';
    const access = this.ask(window.server, () => {
      const it = this.windowsOf(window).find((w) => w.window === window.window && w.pane === window.pane && w.panePid === window.panePid && w.live);
      if (!it) return;
      problem = it.synchronized ? 'the panes of this fake window are synchronized' : undefined;
      if (!it.synchronized) it.typed.push('/exit');
    });
    if (access.kind === 'connected') return problem === undefined ? { kind: 'sent' } : { kind: 'not-sent', why: problem };
    const frozen = access.kind === 'disconnected' && !access.repairable;
    return { kind: frozen ? 'unknown' : 'not-sent', why: access.why };
  };
}

export interface FakeStep extends AttemptRef, WorkloadSpec { runId: string; stepIndex: number; label: string }
interface FakeAttempt { spec: WorkloadSpec; launches: TerminalPlan[]; starts: number; claimedAt?: string; ended?: EndingSoFar; withdrawn?: string; terminal?: TerminalSession; stopAsked: boolean; lost?: boolean; orphaned: boolean; pid: number }

/**
 * Attempts in memory. A launch starts one at once, unless `terminal` says otherwise. It keeps the promises of WorkloadPort
 * (contracts.ts). Tests end the work with finish() or lose(), and make it unobservable with `unclear`.
 */
export class FakeWorkload implements WorkloadPort {
  private readonly attempts = new Map<string, FakeAttempt>();
  private pid = 5000;
  /** What a launch meets. `frozen`: it is not answered, and arrives with thaw(). */
  terminal: 'ready' | 'frozen' | 'broken' = 'ready';
  private readonly frozen: (() => void)[] = [];
  /** Why no attempt can be observed, while set. */
  unclear?: string;
  /** Why the attempts in these step directories cannot be observed, while set. */
  readonly hidden = new Map<string, string>();
  /** Whether the work ends when it is asked to. */
  obeys = true;
  /** The attempts whose work began, in that order. */
  readonly steps: FakeStep[] = [];
  /** The attempts that were asked to stop. */
  readonly stops: AttemptRef[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  private key({ stepDir, attemptId }: AttemptRef): string { return path.join(stepDir, attemptId); }
  of(ref: AttemptRef): Readonly<FakeAttempt> | undefined { return this.attempts.get(this.key(ref)); }
  private made(ref: AttemptRef): FakeAttempt {
    const it = this.attempts.get(this.key(ref));
    if (!it) throw new Error(`no fake attempt ${this.key(ref)}`);
    return it;
  }
  private iso(): string { return new Date(this.now()).toISOString(); }

  finish(ref: AttemptRef, code: number, signal?: string): void {
    const it = this.made(ref);
    if (it.claimedAt === undefined) throw new Error('the attempt was not started');
    it.ended ??= { at: this.iso(), code, ...(signal === undefined ? {} : { signal }), stopped: it.stopAsked };
  }
  /** The newest attempt of the step in this directory. */
  latest(stepDir: string): AttemptRef {
    const step = [...this.steps].reverse().find((s) => s.stepDir === stepDir);
    if (!step) throw new Error(`nothing was started in ${stepDir}`);
    return step;
  }
  finishStep(stepDir: string, code: number): void { this.finish(this.latest(stepDir), code); }
  /** The newest attempt at this step of the run. */
  launched(runId: string, index: number): FakeStep | undefined { return [...this.steps].reverse().find((s) => s.runId === runId && s.stepIndex === index); }
  isLive(ref: AttemptRef): boolean { return this.look(ref).kind === 'alive'; }
  /** The run's steps that still work. */
  live(runId: string): FakeStep[] { return this.steps.filter((s) => s.runId === runId && this.isLive(s)); }
  /** What works for the run dies without a result, as when the machine restarts. */
  loseRun(runId: string): void { for (const step of this.live(runId)) this.lose(step); }
  /** Takes back what stops did to the run's steps, for a test that goes back to before them. */
  revive(runId: string): void {
    for (const step of this.steps.filter((s) => s.runId === runId)) {
      const it = this.made(step);
      if (it.stopAsked) Object.assign(it, { stopAsked: false, ended: undefined });
    }
  }
  /** It dies without a result. */
  lose(ref: AttemptRef): void { this.made(ref).lost = true; }
  orphan(ref: AttemptRef): void { this.made(ref).orphaned = true; }
  thaw(): void {
    this.terminal = 'ready';
    for (const late of this.frozen.splice(0)) late();
  }

  prepare: WorkloadPort['prepare'] = async (ref, spec) => {
    this.attempts.set(this.key(ref), { spec: structuredClone(spec), launches: [], starts: 0, stopAsked: false, orphaned: false, pid: ++this.pid });
  };

  launch: WorkloadPort['launch'] = async (ref, plan) => {
    const it = this.attempts.get(this.key(ref));
    if (!it) return { kind: 'unknown', why: 'the attempt\'s directory is missing' } satisfies LaunchAnswer;
    if (it.claimedAt !== undefined || it.withdrawn !== undefined) return { kind: 'sent' };
    if (this.terminal === 'broken') return { kind: 'refused', why: 'the fake terminal cannot be run' };
    it.launches.push(structuredClone(plan));
    it.terminal ??= { server: plan.bound ?? { path: `/fake/${plan.socket}`, boot: 'boot', pid: 1, startedAt: 1 }, session: '$0' };
    const start = () => {
      if (it.claimedAt !== undefined || it.withdrawn !== undefined) return;
      it.claimedAt = this.iso();
      it.starts++;
      this.steps.push({ ...ref, ...structuredClone(it.spec), runId: plan.runId, stepIndex: Number.parseInt(plan.label, 10), label: plan.label });
    };
    if (this.terminal === 'frozen') {
      this.frozen.push(start);
      return { kind: 'unknown', why: 'the fake terminal does not answer' };
    }
    start();
    return { kind: 'sent' };
  };

  terminalOf: WorkloadPort['terminalOf'] = async (ref) => {
    const it = this.attempts.get(this.key(ref));
    if (this.unclear !== undefined || !it) return { kind: 'unknown', why: this.unclear ?? 'the attempt\'s directory is missing' };
    return it.terminal ? { kind: 'known', terminal: it.terminal } : { kind: 'none' };
  };

  observe: WorkloadPort['observe'] = async (ref) => this.look(ref);
  private look(ref: AttemptRef): Observation {
    const it = this.attempts.get(this.key(ref));
    const unclear = this.unclear ?? this.hidden.get(ref.stepDir);
    if (unclear !== undefined) return { kind: 'unknown', reason: unclear };
    if (!it) return { kind: 'unknown', reason: 'the attempt\'s directory is missing' };
    if (it.withdrawn !== undefined) return { kind: 'never-started', why: it.withdrawn };
    const { claimedAt, ended } = it;
    if (claimedAt === undefined) return { kind: 'unclaimed' };
    if (ended) return ended.stopped === 'unresolved' ? { kind: 'unknown', reason: 'it is open whether it was stopped', claimedAt, ended } : { kind: 'completed', claimedAt, ...ended, stopped: ended.stopped };
    if (it.lost) return { kind: 'dead', claimedAt, evidence: 'released' };
    return { kind: 'alive', claimedAt, orphaned: it.orphaned, pane: { id: `%${it.pid}`, pid: it.pid }, ...(it.orphaned ? { reason: `process ${it.pid + 1} that this step started still runs` } : {}) };
  }

  revoke: WorkloadPort['revoke'] = async (ref, why) => {
    const it = this.attempts.get(this.key(ref));
    if (this.unclear === undefined && it && it.claimedAt === undefined) it.withdrawn ??= why;
    const found = this.look(ref);
    return found.kind === 'unknown' && found.claimedAt === undefined ? { ...found, reason: `${found.reason}. ${openWithdrawal(this.key(ref))}` } : found;
  };
  stop: WorkloadPort['stop'] = async (ref) => {
    const it = this.attempts.get(this.key(ref));
    this.stops.push(ref);
    if (it?.claimedAt !== undefined && !it.ended && !it.orphaned && this.obeys) this.kill(it, 143, 'SIGTERM');
    return this.look(ref);
  };
  forceStop: WorkloadPort['forceStop'] = async (ref) => {
    const it = this.attempts.get(this.key(ref));
    if (it?.claimedAt !== undefined && !it.ended) {
      if (it.orphaned) it.lost = true;
      else this.kill(it, 137, 'SIGKILL');
    }
    return this.look(ref);
  };
  /** The attempts that were looked at for a turn that is over, with the question that goes before typing. */
  readonly closing: { ref: AttemptRef; mayClose: () => Promise<boolean> }[] = [];
  closeTurn: WorkloadPort['closeTurn'] = async (ref, mayClose) => void this.closing.push({ ref, mayClose });
  closeOf: WorkloadPort['closeOf'] = async () => undefined;
  private kill(it: FakeAttempt, code: number, signal: string): void {
    it.stopAsked = true;
    it.ended = { at: this.iso(), code, signal, stopped: true };
  }
}

const HEADINGS: Record<PromptSection['kind'], string> = {
  project: 'Project context',
  request: 'Request',
  task: 'Task',
  previous: 'Previous step',
  answer: 'Answer',
  result: 'Call result',
  tools: 'Tools',
  calls: 'Open calls',
  askCaller: 'Your caller',
  variables: 'Variables',
  artifacts: 'Artifacts',
  protocol: 'How to finish',
};

function renderSection(s: PromptSection): string {
  switch (s.kind) {
    case 'project':
      return `${s.text}\n\nWorking directory: ${s.cwd}`;
    case 'request':
      return s.text;
    case 'task':
      return s.dispatch;
    case 'previous':
      return [`Step: ${s.stepName}`, ...(s.outcome ? [`Outcome: ${s.outcome}`] : []), `Message: ${s.messageArtifact}`].join('\n');
    case 'answer':
      return [
        `Asked by step ${s.askedAt.stepIndex} "${s.request.stepName}" (message: ${s.askedAt.messageArtifact})`,
        `Question: ${s.request.title}`,
        ...(s.request.options.length ? [`Options: ${s.request.options.join(', ')}`] : []),
        ...(s.answer.option !== undefined ? [`Chosen option: ${s.answer.option}`] : []),
        `Answer: ${s.answer.text || '(no text)'}`,
      ].join('\n');
    case 'result':
      return [
        `Continues step ${s.askedAt.stepIndex} "${s.askedAt.stepName}" (${s.how} call ${s.call.id} of tool "${s.call.tool}")`,
        `State: ${s.result.state}`,
        `Outputs: ${JSON.stringify(s.result.outputs)}`,
        ...(s.result.state === 'failed' ? [`Reason: ${s.result.error}`] : []),
        ...(s.result.state === 'ready' ? [`Question: ${s.result.question.title}`] : []),
        ...(s.result.messageArtifact ? [`Message: ${s.result.messageArtifact}`] : []),
      ].join('\n');
    case 'tools':
      return s.tools.map((t) => `- ${t.name}: ${t.description} (inputs: ${t.inputs.map((v) => v.name).join(', ') || 'none'})`).join('\n');
    case 'calls':
      return s.calls.map((c) => `- Call ${c.id}, tool "${c.tool}", request ${c.requestId}: ${c.question.title}`).join('\n');
    case 'askCaller':
      return 'Add "to": "caller" to an ASK to ask the calling step.';
    case 'variables':
      return Object.entries(s.vars).map(([k, v]) => `${k}: ${v}`).join('\n');
    case 'artifacts':
      return [`Directory: ${s.dir}`, ...s.items.map((a) => `- ${a.name} (from ${a.producedBy.stepName})`)].join('\n');
    case 'protocol': {
      const p = s.protocol;
      const lines = [`Write files for later steps to ${p.artifactsDir}.`];
      if (p.outcomes.length) {
        lines.push(`End with \`OUTCOME: <label>\` (${p.outcomeRequired ? 'required' : 'optional'}), one of: ${p.outcomes.join(', ')}`);
      }
      lines.push('Optionally `VARS: {"key": "value"}`; the `cwd` key moves later steps.');
      if (p.ask !== false) lines.push('To ask the user instead, end with `ASK: <question>` or `ASK: {"title": "<question>", "options": ["a", "b"]}`.');
      return lines.join('\n');
    }
  }
}

const realFsm = createFsm();

export class FakeFsm implements Fsm {
  readonly composed: PromptInput[] = [];

  protocolFor(workflow: Workflow, stepId: string, artifactsDir: string): Protocol {
    const outcomes: string[] = [];
    for (const e of workflow.edges) if (e.from === stepId && e.rule.kind === 'outcome') outcomes.push(e.rule.label);
    const step = workflow.steps.find((s) => s.id === stepId);
    const mayNotAsk = step?.kind === 'agent' && step.ask === false;
    return { outcomes, outcomeRequired: outcomes.length >= 2, artifactsDir, ...(mayNotAsk && { ask: false as const }) };
  }

  composePrompt(input: PromptInput): Prompt {
    this.composed.push(structuredClone(input));
    const { step, project, request, context, protocol, previous, answer, result, resumed } = input;
    const answerSection: PromptSection[] = answer
      ? [{ kind: 'answer', ...structuredClone(answer) }]
      : result
        ? [{ kind: 'result', ...structuredClone(result) }]
        : [];
    const callsSection: PromptSection[] = input.calls?.length ? [{ kind: 'calls', calls: structuredClone(input.calls) }] : [];
    const toolsSection: PromptSection[] = input.tools?.length
      ? [{ kind: 'tools', tools: structuredClone(input.tools), ...(input.toolsCwd !== undefined ? { cwd: input.toolsCwd } : {}) }]
      : [];
    if (answerSection.length && resumed) {
      return { sections: [...answerSection, ...toolsSection, ...callsSection, { kind: 'protocol', protocol: structuredClone(protocol) }] };
    }
    const sections: PromptSection[] = [{ kind: 'project', text: project.text, cwd: project.cwd }];
    if (request.trim()) sections.push({ kind: 'request', text: request });
    sections.push({ kind: 'task', dispatch: step.dispatch });
    if (previous) sections.push({ kind: 'previous', ...previous });
    sections.push(...answerSection);
    sections.push(...toolsSection, ...callsSection);
    if (input.caller) sections.push({ kind: 'askCaller' });
    if (Object.keys(context.vars).length) sections.push({ kind: 'variables', vars: { ...context.vars } });
    if (context.artifacts.length) sections.push({ kind: 'artifacts', dir: protocol.artifactsDir, items: structuredClone(context.artifacts) });
    sections.push({ kind: 'protocol', protocol: structuredClone(protocol) });
    return { sections };
  }

  renderPrompt(prompt: Prompt): string {
    return prompt.sections.map((s) => `# ${HEADINGS[s.kind]}\n\n${renderSection(s)}\n`).join('\n');
  }

  parseReport(output: string | undefined, protocol?: Protocol): Report {
    return realFsm.parseReport(output, protocol ?? { outcomes: [], outcomeRequired: false, artifactsDir: '' });
  }

  applyReport(context: RunContext, report: Report, stepCwd: string): RunContext {
    const vars: Vars = { ...context.vars, ...report.vars };
    const raw = report.vars[RESERVED_VARS.cwd]?.trim();
    if (raw) {
      const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
      vars[RESERVED_VARS.cwd] = path.resolve(stepCwd, expanded);
    } else if (raw !== undefined) {
      // A blank cwd keeps the previous directory.
      if (context.vars[RESERVED_VARS.cwd] !== undefined) vars[RESERVED_VARS.cwd] = context.vars[RESERVED_VARS.cwd];
      else delete vars[RESERVED_VARS.cwd];
    }
    return { vars, artifacts: [...context.artifacts] };
  }

  /** The real rules (server/fsm.ts): a copy here drifted from them once. */
  transition(workflow: Workflow, stepId: string, result: { exitCode: number; report: Report }): Transition {
    return realFsm.transition(workflow, stepId, result);
  }
}

// ---------------------------------------------------------------------------
// Broker: client and harness adapters (round 7).
// ---------------------------------------------------------------------------

const CLAUDE_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The catalog of broker/testing/fakes.ts testConfig(), as GET /catalog shows it: claude and codex,
 * fable, opus, gpt-6-astra and gpt-6-luna, and the logins claude-work, claude-personal and chatgpt.
 */
export const FAKE_CATALOG: Catalog = {
  models: [
    { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: CLAUDE_EFFORTS },
    { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: CLAUDE_EFFORTS },
    { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'] },
  ],
  harnesses: [
    {
      id: 'claude',
      kind: 'claude',
      label: 'Claude Code',
      drivers: ['batch', 'interactive'],
      defaultDriver: 'batch',
      capabilities: ['interactive', 'resume'],
      models: {
        fable: { id: 'fable', efforts: CLAUDE_EFFORTS },
        opus: { id: 'claude-opus-5-5', efforts: CLAUDE_EFFORTS },
      },
    },
    {
      id: 'codex',
      kind: 'codex',
      label: 'Codex',
      drivers: ['batch'],
      defaultDriver: 'batch',
      capabilities: ['resume'],
      models: {
        'gpt-6-astra': { id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
        'gpt-6-luna': { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high'] },
      },
    },
  ],
  accounts: [
    { id: 'claude-work', label: 'Claude (work)', provider: 'anthropic', serves: ['work'], harnesses: ['claude'] },
    { id: 'claude-personal', label: 'Claude (personal)', provider: 'anthropic', serves: ['personal'], harnesses: ['claude'] },
    { id: 'chatgpt', label: 'ChatGPT', provider: 'openai', serves: ['work', 'personal'], harnesses: ['codex'] },
  ],
};

/** One fixed pair of command templates per driver, whatever the harness. */
const FAKE_COMMANDS: Record<Driver, { run: string; resume: string }> = {
  batch: {
    run: 'fake-batch {model_args} < "{prompt_file}" | tee "{log_file}"',
    resume: 'fake-batch {model_args} --resume "{session}" < "{prompt_file}" | tee "{log_file}"',
  },
  interactive: {
    run: 'fake-interactive "{prompt_file}" "{last_message_file}" "{log_file}" {model_args}',
    resume: 'fake-interactive "{prompt_file}" "{last_message_file}" "{log_file}" {model_args} --resume "{session}"',
  },
};

function bashQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The {model_args} of broker/application/commands.ts. */
function fakeModelArgs(kind: HarnessKind, harnessModel: string, effort: Effort | undefined): string {
  const model = `${kind === 'codex' ? '-m' : '--model'} ${bashQuote(harnessModel)}`;
  if (effort === undefined) return model;
  if (kind === 'claude') return `${model} --effort ${effort}`;
  if (kind === 'codex') return `${model} -c ${bashQuote(`model_reasoning_effort="${effort}"`)}`;
  return `${model} --thinking ${effort}`;
}

/**
 * A broker in memory. `requestRunner` records every request. The first answer for a key sticks, as with
 * the broker: it comes from `answers` when the test set one for the key, else from `decide`, and a later
 * change of `answers` does not change it. Before `decide`, a request the broker would refuse (an unknown
 * model, an effort that is not a level or that no harness accepts for the model, blocked logins with a
 * pin) throws a BrokerRequestError with the broker's problems, as the HTTP client does on a 400; a
 * refusal is not kept.
 */
export class FakeBrokerClient implements BrokerClient {
  /** What `catalog()` serves and `decide` reads; a test may replace or change it. */
  catalogValue: Catalog;
  /** Answers set by the test, by request key. They win over `decide` for a key not yet answered. */
  readonly answers = new Map<string, Assignment>();
  readonly fallbacks = new Map<string, string>();
  readonly outUntil = new Map<string, string>();
  readonly requests: RunnerRequest[] = [];
  readonly reports: Array<{ assignmentId: string; report: AttemptReport }> = [];
  /** When set, the next `catalog()` or `requestRunner()` throws it, then it is cleared. `report()` never throws, as the port says. */
  failNext?: Error;
  /** While set, every `catalog()` and `requestRunner()` throws it, like a broker that is down. */
  down?: Error;
  afterDecide?: (request: RunnerRequest) => void;
  /** The first answer given for each key. */
  private readonly given = new Map<string, Assignment>();
  private assignments = 0;

  constructor(catalog: Catalog = FAKE_CATALOG) {
    this.catalogValue = structuredClone(catalog);
  }

  private throwIfFailing(): void {
    if (this.down !== undefined) throw this.down;
    const err = this.failNext;
    if (err === undefined) return;
    this.failNext = undefined;
    throw err;
  }

  async catalog(): Promise<Catalog> {
    this.throwIfFailing();
    return structuredClone(this.catalogValue);
  }

  async requestRunner(request: RunnerRequest): Promise<Assignment> {
    this.requests.push(structuredClone(request));
    this.throwIfFailing();
    let assignment = this.given.get(request.key);
    if (assignment === undefined) {
      const set = this.answers.get(request.key);
      if (set === undefined) {
        const problems = this.problemsOf(request);
        if (problems.length > 0) throw new BrokerRequestError(`Invalid runner request: ${problems.join('; ')}`, problems);
      }
      assignment = structuredClone(set ?? this.decide(request));
      this.given.set(request.key, assignment);
    }
    this.afterDecide?.(structuredClone(request));
    return structuredClone(assignment);
  }

  get answeredKeys(): string[] {
    return [...this.given.keys()];
  }

  private problemsOf(request: RunnerRequest): string[] {
    const problems: string[] = [];
    const model = this.catalogValue.models.find((m) => m.id === request.model);
    if (model === undefined) problems.push(`unknown model ${JSON.stringify(request.model)}`);
    if (request.effort !== undefined) {
      if (!EFFORT_LEVELS.includes(request.effort)) problems.push(`effort must be one of ${EFFORT_LEVELS.join(', ')}`);
      else if (model !== undefined && !model.efforts.includes(request.effort)) {
        problems.push(`no harness accepts effort ${request.effort} for ${model.id}`);
      }
    }
    if (request.pin !== undefined && (request.blocked?.length ?? 0) > 0) problems.push('blocked cannot go with a pin');
    return problems;
  }

  async report(assignmentId: string, report: AttemptReport): Promise<void> {
    this.reports.push({ assignmentId, report: structuredClone(report) });
  }

  /**
   * The default answer: the broker's selection over `catalogValue`, with no usage windows: every login has
   * room unless `outUntil` or the request's `blocked` lists it, each taken as live. A test may replace it.
   *   harness  the harnesses in catalog order that run the model, accept the effort and have every need;
   *            only the pinned one when pinned. None fits: `none`.
   *   account  over those harnesses in order, the first account of the model's provider that lists the
   *            harness and is not out or blocked: a personal step takes one that serves personal (a pin too:
   *            a pinned work-only account gives `none`); a work step takes one that serves work, else a
   *            personal-only one.
   *   fallback an unpinned request the model cannot run tries `fallbacks` once, with the same effort and needs.
   *   none     `retryAt` is the earliest time a login that is out or blocked has room again, when one is.
   *   driver   interactive when the step needs it, else the harness's defaultDriver.
   */
  decide(request: RunnerRequest): Assignment {
    const first = this.decideModel(request);
    const target = request.pin === undefined ? this.fallbacks.get(request.model) : undefined;
    if (first.assignment.kind === 'runner' || target === undefined) return first.assignment;
    const second = this.decideModel({ ...request, model: target });
    if (second.assignment.kind === 'runner') {
      second.assignment.runner.reason = `fallback to ${target}: ${second.assignment.runner.reason}`;
      return second.assignment;
    }
    const openings = [first.opening, second.opening].filter((at): at is string => at !== undefined).sort();
    return {
      kind: 'none',
      reason: `${first.assignment.reason}; fallback to ${target}: ${second.assignment.reason}`,
      ...(openings.length > 0 ? { retryAt: openings[0] } : {}),
    };
  }

  private decideModel(request: RunnerRequest): { assignment: Assignment; opening?: string } {
    const none = (reason: string, opening?: string) => ({
      assignment: { kind: 'none', reason, ...(opening !== undefined ? { retryAt: opening } : {}) } as Assignment & { kind: 'none' },
      ...(opening !== undefined ? { opening } : {}),
    });
    const model = this.catalogValue.models.find((m) => m.id === request.model);
    if (model === undefined) return none(`unknown model ${request.model}`);
    const fit = this.catalogValue.harnesses.filter(
      (h) =>
        (request.pin === undefined || h.id === request.pin.harness) &&
        Object.hasOwn(h.models, request.model) &&
        (request.effort === undefined || h.models[request.model].efforts.includes(request.effort)) &&
        (request.needs ?? []).every((need) => h.capabilities.includes(need)),
    );
    if (fit.length === 0) {
      const asked: string[] = [];
      if (request.effort !== undefined) asked.push(`effort ${request.effort}`);
      if (request.needs?.length) asked.push(`needs ${request.needs.join(', ')}`);
      if (request.pin !== undefined) asked.push(`pinned harness ${request.pin.harness}`);
      return none(`no harness runs ${request.model}${asked.length > 0 ? ` with ${asked.join(' and ')}` : ''}`);
    }

    const personal = request.personal === true;
    const first: Array<{ harness: Harness; account: Account }> = [];
    const fallback: Array<{ harness: Harness; account: Account }> = [];
    const out = new Map<string, string>();
    let refused: string | undefined;
    for (const harness of fit) {
      for (const account of this.catalogValue.accounts) {
        if (account.provider !== model.provider || !account.harnesses.includes(harness.id)) continue;
        if (request.pin !== undefined && account.id !== request.pin.account) continue;
        if (personal && !account.serves.includes('personal')) {
          refused ??= `account ${account.id} serves only work steps; a personal step cannot run on it`;
          continue;
        }
        const until = [this.outUntil.get(account.id), request.blocked?.find((b) => b.account === account.id)?.until]
          .filter((at): at is string => at !== undefined).sort().at(-1);
        if (until !== undefined) out.set(account.id, until);
        else if (personal || account.serves.includes('work')) first.push({ harness, account });
        else fallback.push({ harness, account });
      }
    }
    const pick = first[0] ?? fallback[0];
    if (pick === undefined) {
      if (out.size > 0) {
        const logins = [...out].map(([id, until]) => `${id} until ${until}`);
        return none(`every login for ${request.model} is out: ${logins.join(', ')}`, [...out.values()].sort()[0]);
      }
      const scope = request.pin ? ` on pinned account ${request.pin.account}` : personal ? ' for a personal step' : '';
      return none(refused ?? `no account runs ${request.model}${scope}`);
    }

    const { harness, account } = pick;
    const reason = request.pin
      ? `pinned: ${harness.id} on ${account.id}, as the earlier attempt`
      : first.length > 0
        ? `preferred: ${harness.id} on ${account.id}`
        : `work accounts exhausted; using personal account ${account.id}`;
    const driver: Driver = request.needs?.includes('interactive') ? 'interactive' : harness.defaultDriver;
    const harnessModel = harness.models[request.model].id;
    const runner: Runner = {
      assignmentId: `asg-${++this.assignments}`,
      key: request.key,
      harness: harness.id,
      kind: harness.kind,
      account: account.id,
      model: request.model,
      harnessModel,
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      driver,
      env: account.id === 'claude-personal' ? { CLAUDE_CONFIG_DIR: '/Users/test/.claude-personal' } : {},
      command: { ...FAKE_COMMANDS[driver] },
      modelArgs: fakeModelArgs(harness.kind, harnessModel, request.effort),
      reason,
      assignedAt: '2026-11-02T09:00:00.000Z',
    };
    return { assignment: { kind: 'runner', runner } };
  }
}

const SESSION_TOKEN = /^[A-Za-z0-9_-]+$/;

/**
 * A harness adapter whose commands are markers naming the runner's harness, account, env and model
 * args. Its readers return what the test set; `readLastMessage` reads the invocation's
 * lastMessageFile when `lastMessage` is not set. `readFailure` may be replaced by a test (a real
 * log reader, say).
 */
export class FakeHarnessAdapter implements HarnessAdapter {
  readonly commands: { inv: AgentInvocation; runner: Runner }[] = [];
  readonly resumes: { inv: AgentInvocation; runner: Runner; session: string }[] = [];
  lastMessage?: string;
  /** The resume token every finished step "ran". */
  session?: string;
  /** When set, `readSession` rejects with this message. */
  sessionError?: string;
  failure?: AgentFailure;
  /** What `readSessionTokens` returns: the session total in the step's log. */
  tokens?: TokenUsage;
  /** When set, `readSessionTokens` rejects with this message. */
  tokensError?: string;
  /** When set, `command` and `resumeCommand` throw this message, as an adapter that cannot render the runner. */
  commandError?: string;
  constructor(readonly kind: HarnessKind) {}

  private marker(inv: AgentInvocation, runner: Runner, session?: string): string {
    if (this.commandError) throw new Error(this.commandError);
    const env = Object.entries(runner.env).map(([k, v]) => `${k}=${v}`).join(' ');
    const resume = session === undefined ? '' : ` --resume ${session}`;
    return `fake-${runner.harness} account=${runner.account} env=[${env}] args=[${runner.modelArgs}]${resume} < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }

  command(inv: AgentInvocation, runner: Runner): string {
    const command = this.marker(inv, runner);
    this.commands.push({ inv: structuredClone(inv), runner: structuredClone(runner) });
    return command;
  }
  resumeCommand(inv: AgentInvocation, runner: Runner, session: string): string | undefined {
    if (runner.command.resume === undefined || !SESSION_TOKEN.test(session)) return undefined;
    const command = this.marker(inv, runner, session);
    this.resumes.push({ inv: structuredClone(inv), runner: structuredClone(runner), session });
    return command;
  }
  async readSession(_inv: AgentInvocation): Promise<string | undefined> {
    if (this.sessionError) throw new Error(this.sessionError);
    return this.session;
  }
  async readLastMessage(inv: AgentInvocation): Promise<string | undefined> {
    return this.lastMessage ?? readIfExists(inv.lastMessageFile);
  }
  async readFailure(_inv: AgentInvocation): Promise<AgentFailure | undefined> {
    return this.failure;
  }
  async readSessionTokens(_inv: AgentInvocation): Promise<TokenUsage | undefined> {
    if (this.tokensError) throw new Error(this.tokensError);
    return this.tokens;
  }
}

/** One FakeHarnessAdapter for claude and one for codex. Like the real set, `get('pi')` throws. */
export class FakeHarnessAdapters implements HarnessAdapters {
  readonly adapters: Partial<Record<HarnessKind, FakeHarnessAdapter>> = {
    claude: new FakeHarnessAdapter('claude'),
    codex: new FakeHarnessAdapter('codex'),
  };
  get(kind: HarnessKind): FakeHarnessAdapter {
    const adapter = this.adapters[kind];
    if (adapter === undefined) throw new Error(`no harness adapter for ${kind}`);
    return adapter;
  }
}

export const CLAUDE_LIMIT_TEXT = "You've hit your 5-hour limit · resets 12:30am (Asia/Yerevan)";

export function claudeLog(
  session: string,
  opts: { limit?: { resetsAt: number | null }; text?: string; tokens?: { input: number; output: number } } = {},
): string {
  const tokens = opts.tokens ?? { input: 1000, output: 100 };
  const modelUsage = { 'claude-opus-5-5': { inputTokens: tokens.input, outputTokens: tokens.output } };
  const events: unknown[] = [{ type: 'system', subtype: 'init', session_id: session }];
  if (opts.limit) {
    events.push({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
    if (opts.limit.resetsAt !== null) {
      events.push({ type: 'rate_limit_event', session_id: session, rate_limit_info: { status: 'rejected', resetsAt: opts.limit.resetsAt, rateLimitType: 'five_hour' } });
    }
    events.push({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { content: [{ type: 'text', text: CLAUDE_LIMIT_TEXT }] } });
    events.push({
      type: 'result', subtype: 'success', terminal_reason: 'api_error', is_error: true, api_error_status: 429,
      api_error_type: 'rate_limit_error', api_error: 'usage_limit_reached', result: CLAUDE_LIMIT_TEXT, session_id: session, modelUsage,
    });
  } else {
    events.push({ type: 'result', subtype: 'success', is_error: false, result: opts.text ?? 'Done.', session_id: session, modelUsage });
  }
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}
