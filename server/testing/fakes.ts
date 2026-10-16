// In-memory fakes of the engine's dependencies, for tests only.
// Step directories are real (under a temp root) because the engine writes prompt files
// and the fake executor signals completion through the same `exit` file as the real one.

import { mkdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentId, AgentUsage, Context, ModelSettings, Run, Workflow } from '../../shared/types';
import type {
  AgentAdapter,
  AgentAllocator,
  AgentInvocation,
  AgentRegistry,
  Allocation,
  AllocationRequest,
  Collection,
  Executor,
  RunStepOptions,
  ScriptRunner,
  Store,
} from '../interfaces';

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export class MemoryCollection<T extends { id: string }> implements Collection<T> {
  readonly items = new Map<string, T>();
  /** When set, `get`/`list` throw for this id (simulates a corrupt record). */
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

export class MemoryStore implements Store {
  contexts = new MemoryCollection<Context>();
  workflows = new MemoryCollection<Workflow>();
  runs = new MemoryCollection<Run>();
  constructor(readonly root: string) {}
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
}

export class FakeAllocator implements AgentAllocator {
  readonly requests: AllocationRequest[] = [];
  readonly recorded: { agent: AgentId; runId: string }[] = [];
  /** Agents whose quota is "exhausted"; they are swapped for the other one. */
  readonly exhausted = new Set<AgentId>();

  async allocate(req: AllocationRequest): Promise<Allocation> {
    this.requests.push(req);
    if (this.exhausted.has(req.preferred)) {
      const agent: AgentId = req.preferred === 'claude' ? 'codex' : 'claude';
      return { agent, preferred: req.preferred, isFallback: true, reason: `${req.preferred} quota exceeded, using ${agent}` };
    }
    return { agent: req.preferred, preferred: req.preferred, isFallback: false, reason: 'preferred' };
  }
  async recordUsage(agent: AgentId, runId: string): Promise<void> {
    this.recorded.push({ agent, runId });
  }
  async usage(): Promise<Record<AgentId, AgentUsage>> {
    const weekStart = '2026-10-12';
    const count = (a: AgentId) => this.recorded.filter((r) => r.agent === a).length;
    return {
      claude: { used: count('claude'), quota: 100, weekStart },
      codex: { used: count('codex'), quota: 100, weekStart },
    };
  }
}

/** Adapter whose "agent" leaves its final message in lastMessageFile (written by the test). */
export class FakeAdapter implements AgentAdapter {
  readonly commands: AgentInvocation[] = [];
  readonly settings: ModelSettings[] = [];
  /** When set, `command` throws this message for any non-empty settings. */
  rejectSettings?: string;
  constructor(readonly id: AgentId) {}
  command(inv: AgentInvocation, settings: ModelSettings): string {
    if (this.rejectSettings && Object.keys(settings).length > 0) throw new Error(this.rejectSettings);
    this.commands.push(inv);
    this.settings.push(settings);
    return `fake-${this.id} < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }
  async readLastMessage(inv: AgentInvocation): Promise<string | undefined> {
    return readIfExists(inv.lastMessageFile);
  }
}

export class FakeAgentRegistry implements AgentRegistry {
  readonly adapters: Record<AgentId, FakeAdapter> = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex') };
  get(id: AgentId): FakeAdapter {
    const a = this.adapters[id];
    if (!a) throw new Error(`unknown agent ${id}`);
    return a;
  }
  ids(): AgentId[] {
    return ['claude', 'codex'];
  }
}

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

export class FakeExecutor implements Executor {
  readonly sessions = new Set<string>();
  readonly ensured: { session: string; cwd: string }[] = [];
  readonly steps: RunStepOptions[] = [];
  readonly killed: string[] = [];
  /** When set, runStep rejects with this message. */
  failRunStep?: string;

  async ensureSession(session: string, cwd: string): Promise<void> {
    this.ensured.push({ session, cwd });
    this.sessions.add(session);
  }
  async runStep(opts: RunStepOptions): Promise<void> {
    if (this.failRunStep) throw new Error(this.failRunStep);
    if (!this.sessions.has(opts.session)) throw new Error(`no session ${opts.session}`);
    this.steps.push(structuredClone(opts));
  }
  async stepExit(stepDir: string): Promise<number | undefined> {
    const raw = await readIfExists(path.join(stepDir, 'exit'));
    if (raw === undefined || !/^\s*-?\d+\s*$/.test(raw)) return undefined;
    return Number.parseInt(raw, 10);
  }
  async isSessionAlive(session: string): Promise<boolean> {
    return this.sessions.has(session);
  }
  async killSession(session: string): Promise<void> {
    this.killed.push(session);
    this.sessions.delete(session);
  }
  attachCommand(session: string): string {
    return `tmux attach -t ${session}`;
  }

  /** Test helper: simulates the step's run.sh finishing with `code`. */
  async finish(stepDir: string, code: number): Promise<void> {
    await writeFile(path.join(stepDir, 'exit'), `${code}\n`);
  }
}
