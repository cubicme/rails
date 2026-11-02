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
import { RESERVED_VARS } from '../../shared/types';
import { BrokerRequestError } from '../brokerClient';
import type {
  Agent,
  AgentFailure,
  AgentId,
  AgentUsage,
  Ask,
  Context,
  ModelSettings,
  Prompt,
  PromptSection,
  Protocol,
  Report,
  Run,
  RunContext,
  Step,
  Vars,
  Workflow,
} from '../../shared/types';
import type {
  AgentAdapter,
  AgentAllocator,
  AgentCatalog,
  AgentInvocation,
  AgentRegistry,
  Allocation,
  AllocationRequest,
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
  Transition,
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
// Agents: catalog, allocator, adapters, script runner
// ---------------------------------------------------------------------------

export const FAKE_AGENTS: Agent[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [{ id: 'sonnet' }, { id: 'opus', label: 'Opus' }],
    drivers: ['batch', 'interactive'],
    defaultDriver: 'batch',
  },
  {
    id: 'codex',
    label: 'Codex',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    models: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }],
    drivers: ['batch'],
    defaultDriver: 'batch',
  },
];

export class FakeCatalog implements AgentCatalog {
  readonly agents: Agent[];
  constructor(agents: Agent[] = FAKE_AGENTS) {
    this.agents = structuredClone(agents);
  }
  all(): Agent[] {
    return structuredClone(this.agents);
  }
  get(id: AgentId): Agent | undefined {
    const agent = this.agents.find((a) => a.id === id);
    return agent && structuredClone(agent);
  }
  /**
   * The model only for the preferred agent; the effort only when `agent` lists it. Agent steps always get a
   * driver: the step's when `agent` lists it, else `agent`'s default. Script steps get {}.
   */
  settingsFor(step: Step, agent: AgentId): ModelSettings {
    if (step.kind === 'script') return {};
    const served = this.get(agent);
    const settings: ModelSettings = {};
    if (step.model && agent === step.agent) settings.model = step.model;
    if (step.effort && served?.efforts.includes(step.effort)) settings.effort = step.effort;
    const driver = step.driver && served?.drivers.includes(step.driver) ? step.driver : served?.defaultDriver;
    if (driver) settings.driver = driver;
    return settings;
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

/**
 * Adapter whose "agent" leaves its final message in lastMessageFile (written by the test).
 * `readSession` returns `session` (the token every finished step "ran"); `resumeCommand` renders
 * only when `resumeTemplate` is on, like a driver with a `resume` template.
 */
export class FakeAdapter implements AgentAdapter {
  readFailure?: AgentAdapter['readFailure'];
  readonly commands: AgentInvocation[] = [];
  readonly settings: ModelSettings[] = [];
  readonly resumes: { inv: AgentInvocation; settings: ModelSettings; session: string }[] = [];
  /** When set, `command` and `resumeCommand` throw this message for a model or an effort. */
  rejectSettings?: string;
  /** The resume token `readSession` reports. */
  session?: string;
  /** When set, `readSession` rejects with this message. */
  sessionError?: string;
  /** Whether the driver has a resume template. */
  resumeTemplate = false;
  constructor(readonly id: AgentId) {}
  private checkSettings(settings: ModelSettings): void {
    if (this.rejectSettings && (settings.model !== undefined || settings.effort !== undefined)) throw new Error(this.rejectSettings);
  }
  command(inv: AgentInvocation, settings: ModelSettings): string {
    this.checkSettings(settings);
    this.commands.push(inv);
    this.settings.push(settings);
    return `fake-${this.id} < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }
  resumeCommand(inv: AgentInvocation, settings: ModelSettings, session: string): string | undefined {
    if (!this.resumeTemplate) return undefined;
    this.checkSettings(settings);
    this.resumes.push({ inv, settings, session });
    return `fake-${this.id} --resume ${session} < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }
  async readLastMessage(inv: AgentInvocation): Promise<string | undefined> {
    return readIfExists(inv.lastMessageFile);
  }
  async readSession(_inv: AgentInvocation): Promise<string | undefined> {
    if (this.sessionError) throw new Error(this.sessionError);
    return this.session;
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

  async ensureSession(runId: string, cwd: string): Promise<void> {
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
    return this.sessions.has(runId);
  }
  async killSession(runId: string): Promise<void> {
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

// ---------------------------------------------------------------------------
// Fsm: a small, pure implementation of the contract in server/interfaces.ts, so
// engine tests do not depend on server/fsm.ts. Records composePrompt inputs.
// ---------------------------------------------------------------------------

const HEADINGS: Record<PromptSection['kind'], string> = {
  project: 'Project context',
  request: 'Request',
  task: 'Task',
  previous: 'Previous step',
  answer: 'Answer',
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
      lines.push('To ask the user instead, end with `ASK: <question>` or `ASK: {"title": "<question>", "options": ["a", "b"]}`.');
      return lines.join('\n');
    }
  }
}

const REPORT_LINE = /^[\s>*_#-]*(OUTCOME|VARS|ASK)[*_]*\s*:[*_\s]*(.*?)[*_\s]*$/;

/** ASK value -> Ask: a JSON object with a non-blank title, else the whole value as a plain title; blank -> none. */
function parseAsk(value: string): Ask | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { title, options, to } = parsed as Record<string, unknown>;
      if (typeof title === 'string' && title.trim()) {
        const opts: string[] = [];
        for (const o of Array.isArray(options) ? options : []) {
          const t = typeof o === 'string' ? o.trim() : '';
          if (t && !opts.some((x) => x.toLowerCase() === t.toLowerCase())) opts.push(t);
        }
        return { title: title.trim(), options: opts, to: typeof to === 'string' && to.trim() ? to.trim() : 'user' };
      }
    }
  } catch {
    // not JSON: a plain title
  }
  return { title: value, options: [], to: 'user' };
}

export class FakeFsm implements Fsm {
  readonly composed: PromptInput[] = [];

  protocolFor(workflow: Workflow, stepId: string, artifactsDir: string): Protocol {
    const outcomes: string[] = [];
    for (const e of workflow.edges) if (e.from === stepId && e.rule.kind === 'outcome') outcomes.push(e.rule.label);
    return { outcomes, outcomeRequired: outcomes.length >= 2, artifactsDir };
  }

  composePrompt(input: PromptInput): Prompt {
    this.composed.push(structuredClone(input));
    const { step, project, request, context, protocol, previous, answer, resumed } = input;
    const answerSection: PromptSection[] = answer ? [{ kind: 'answer', ...structuredClone(answer) }] : [];
    if (answer && resumed) return { sections: [...answerSection, { kind: 'protocol', protocol: structuredClone(protocol) }] };
    const sections: PromptSection[] = [{ kind: 'project', text: project.text, cwd: project.cwd }];
    if (request.trim()) sections.push({ kind: 'request', text: request });
    sections.push({ kind: 'task', dispatch: step.dispatch });
    if (previous) sections.push({ kind: 'previous', ...previous });
    sections.push(...answerSection);
    if (Object.keys(context.vars).length) sections.push({ kind: 'variables', vars: { ...context.vars } });
    if (context.artifacts.length) sections.push({ kind: 'artifacts', dir: protocol.artifactsDir, items: structuredClone(context.artifacts) });
    sections.push({ kind: 'protocol', protocol: structuredClone(protocol) });
    return { sections };
  }

  renderPrompt(prompt: Prompt): string {
    return prompt.sections.map((s) => `# ${HEADINGS[s.kind]}\n\n${renderSection(s)}\n`).join('\n');
  }

  parseReport(output: string | undefined): Report {
    let outcome: string | undefined;
    let ask: Ask | undefined;
    let vars: Vars = {};
    for (const raw of (output ?? '').split('\n')) {
      const m = REPORT_LINE.exec(raw.replace(/`/g, ''));
      if (!m) continue;
      const value = m[2].trim();
      if (m[1] === 'OUTCOME') {
        outcome = value.replace(/\.$/, '').trim() || undefined;
      } else if (m[1] === 'ASK') {
        ask = parseAsk(value);
      } else {
        vars = {};
        try {
          const parsed: unknown = JSON.parse(value);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) vars[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
          }
        } catch {
          vars = {};
        }
      }
    }
    return { ...(outcome !== undefined ? { outcome } : {}), vars, ...(ask ? { ask } : {}) };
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

  transition(workflow: Workflow, stepId: string, result: { exitCode: number; report: Report }): Transition {
    const edges = workflow.edges.filter((e) => e.from === stepId);
    const next = (e: (typeof edges)[number]): Transition => ({ kind: 'next', stepId: e.to, edgeId: e.id });
    if (result.exitCode !== 0) {
      const err = edges.find((e) => e.rule.kind === 'error');
      return err ? next(err) : { kind: 'fail', reason: `step exited ${result.exitCode}` };
    }
    if (edges.length === 0) return { kind: 'done' };
    if (edges.length === 1 && edges[0].rule.kind !== 'error') return next(edges[0]);
    const outcome = result.report.outcome?.trim().toLowerCase();
    const match = edges.find((e) => e.rule.kind === 'outcome' && e.rule.label.trim().toLowerCase() === outcome);
    if (outcome && match) return next(match);
    const fallback = edges.find((e) => e.rule.kind === 'fallback');
    if (fallback) return next(fallback);
    return { kind: 'fail', reason: `no edge for outcome ${result.report.outcome ?? '(none)'}` };
  }
}

// ---------------------------------------------------------------------------
// Broker: client and harness adapters (round 7). The engine moves to these in wave 2.2.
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
 * model, an effort that is not a level or that no harness accepts for the model) throws a
 * BrokerRequestError with the broker's problems, as the HTTP client does on a 400; a refusal is not kept.
 */
export class FakeBrokerClient implements BrokerClient {
  /** What `catalog()` serves and `decide` reads; a test may replace or change it. */
  catalogValue: Catalog;
  /** Answers set by the test, by request key. They win over `decide` for a key not yet answered. */
  readonly answers = new Map<string, Assignment>();
  readonly requests: RunnerRequest[] = [];
  readonly reports: Array<{ assignmentId: string; report: AttemptReport }> = [];
  /** When set, the next `catalog()` or `requestRunner()` throws it, then it is cleared. `report()` never throws, as the port says. */
  failNext?: Error;
  /** The first answer given for each key. */
  private readonly given = new Map<string, Assignment>();
  private assignments = 0;

  constructor(catalog: Catalog = FAKE_CATALOG) {
    this.catalogValue = structuredClone(catalog);
  }

  private throwIfFailing(): void {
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
    return structuredClone(assignment);
  }

  /** The model and effort problems of broker/application/broker.ts, with its wording. */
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
    return problems;
  }

  async report(assignmentId: string, report: AttemptReport): Promise<void> {
    this.reports.push({ assignmentId, report: structuredClone(report) });
  }

  /**
   * The default answer: the broker's selection over `catalogValue`, without usage windows (every account
   * has room). A test may replace it.
   *   harness  the harnesses in catalog order that run the model, accept the effort and have every need;
   *            only the pinned one when pinned. None fits: `none`.
   *   account  over those harnesses in order, the first account of the model's provider that lists the
   *            harness: a personal step takes one that serves personal (a pin too: a pinned work-only
   *            account gives `none`); a work step takes one that serves work, else a personal-only one.
   *   driver   interactive when the step needs it, else the harness's defaultDriver.
   */
  decide(request: RunnerRequest): Assignment {
    const none = (reason: string): Assignment => ({ kind: 'none', reason });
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
    let refused: string | undefined;
    for (const harness of fit) {
      for (const account of this.catalogValue.accounts) {
        if (account.provider !== model.provider || !account.harnesses.includes(harness.id)) continue;
        if (request.pin !== undefined && account.id !== request.pin.account) continue;
        if (personal && !account.serves.includes('personal')) {
          refused ??= `account ${account.id} serves only work steps; a personal step cannot run on it`;
        } else if (personal || account.serves.includes('work')) first.push({ harness, account });
        else fallback.push({ harness, account });
      }
    }
    const pick = first[0] ?? fallback[0];
    if (pick === undefined) {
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
    return { kind: 'runner', runner };
  }
}

const SESSION_TOKEN = /^[A-Za-z0-9_-]+$/;

/**
 * A harness adapter whose commands are markers naming the runner's harness, account and model args.
 * Its readers return what the test set; `readLastMessage` reads the invocation's lastMessageFile
 * when `lastMessage` is not set, like FakeAdapter.
 */
export class FakeHarnessAdapter implements HarnessAdapter {
  readonly commands: { inv: AgentInvocation; runner: Runner }[] = [];
  readonly resumes: { inv: AgentInvocation; runner: Runner; session: string }[] = [];
  lastMessage?: string;
  session?: string;
  failure?: AgentFailure;
  tokens?: TokenUsage;
  constructor(readonly kind: HarnessKind) {}

  command(inv: AgentInvocation, runner: Runner): string {
    this.commands.push({ inv: structuredClone(inv), runner: structuredClone(runner) });
    return `fake-${runner.harness} account=${runner.account} args=[${runner.modelArgs}] < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }
  resumeCommand(inv: AgentInvocation, runner: Runner, session: string): string | undefined {
    if (runner.command.resume === undefined || !SESSION_TOKEN.test(session)) return undefined;
    this.resumes.push({ inv: structuredClone(inv), runner: structuredClone(runner), session });
    return `fake-${runner.harness} account=${runner.account} args=[${runner.modelArgs}] --resume ${session} < "${inv.promptFile}" | tee "${inv.logFile}"`;
  }
  async readSession(_inv: AgentInvocation): Promise<string | undefined> {
    return this.session;
  }
  async readLastMessage(inv: AgentInvocation): Promise<string | undefined> {
    return this.lastMessage ?? readIfExists(inv.lastMessageFile);
  }
  async readFailure(_inv: AgentInvocation): Promise<AgentFailure | undefined> {
    return this.failure;
  }
  async readTokenUsage(_inv: AgentInvocation): Promise<TokenUsage | undefined> {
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
