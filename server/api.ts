// HTTP API. Routes and response shapes follow the table in shared/api.ts.
// Mounted at /api by index.ts, which also installs express.json() and CORS.

import { randomUUID } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response, Router } from 'express';
import type { ContextInput, RunSummary, StartRunInput, StepLog, WorkflowInput } from '../shared/api';
import {
  AGENT_IDS,
  EFFORTS,
  type AgentId,
  type Context,
  type Edge,
  type Effort,
  type Run,
  type Step,
  type StepKind,
  type Workflow,
} from '../shared/types';
import type { AgentAllocator, Collection, RunService, Store } from './interfaces';
import { isModelName } from './modelSettings';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** An error that maps to a specific HTTP status. Anything carrying a numeric `status` is treated alike. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function statusOf(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
  }
  return 500;
}

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const message = (err as { message: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return 'Internal server error';
}

/**
 * Renders any error as `{ error }`. Errors with a numeric 4xx/5xx `status` keep it,
 * everything else is 500. Also install it on the app so body-parser errors
 * (malformed JSON, body too large) come back as JSON.
 */
export const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = statusOf(err);
  if (status >= 500) console.error(`[api] ${req.method} ${req.originalUrl} failed:`, err);
  res.status(status).json({ error: messageOf(err) });
};

/** Express 4 does not catch rejected promises; forward them to the error handler. */
function wrap(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const STEP_KINDS: StepKind[] = ['agent', 'script'];
const MAX_REPORTED_PROBLEMS = 10;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as string[]).includes(value);
}

/** Blank or absent means "agent default"; returns undefined for that. */
function blankToUndefined(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return typeof value === 'string' ? value.trim() : value;
}

function requireObjectBody(body: unknown): Json {
  if (!isObject(body)) throw new HttpError(400, 'Request body must be a JSON object');
  return body;
}

function failIfProblems(problems: string[]): void {
  if (problems.length === 0) return;
  const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
  const more = problems.length - shown.length;
  throw new HttpError(400, shown.join('; ') + (more > 0 ? `; and ${more} more` : ''));
}

function parseContextInput(rawBody: unknown): ContextInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (!isNonEmptyString(body.name)) problems.push('name must be a non-empty string');
  if (!isNonEmptyString(body.cwd)) problems.push('cwd must be a non-empty string');
  if (body.text !== undefined && typeof body.text !== 'string') problems.push('text must be a string');
  failIfProblems(problems);
  return {
    name: (body.name as string).trim(),
    cwd: (body.cwd as string).trim(),
    text: (body.text as string | undefined) ?? '',
  };
}

function parseStep(raw: unknown, at: string, problems: string[]): Step | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (!isNonEmptyString(raw.id)) problems.push(`${at}.id must be a non-empty string`);
  if (!isNonEmptyString(raw.name)) problems.push(`${at}.name must be a non-empty string`);
  if (!STEP_KINDS.includes(raw.kind as StepKind)) problems.push(`${at}.kind must be one of: ${STEP_KINDS.join(', ')}`);
  if (!isAgentId(raw.agent)) problems.push(`${at}.agent must be one of: ${AGENT_IDS.join(', ')}`);
  if (typeof raw.dispatch !== 'string') problems.push(`${at}.dispatch must be a string`);
  if (typeof raw.script !== 'string') problems.push(`${at}.script must be a string`);
  const model = blankToUndefined(raw.model);
  if (model !== undefined && (typeof model !== 'string' || !isModelName(model))) {
    problems.push(`${at}.model must be a model name such as opus or gpt-5.5 (letters, digits, . _ - : / [ ])`);
  }
  const effort = blankToUndefined(raw.effort);
  if (effort !== undefined && !EFFORTS.includes(effort as Effort)) {
    problems.push(`${at}.effort must be one of: ${EFFORTS.join(', ')}`);
  }
  const position = raw.position;
  if (!isObject(position) || !isFiniteNumber(position.x) || !isFiniteNumber(position.y)) {
    problems.push(`${at}.position must be an object with numeric x and y`);
  }
  if (problems.length > before) return undefined;
  const pos = position as { x: number; y: number };
  return {
    id: raw.id as string,
    name: (raw.name as string).trim(),
    kind: raw.kind as StepKind,
    agent: raw.agent as AgentId,
    dispatch: raw.dispatch as string,
    ...(model !== undefined && { model: model as string }),
    ...(effort !== undefined && { effort: effort as Effort }),
    script: raw.script as string,
    position: { x: pos.x, y: pos.y },
  };
}

function parseEdge(raw: unknown, at: string, stepIds: Set<string>, problems: string[]): Edge | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (!isNonEmptyString(raw.id)) problems.push(`${at}.id must be a non-empty string`);
  for (const end of ['from', 'to'] as const) {
    const ref = raw[end];
    if (typeof ref !== 'string') problems.push(`${at}.${end} must be a step id`);
    else if (!stepIds.has(ref)) problems.push(`${at}.${end} references unknown step "${ref}"`);
  }
  if (typeof raw.outcome !== 'string') problems.push(`${at}.outcome must be a string`);
  if (problems.length > before) return undefined;
  return {
    id: raw.id as string,
    from: raw.from as string,
    to: raw.to as string,
    outcome: (raw.outcome as string).trim(),
  };
}

function parseWorkflowInput(rawBody: unknown): WorkflowInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (!isNonEmptyString(body.name)) problems.push('name must be a non-empty string');

  const steps: Step[] = [];
  const stepIds = new Set<string>();
  if (!Array.isArray(body.steps)) {
    problems.push('steps must be an array');
  } else {
    body.steps.forEach((raw: unknown, i) => {
      // Collect ids even from otherwise invalid steps so edge checks do not add noise.
      if (isObject(raw) && isNonEmptyString(raw.id)) {
        if (stepIds.has(raw.id)) problems.push(`steps[${i}].id "${raw.id}" is used by more than one step`);
        stepIds.add(raw.id);
      }
      const step = parseStep(raw, `steps[${i}]`, problems);
      if (step) steps.push(step);
    });
  }

  const edges: Edge[] = [];
  const edgeIds = new Set<string>();
  if (!Array.isArray(body.edges)) {
    problems.push('edges must be an array');
  } else {
    body.edges.forEach((raw: unknown, i) => {
      if (isObject(raw) && isNonEmptyString(raw.id)) {
        if (edgeIds.has(raw.id)) problems.push(`edges[${i}].id "${raw.id}" is used by more than one edge`);
        edgeIds.add(raw.id);
      }
      const edge = parseEdge(raw, `edges[${i}]`, stepIds, problems);
      if (edge) edges.push(edge);
    });
  }

  const initial = body.initialStepId;
  if (initial !== undefined && initial !== null) {
    if (typeof initial !== 'string') problems.push('initialStepId must be null or a step id');
    else if (!stepIds.has(initial)) problems.push(`initialStepId references unknown step "${initial}"`);
  }

  failIfProblems(problems);
  return {
    name: (body.name as string).trim(),
    initialStepId: (initial as string | null | undefined) ?? null,
    steps,
    edges,
  };
}

function parseStartRunInput(rawBody: unknown): StartRunInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (!isNonEmptyString(body.workflowId)) problems.push('workflowId must be a non-empty string');
  if (!isNonEmptyString(body.contextId)) problems.push('contextId must be a non-empty string');
  if (body.initialDispatch !== undefined && typeof body.initialDispatch !== 'string') {
    problems.push('initialDispatch must be a string');
  }
  failIfProblems(problems);
  return {
    workflowId: body.workflowId as string,
    contextId: body.contextId as string,
    initialDispatch: (body.initialDispatch as string | undefined) ?? '',
  };
}

function parseNonNegativeInt(value: string, label: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, `${label} must be a non-negative integer`);
  }
  return Number(value);
}

function parseTail(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, 'tail must be a positive integer (bytes)');
  }
  return Number(value);
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

async function mustGet<T extends { id: string }>(collection: Collection<T>, id: string, label: string): Promise<T> {
  const item = await collection.get(id);
  if (!item) throw new HttpError(404, `${label} ${id} not found`);
  return item;
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

function currentStepName(run: Run): string | null {
  for (let i = run.history.length - 1; i >= 0; i--) {
    const record = run.history[i];
    if (record.status === 'running') return record.stepName;
  }
  if (run.pendingStepId !== null) {
    return run.workflow.steps.find((s) => s.id === run.pendingStepId)?.name ?? null;
  }
  return null;
}

export function toRunSummary(run: Run): RunSummary {
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflow.name,
    workflowVersion: run.workflow.version,
    contextName: run.context.name,
    status: run.status,
    currentStepName: currentStepName(run),
    stepsCompleted: run.history.filter((r) => r.status !== 'running').length,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createApi(deps: { store: Store; allocator: AgentAllocator; runs: RunService }): Router {
  const { store, allocator, runs } = deps;
  const router = express.Router();
  const now = () => new Date().toISOString();

  // Contexts ----------------------------------------------------------------

  router.get('/contexts', wrap(async (_req, res) => {
    const contexts: Context[] = await store.contexts.list();
    res.json(contexts.sort(byName));
  }));

  router.post('/contexts', wrap(async (req, res) => {
    const input = parseContextInput(req.body);
    const at = now();
    const context: Context = { id: randomUUID(), ...input, createdAt: at, updatedAt: at };
    await store.contexts.put(context);
    res.status(201).json(context);
  }));

  router.put('/contexts/:id', wrap(async (req, res) => {
    const existing = await mustGet(store.contexts, req.params.id, 'Context');
    const input = parseContextInput(req.body);
    const context: Context = { ...input, id: existing.id, createdAt: existing.createdAt, updatedAt: now() };
    await store.contexts.put(context);
    res.json(context);
  }));

  router.delete('/contexts/:id', wrap(async (req, res) => {
    await mustGet(store.contexts, req.params.id, 'Context');
    await store.contexts.remove(req.params.id);
    res.status(204).end();
  }));

  // Workflows ---------------------------------------------------------------

  router.get('/workflows', wrap(async (_req, res) => {
    const workflows: Workflow[] = await store.workflows.list();
    res.json(workflows.sort(byName));
  }));

  router.get('/workflows/:id', wrap(async (req, res) => {
    res.json(await mustGet(store.workflows, req.params.id, 'Workflow'));
  }));

  router.post('/workflows', wrap(async (req, res) => {
    const input = parseWorkflowInput(req.body);
    const at = now();
    const workflow: Workflow = { id: randomUUID(), version: 1, ...input, createdAt: at, updatedAt: at };
    await store.workflows.put(workflow);
    res.status(201).json(workflow);
  }));

  router.put('/workflows/:id', wrap(async (req, res) => {
    const existing = await mustGet(store.workflows, req.params.id, 'Workflow');
    const input = parseWorkflowInput(req.body);
    const workflow: Workflow = {
      ...input,
      id: existing.id,
      version: existing.version + 1,
      createdAt: existing.createdAt,
      updatedAt: now(),
    };
    await store.workflows.put(workflow);
    res.json(workflow);
  }));

  router.delete('/workflows/:id', wrap(async (req, res) => {
    await mustGet(store.workflows, req.params.id, 'Workflow');
    await store.workflows.remove(req.params.id);
    res.status(204).end();
  }));

  // Runs --------------------------------------------------------------------

  router.get('/runs', wrap(async (_req, res) => {
    const all = await store.runs.list();
    const summaries = all
      .map(toRunSummary)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    res.json(summaries);
  }));

  router.get('/runs/:id', wrap(async (req, res) => {
    res.json(await mustGet(store.runs, req.params.id, 'Run'));
  }));

  router.post('/runs', wrap(async (req, res) => {
    const input = parseStartRunInput(req.body);
    const workflow = await mustGet(store.workflows, input.workflowId, 'Workflow');
    await mustGet(store.contexts, input.contextId, 'Context');
    if (workflow.initialStepId === null || !workflow.steps.some((s) => s.id === workflow.initialStepId)) {
      throw new HttpError(409, `Workflow "${workflow.name}" has no initial step`);
    }
    const run = await runs.start(input);
    res.status(201).json(run);
  }));

  router.post('/runs/:id/pause', wrap(async (req, res) => {
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(await runs.pause(req.params.id));
  }));

  router.post('/runs/:id/resume', wrap(async (req, res) => {
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(await runs.resume(req.params.id));
  }));

  router.post('/runs/:id/cancel', wrap(async (req, res) => {
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(await runs.cancel(req.params.id));
  }));

  router.get('/runs/:id/steps/:index/log', wrap(async (req, res) => {
    const index = parseNonNegativeInt(req.params.index, 'index');
    const tail = parseTail(req.query.tail);
    const run = await mustGet(store.runs, req.params.id, 'Run');
    if (!run.history.some((r) => r.index === index)) {
      throw new HttpError(404, `Run ${run.id} has no step ${index}`);
    }
    const body: StepLog = {
      runId: run.id,
      index,
      log: await runs.stepLog(run.id, index, tail),
      attachCommand: runs.attachCommand(run.id),
    };
    res.json(body);
  }));

  // Agents ------------------------------------------------------------------

  router.get('/agents/usage', wrap(async (_req, res) => {
    res.json(await allocator.usage());
  }));

  // Fallthrough -------------------------------------------------------------

  router.use((req, res) => {
    res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}` });
  });
  router.use(apiErrorHandler);

  return router;
}
