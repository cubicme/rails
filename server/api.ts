// HTTP API. Routes and response shapes follow the table in shared/api.ts.
// Mounted at /api by index.ts, which also installs express.json() and CORS.
//
// Request bodies go through two gates:
//   1. shape: types and required fields, checked here -> 400 { error }
//   2. rules: shared/validate.ts (validateWorkflow / validateContextInput) -> 400 { error, problems }
// Workflows are checked against the broker's catalog (models, efforts, needs).
// When the catalog cannot be read, the routes that need it answer 503 { error: 'broker unavailable: ...' }.
// A workflow without agent steps and without model or effort variables never needs it (needsCatalog).
// Run variable values are checked against the workflow by runs.start, whose 400 { error, problems }
// passes through. Answers are checked against their request by runs.answer (400/404/409 pass through).

import { randomUUID } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response, Router } from 'express';
import { REQUEST_STATUS_FILTERS } from '../shared/api';
import type {
  AnswerInput,
  ContextInput,
  PromptText,
  RequestStatusFilter,
  ResumeInput,
  RunSummary,
  RunView,
  StartRunInput,
  StepLog,
  TerminalView,
  WorkflowInput,
} from '../shared/api';
import type { Catalog } from '../shared/broker';
import { workingCalls } from '../shared/calls';
import { countedByModel } from '../shared/cost';
import type {
  Capability,
  Context,
  Edge,
  EdgeRule,
  Effort,
  OutputDef,
  Run,
  Step,
  StepBindings,
  StepKind,
  StepRecord,
  Tool,
  VariableDef,
  VariableType,
  Workflow,
} from '../shared/types';
import { toolProblems, validateContextInput, validateWorkflow } from '../shared/validate';
import { gatewayStep, isGateway } from '../shared/variables';
import { goesOn } from './domain/ending';
import { phaseOf, standingsOf } from './domain/standing';
import type { ReviewInbox } from './plannotator';
import type { TerminalAccessService } from './terminal/access';
import { needsCatalog, NO_CATALOG } from './engine';
import type { BrokerClient, Collection, RunService, Store } from './interfaces';
import { createLocks } from './locks';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * An error that maps to a specific HTTP status. Anything carrying a numeric `status`
 * is treated alike; a `problems` string array on any error is passed through.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly problems?: string[];
  constructor(status: number, message: string, problems?: string[]) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (problems !== undefined) this.problems = problems;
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

function problemsOf(err: unknown): string[] | undefined {
  if (typeof err !== 'object' || err === null || !('problems' in err)) return undefined;
  const problems = (err as { problems: unknown }).problems;
  if (!Array.isArray(problems) || problems.length === 0) return undefined;
  return problems.every((p) => typeof p === 'string') ? (problems as string[]) : undefined;
}

/**
 * Renders any error as `{ error, problems? }`. Errors with a numeric 4xx/5xx `status`
 * keep it, everything else is 500. Also install it on the app so body-parser errors
 * (malformed JSON, body too large) come back as JSON.
 */
export const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = statusOf(err);
  if (status >= 500) console.error(`[api] ${req.method} ${req.originalUrl} failed:`, err);
  const problems = status < 500 ? problemsOf(err) : undefined;
  res.status(status).json(problems ? { error: messageOf(err), problems } : { error: messageOf(err) });
};

/** Express 4 does not catch rejected promises; forward them to the error handler. */
function wrap(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

// ---------------------------------------------------------------------------
// Shape checks (types and required fields). Business rules live in shared/validate.ts.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const RULE_KINDS: EdgeRule['kind'][] = ['always', 'outcome', 'fallback', 'error'];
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

function requireObjectBody(body: unknown): Json {
  if (!isObject(body)) throw new HttpError(400, 'Request body must be a JSON object');
  return body;
}

function summarize(problems: string[]): string {
  const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
  const more = problems.length - shown.length;
  return shown.join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/** Shape problems: 400 with the messages joined into `error`. */
function failIfMalformed(problems: string[]): void {
  if (problems.length > 0) throw new HttpError(400, summarize(problems));
}

/** Rule problems from shared/validate.ts: `status` with `{ error, problems }`. */
function failIfInvalid(problems: string[], subject: string, status = 400): void {
  if (problems.length > 0) throw new HttpError(status, `${subject} is invalid: ${summarize(problems)}`, problems);
}

/**
 * Optional model/effort: absent, null or blank means unset (undefined): no effort is the harness
 * default, no model is an agent step that validation refuses. Anything else must be a string; it is
 * trimmed. Membership is a validation rule.
 */
function optionalSetting(raw: Json, key: 'model' | 'effort', at: string, problems: string[]): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    problems.push(`${at}.${key} must be a string`);
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalPersonal(raw: Json, problems: string[]): true | undefined {
  const value = raw.personal;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    problems.push('personal must be true or false');
    return undefined;
  }
  return value ? true : undefined;
}

/**
 * Optional ask flag: absent or null means the step may ask. Only `false` is kept, so a step that may
 * ask never carries the key.
 */
function optionalAsk(raw: Json, at: string, problems: string[]): false | undefined {
  const value = raw.ask;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    problems.push(`${at}.ask must be true or false`);
    return undefined;
  }
  return value ? undefined : false;
}

/**
 * Optional list of needs: absent or null means none. Entries must be strings; they are trimmed and
 * blank ones dropped; an empty list is absent. Which needs exist is a validation rule.
 */
function optionalNeeds(raw: Json, at: string, problems: string[]): Capability[] | undefined {
  const value = raw.needs;
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    problems.push(`${at}.needs must be a list of strings`);
    return undefined;
  }
  const needs: string[] = [];
  value.forEach((need: unknown, i) => {
    if (typeof need !== 'string') problems.push(`${at}.needs[${i}] must be a string`);
    else if (need.trim() !== '') needs.push(need.trim());
  });
  return needs.length > 0 ? (needs as Capability[]) : undefined;
}

/**
 * Optional working directory of one step: absent, null or blank means the run's cwd (undefined).
 * Anything else must be a string; it is trimmed. Whether it exists is checked at dispatch.
 */
function optionalCwd(raw: Json, at: string, problems: string[]): string | undefined {
  const value = raw.cwd;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    problems.push(`${at}.cwd must be a string`);
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Optional field -> variable map. Blank names mean unbound and are dropped; an empty map is absent. */
function optionalBindings(raw: Json, at: string, problems: string[]): StepBindings | undefined {
  const value = raw.bindings;
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) {
    problems.push(`${at}.bindings must be an object`);
    return undefined;
  }
  const bindings: Record<string, string> = {};
  for (const [field, name] of Object.entries(value)) {
    if (typeof name !== 'string') problems.push(`${at}.bindings.${field} must be a string`);
    else if (name.trim() !== '') bindings[field] = name.trim();
  }
  // Unknown fields pass the shape gate; validateWorkflow names them.
  return Object.keys(bindings).length > 0 ? (bindings as StepBindings) : undefined;
}

function parseVariable(raw: unknown, at: string, problems: string[]): VariableDef | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (typeof raw.name !== 'string') problems.push(`${at}.name must be a string`);
  if (typeof raw.type !== 'string') problems.push(`${at}.type must be a string`);
  if (raw.default !== undefined && typeof raw.default !== 'string') problems.push(`${at}.default must be a string`);
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    problems.push(`${at}.description must be a string`);
  }
  if (raw.options !== undefined && !(Array.isArray(raw.options) && raw.options.every((o) => typeof o === 'string'))) {
    problems.push(`${at}.options must be an array of strings`);
  }
  if (problems.length > before) return undefined;
  const description = (raw.description as string | undefined)?.trim();
  // type is only known to be a string here; validateWorkflow rejects unknown ones.
  // Only an enum keeps options; validateWorkflow checks the list.
  return {
    name: (raw.name as string).trim(),
    type: raw.type as VariableType,
    // A boolean is never empty: one without a default starts unticked.
    default: (raw.default as string | undefined) ?? (raw.type === 'boolean' ? 'false' : ''),
    ...(raw.type === 'enum' && { options: ((raw.options as string[] | undefined) ?? []).map((o) => o.trim()) }),
    ...(description && { description }),
  };
}

function stringRecord(value: unknown, at: string, problems: string[]): Record<string, string> | undefined {
  if (!isObject(value) || Object.values(value).some((v) => typeof v !== 'string')) {
    problems.push(`${at} must be an object of strings`);
    return undefined;
  }
  return { ...(value as Record<string, string>) };
}

function parseTool(raw: unknown, at: string, problems: string[]): Tool | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (typeof raw.name !== 'string') problems.push(`${at}.name must be a string`);
  if (typeof raw.workflowId !== 'string') problems.push(`${at}.workflowId must be a string`);
  const fixed = raw.fixed === undefined ? {} : stringRecord(raw.fixed, `${at}.fixed`, problems);
  if (problems.length > before || !fixed) return undefined;
  return { name: (raw.name as string).trim(), workflowId: raw.workflowId as string, fixed };
}

function optionalTools(raw: Json, problems: string[]): Tool[] | undefined {
  if (raw.tools === undefined) return undefined;
  if (!Array.isArray(raw.tools)) {
    problems.push('tools must be an array');
    return undefined;
  }
  const tools: Tool[] = [];
  raw.tools.forEach((item: unknown, i: number) => {
    const tool = parseTool(item, `tools[${i}]`, problems);
    if (tool) tools.push(tool);
  });
  return tools;
}

function parseContextInput(rawBody: unknown): ContextInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (typeof body.name !== 'string') problems.push('name must be a string');
  if (typeof body.cwd !== 'string') problems.push('cwd must be a string');
  if (body.text !== undefined && typeof body.text !== 'string') problems.push('text must be a string');
  const personal = optionalPersonal(body, problems);
  const tools = optionalTools(body, problems);
  failIfMalformed(problems);
  return {
    name: (body.name as string).trim(),
    cwd: (body.cwd as string).trim(),
    text: (body.text as string | undefined) ?? '',
    ...(personal && { personal }),
    ...(tools && { tools }),
  };
}

function keepOmittedTools(input: ContextInput, existing?: Context): ContextInput {
  const { tools: given, ...rest } = input;
  const tools = given ?? existing?.tools;
  return { ...rest, ...(tools?.length ? { tools } : {}) };
}

function optionalText(raw: Json, key: 'description' | 'release', problems: string[]): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    problems.push(`${key} must be a string`);
    return undefined;
  }
  return value.trim();
}

function optionalOutputs(raw: Json, problems: string[]): OutputDef[] | undefined {
  if (raw.outputs === undefined) return undefined;
  if (!Array.isArray(raw.outputs)) {
    problems.push('outputs must be an array');
    return undefined;
  }
  const outputs: OutputDef[] = [];
  raw.outputs.forEach((item: unknown, i: number) => {
    if (!isObject(item)) return void problems.push(`outputs[${i}] must be an object`);
    if (typeof item.name !== 'string') return void problems.push(`outputs[${i}].name must be a string`);
    if (item.description !== undefined && typeof item.description !== 'string') {
      return void problems.push(`outputs[${i}].description must be a string`);
    }
    const description = (item.description as string | undefined)?.trim();
    outputs.push({ name: item.name.trim(), ...(description && { description }) });
  });
  return outputs;
}

function parseStep(raw: unknown, at: string, problems: string[]): Step | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (!isNonEmptyString(raw.id)) problems.push(`${at}.id must be a non-empty string`);
  if (typeof raw.name !== 'string') problems.push(`${at}.name must be a string`);
  if (typeof raw.kind !== 'string') problems.push(`${at}.kind must be a string`);
  if (typeof raw.dispatch !== 'string') problems.push(`${at}.dispatch must be a string`);
  if (typeof raw.script !== 'string') problems.push(`${at}.script must be a string`);
  const model = optionalSetting(raw, 'model', at, problems);
  const effort = optionalSetting(raw, 'effort', at, problems);
  const ask = optionalAsk(raw, at, problems);
  const needs = optionalNeeds(raw, at, problems);
  const cwd = optionalCwd(raw, at, problems);
  const bindings = optionalBindings(raw, at, problems);
  const position = raw.position;
  if (!isObject(position) || !isFiniteNumber(position.x) || !isFiniteNumber(position.y)) {
    problems.push(`${at}.position must be an object with numeric x and y`);
  }
  if (problems.length > before) return undefined;
  const pos = { x: (position as { x: number }).x, y: (position as { y: number }).y };
  const kind = raw.kind as StepKind;
  const name = (raw.name as string).trim();
  if (isGateway(kind)) {
    // Kept so that validateWorkflow refuses a gateway that binds or names a directory.
    return { ...gatewayStep({ id: raw.id as string, name, kind, position: pos }), ...(cwd && { cwd }), ...(bindings && { bindings }) };
  }
  // kind, model, effort and needs are only known to be strings here; validateWorkflow rejects unknown ones.
  // The model of a script step is ignored, so it may be blank; Step always carries the key.
  return {
    id: raw.id as string,
    name,
    kind,
    model: model ?? '',
    ...(effort !== undefined && { effort: effort as Effort }),
    ...(ask === false && { ask }),
    ...(needs !== undefined && { needs }),
    dispatch: raw.dispatch as string,
    script: raw.script as string,
    ...(cwd && { cwd }),
    ...(bindings && { bindings }),
    position: pos,
  };
}

function parseRule(raw: unknown, at: string, problems: string[]): EdgeRule | undefined {
  if (!isObject(raw) || !RULE_KINDS.includes(raw.kind as EdgeRule['kind'])) {
    problems.push(`${at} must be an object whose kind is one of: ${RULE_KINDS.join(', ')}`);
    return undefined;
  }
  const kind = raw.kind as EdgeRule['kind'];
  if (kind !== 'outcome') return { kind };
  if (typeof raw.label !== 'string') {
    problems.push(`${at}.label must be a string`);
    return undefined;
  }
  return { kind, label: raw.label.trim() };
}

function parseEdge(raw: unknown, at: string, problems: string[]): Edge | undefined {
  if (!isObject(raw)) {
    problems.push(`${at} must be an object`);
    return undefined;
  }
  const before = problems.length;
  if (!isNonEmptyString(raw.id)) problems.push(`${at}.id must be a non-empty string`);
  if (typeof raw.from !== 'string') problems.push(`${at}.from must be a step id`);
  if (typeof raw.to !== 'string') problems.push(`${at}.to must be a step id`);
  const rule = parseRule(raw.rule, `${at}.rule`, problems);
  if (problems.length > before || !rule) return undefined;
  return { id: raw.id as string, from: raw.from as string, to: raw.to as string, rule };
}

function parseWorkflowInput(rawBody: unknown): WorkflowInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (typeof body.name !== 'string') problems.push('name must be a string');

  const steps: Step[] = [];
  if (!Array.isArray(body.steps)) {
    problems.push('steps must be an array');
  } else {
    body.steps.forEach((raw: unknown, i) => {
      const step = parseStep(raw, `steps[${i}]`, problems);
      if (step) steps.push(step);
    });
  }

  const edges: Edge[] = [];
  if (!Array.isArray(body.edges)) {
    problems.push('edges must be an array');
  } else {
    body.edges.forEach((raw: unknown, i) => {
      const edge = parseEdge(raw, `edges[${i}]`, problems);
      if (edge) edges.push(edge);
    });
  }

  const variables: VariableDef[] = [];
  if (body.variables !== undefined && !Array.isArray(body.variables)) {
    problems.push('variables must be an array');
  } else {
    (body.variables ?? []).forEach((raw: unknown, i: number) => {
      const variable = parseVariable(raw, `variables[${i}]`, problems);
      if (variable) variables.push(variable);
    });
  }

  const initial = body.initialStepId;
  if (initial !== undefined && initial !== null && typeof initial !== 'string') {
    problems.push('initialStepId must be null or a step id');
  }
  const description = optionalText(body, 'description', problems);
  const outputs = optionalOutputs(body, problems);
  const release = optionalText(body, 'release', problems);

  failIfMalformed(problems);
  return {
    name: (body.name as string).trim(),
    initialStepId: (initial as string | null | undefined) ?? null,
    variables,
    steps,
    edges,
    ...(description !== undefined && { description }),
    ...(outputs && { outputs }),
    ...(release !== undefined && { release }),
  };
}

function keepOmittedToolFields(input: WorkflowInput, existing?: Workflow): WorkflowInput {
  const { description: d, outputs: o, release: r, ...rest } = input;
  const description = d ?? existing?.description;
  const outputs = o ?? existing?.outputs;
  const release = r ?? existing?.release;
  return { ...rest, ...(description ? { description } : {}), ...(outputs?.length ? { outputs } : {}), ...(release ? { release } : {}) };
}

function parseStartRunInput(rawBody: unknown): StartRunInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (!isNonEmptyString(body.workflowId)) problems.push('workflowId must be a non-empty string');
  if (!isNonEmptyString(body.contextId)) problems.push('contextId must be a non-empty string');
  if (body.request !== undefined && typeof body.request !== 'string') problems.push('request must be a string');
  const variables = body.variables;
  if (variables !== undefined) {
    if (!isObject(variables)) problems.push('variables must be an object of strings');
    else {
      for (const [name, value] of Object.entries(variables)) {
        if (typeof value !== 'string') problems.push(`variables.${name} must be a string`);
      }
    }
  }
  failIfMalformed(problems);
  // Names and values are checked against the workflow by runs.start.
  return {
    workflowId: body.workflowId as string,
    contextId: body.contextId as string,
    request: (body.request as string | undefined) ?? '',
    ...(variables !== undefined && { variables: variables as Record<string, string> }),
  };
}

function parseResumeInput(rawBody: unknown): ResumeInput {
  if (rawBody === undefined) return {};
  const body = requireObjectBody(rawBody);
  if (body.expectedUpdatedAt === undefined) return {};
  if (typeof body.expectedUpdatedAt !== 'string' || !body.expectedUpdatedAt) failIfMalformed(['expectedUpdatedAt must be a non-empty string']);
  return { expectedUpdatedAt: body.expectedUpdatedAt as string };
}

/** `option` is a string or absent; `text` is a string. Whether they fit the request is the service's rule. */
function parseAnswerInput(rawBody: unknown): AnswerInput {
  const body = requireObjectBody(rawBody);
  const problems: string[] = [];
  if (body.option !== undefined && typeof body.option !== 'string') problems.push('option must be a string');
  if (typeof body.text !== 'string') problems.push('text must be a string');
  failIfMalformed(problems);
  return {
    ...(body.option !== undefined && { option: body.option as string }),
    text: body.text as string,
  };
}

/** The `status` query of GET /requests: one of REQUEST_STATUS_FILTERS, `open` when absent. */
function parseRequestStatus(value: unknown): RequestStatusFilter {
  if (value === undefined) return 'open';
  if (typeof value !== 'string' || !REQUEST_STATUS_FILTERS.includes(value as RequestStatusFilter)) {
    throw new HttpError(400, `status must be one of: ${REQUEST_STATUS_FILTERS.join(', ')}`);
  }
  return value as RequestStatusFilter;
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

function mustGetRecord(run: Run, index: number): StepRecord {
  const record = run.history.find((r) => r.index === index);
  if (!record) throw new HttpError(404, `Run ${run.id} has no step ${index}`);
  return record;
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

/**
 * The running steps in history order, each with its phase unless it simply runs, then the pending ones, then `in tool: <name>` per
 * working call; an unknown pending step id shows as the id.
 */
function currentStepNames(run: Run): string[] {
  const running = run.history.flatMap((r) => {
    const phase = phaseOf(r);
    return phase === undefined ? [] : [phase === 'running' ? r.stepName : `${r.stepName} (${phase})`];
  });
  const pending = run.pending.map((p) => run.workflow.steps.find((s) => s.id === p.stepId)?.name ?? p.stepId);
  const tools = workingCalls(run).map((c) => `in tool: ${c.tool}`);
  return [...running, ...pending, ...tools];
}

/** The run with what the owner must know of its steps (shared/api.ts RunView). */
export function toRunView(run: Run): RunView {
  const standing = standingsOf(run, goesOn(run));
  return standing.length ? { ...run, standing } : run;
}

export function toRunSummary(run: Run): RunSummary {
  const open = run.requests.find((r) => r.status === 'open');
  const counted = countedByModel(run.history, (r) => r.runner?.model);
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflow.name,
    workflowVersion: run.workflow.version,
    contextName: run.context.name,
    status: run.status,
    currentStepNames: currentStepNames(run),
    stepsCompleted: run.history.filter((r) => r.status !== 'running').length,
    ...(open && { openRequest: { id: open.id, title: open.title } }),
    ...(run.parent && { parentRunId: run.parent.runId }),
    ...(counted.length > 0 && { counted }),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createApi(deps: { store: Store; broker: BrokerClient; runs: RunService; reviews?: ReviewInbox; terminals?: TerminalAccessService }): Router {
  const { store, broker, runs, terminals } = deps;
  const terminalsOrFail = (): TerminalAccessService => {
    if (!terminals) throw new HttpError(503, 'Terminal access is not available in this server');
    return terminals;
  };
  const router = express.Router();
  const now = () => new Date().toISOString();

  async function contextInput(body: unknown, existing?: Context): Promise<ContextInput> {
    const input = parseContextInput(body);
    const problems = validateContextInput(input);
    if (input.tools) problems.push(...toolProblems(input.tools, await store.workflows.list()));
    failIfInvalid(problems, 'Context');
    return keepOmittedTools(input, existing);
  }

  /**
   * The catalog `workflow` is checked against: the broker's when it needs one (needsCatalog), 503 when
   * that cannot be read; otherwise an empty one, without asking the broker.
   */
  async function catalog(workflow: Pick<Workflow, 'steps' | 'variables'>): Promise<Catalog> {
    if (!needsCatalog(workflow)) return NO_CATALOG;
    try {
      return await broker.catalog();
    } catch (err) {
      throw new HttpError(503, `broker unavailable: ${messageOf(err)}`);
    }
  }

  async function workflowInput(body: unknown, existing?: Workflow): Promise<WorkflowInput> {
    const input = keepOmittedToolFields(parseWorkflowInput(body), existing);
    failIfInvalid(validateWorkflow(input, await catalog(input)), 'Workflow');
    return input;
  }

  // Contexts ----------------------------------------------------------------

  router.get('/contexts', wrap(async (_req, res) => {
    const contexts: Context[] = await store.contexts.list();
    res.json(contexts.sort(byName));
  }));

  router.post('/contexts', wrap(async (req, res) => {
    const input = await contextInput(req.body);
    const at = now();
    const context: Context = { id: randomUUID(), ...input, createdAt: at, updatedAt: at };
    await store.contexts.put(context);
    res.status(201).json(context);
  }));

  router.put('/contexts/:id', wrap(async (req, res) => {
    const existing = await mustGet(store.contexts, req.params.id, 'Context');
    const input = await contextInput(req.body, existing);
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
    const input = await workflowInput(req.body);
    const at = now();
    const workflow: Workflow = { id: randomUUID(), version: 1, ...input, createdAt: at, updatedAt: at };
    await store.workflows.put(workflow);
    res.status(201).json(workflow);
  }));

  const withWorkflowLock = createLocks();

  router.put('/workflows/:id', wrap(async (req, res) => {
    const { id: storedId } = await mustGet(store.workflows, req.params.id, 'Workflow');
    res.json(await withWorkflowLock(storedId, async () => {
      const existing = await mustGet(store.workflows, storedId, 'Workflow');
      const input = await workflowInput(req.body, existing);
      const workflow: Workflow = {
        ...input,
        id: existing.id,
        version: existing.version + 1,
        createdAt: existing.createdAt,
        updatedAt: now(),
      };
      await store.workflows.put(workflow);
      return workflow;
    }));
  }));

  router.post('/workflows/:id/duplicate', wrap(async (req, res) => {
    const source = await mustGet(store.workflows, req.params.id, 'Workflow');
    const at = now();
    // Steps and edges are copied verbatim; their ids are scoped to the workflow, so edges keep pointing at the right steps.
    const copy: Workflow = {
      id: randomUUID(),
      name: `${source.name} (copy)`,
      version: 1,
      initialStepId: source.initialStepId,
      variables: structuredClone(source.variables),
      steps: structuredClone(source.steps),
      edges: structuredClone(source.edges),
      ...(source.description !== undefined && { description: source.description }),
      ...(source.outputs !== undefined && { outputs: structuredClone(source.outputs) }),
      ...(source.release !== undefined && { release: source.release }),
      createdAt: at,
      updatedAt: at,
    };
    await store.workflows.put(copy);
    res.status(201).json(copy);
  }));

  router.delete('/workflows/:id', wrap(async (req, res) => {
    await mustGet(store.workflows, req.params.id, 'Workflow');
    await store.workflows.remove(req.params.id);
    res.status(204).end();
  }));

  // Runs --------------------------------------------------------------------

  router.get('/runs', wrap(async (_req, res) => {
    const all = await store.runs.list();
    const summaries = await Promise.all(all.map(async (run) => {
      const summary = toRunSummary(run);
      const name = await terminals?.nameOf(run.id);
      return name === undefined ? summary : { ...summary, name };
    }));
    summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    res.json(summaries);
  }));

  router.get('/runs/:id', wrap(async (req, res) => {
    const run = await mustGet(store.runs, req.params.id, 'Run');
    res.json(toRunView(run));
  }));

  router.post('/runs', wrap(async (req, res) => {
    const input = parseStartRunInput(req.body);
    const workflow = await mustGet(store.workflows, input.workflowId, 'Workflow');
    await mustGet(store.contexts, input.contextId, 'Context');
    // A saved workflow can become invalid later, e.g. when broker.json drops a model.
    failIfInvalid(validateWorkflow(workflow, await catalog(workflow)), `Workflow "${workflow.name}"`, 409);
    if (workflow.initialStepId === null || !workflow.steps.some((s) => s.id === workflow.initialStepId)) {
      throw new HttpError(409, `Workflow "${workflow.name}" has no initial step`);
    }
    const run = await runs.start(input);
    res.status(201).json(toRunView(run));
  }));

  router.post('/runs/:id/pause', wrap(async (req, res) => {
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(toRunView(await runs.pause(req.params.id)));
  }));

  router.post('/runs/:id/resume', wrap(async (req, res) => {
    const input = parseResumeInput(req.body);
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(toRunView(await runs.resume(req.params.id, input)));
  }));

  router.post('/runs/:id/steps/:index/confirm-ended', wrap(async (req, res) => {
    const index = parseNonNegativeInt(req.params.index, 'index');
    const { attemptId, expectedUpdatedAt } = requireObjectBody(req.body);
    if (typeof attemptId !== 'string' || !attemptId.trim()) throw new HttpError(400, 'attemptId must be a non-empty string');
    if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt.trim()) throw new HttpError(400, 'expectedUpdatedAt must be a non-empty string');
    res.json(toRunView(await runs.confirmEnded(req.params.id, index, { attemptId, expectedUpdatedAt })));
  }));

  router.post('/runs/:id/cancel', wrap(async (req, res) => {
    await mustGet(store.runs, req.params.id, 'Run');
    res.json(toRunView(await runs.cancel(req.params.id)));
  }));

  router.get('/runs/:id/steps/:index/log', wrap(async (req, res) => {
    const index = parseNonNegativeInt(req.params.index, 'index');
    const tail = parseTail(req.query.tail);
    const run = await mustGet(store.runs, req.params.id, 'Run');
    mustGetRecord(run, index);
    const body: StepLog = { runId: run.id, index, log: await runs.stepLog(run.id, index, tail) };
    res.json(body);
  }));

  // The run's terminal. None of these changes the run.
  router.get('/runs/:id/terminal', wrap(async (req, res) => {
    const view: TerminalView = await terminalsOrFail().view(req.params.id);
    res.json(view);
  }));

  router.post('/runs/:id/rename', wrap(async (req, res) => {
    const { name } = requireObjectBody(req.body);
    const view: TerminalView = await terminalsOrFail().rename(req.params.id, name);
    res.json(view);
  }));

  router.post('/runs/:id/terminal/reconnect', wrap(async (req, res) => {
    const view: TerminalView = await terminalsOrFail().reconnect(req.params.id);
    res.json(view);
  }));

  router.get('/runs/:id/steps/:index/prompt', wrap(async (req, res) => {
    const index = parseNonNegativeInt(req.params.index, 'index');
    const run = await mustGet(store.runs, req.params.id, 'Run');
    const record = mustGetRecord(run, index);
    if (record.kind !== 'agent') {
      throw new HttpError(404, `Step ${index} of run ${run.id} is a ${record.kind} step and has no prompt`);
    }
    const body: PromptText = { runId: run.id, index, text: await runs.stepPrompt(run.id, index) };
    res.json(body);
  }));

  router.get('/runs/:id/artifacts/:name', wrap(async (req, res) => {
    const tail = parseTail(req.query.tail);
    const run = await mustGet(store.runs, req.params.id, 'Run');
    const name = req.params.name;
    // Only registered names reach the engine, so a crafted name cannot escape the artifacts dir.
    if (!run.current.artifacts.some((a) => a.name === name)) {
      throw new HttpError(404, `Run ${run.id} has no artifact "${name}"`);
    }
    const text = await runs.artifact(run.id, name, tail);
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('text/plain').send(text);
  }));

  // Requests ----------------------------------------------------------------

  router.get('/runs/:id/requests/:requestId/review', wrap(async (req, res) => {
    const run = await mustGet(store.runs, req.params.id, 'Run');
    const request = run.requests.find((r) => r.id === req.params.requestId);
    if (!request?.review?.threadId) throw new HttpError(404, 'This request has no Plannotator thread');
    if (!deps.reviews) throw new HttpError(503, 'Plannotator Inbox is disabled');
    try {
      res.set('Cache-Control', 'no-store').redirect(302, await deps.reviews.url(request));
    } catch {
      throw new HttpError(503, 'The local Plannotator Inbox is unavailable. Return to Rails to answer here.');
    }
  }));

  router.get('/requests', wrap(async (req, res) => {
    res.json(await runs.requests(parseRequestStatus(req.query.status)));
  }));

  router.post('/requests/:id/answer', wrap(async (req, res) => {
    const input = parseAnswerInput(req.body);
    res.json(toRunView(await runs.answer(req.params.id, input)));
  }));

  router.post('/requests/:id/decline', wrap(async (req, res) => {
    res.json(toRunView(await runs.decline(req.params.id)));
  }));

  // Fallthrough -------------------------------------------------------------

  router.use((req, res) => {
    res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}` });
  });
  router.use(apiErrorHandler);

  return router;
}
