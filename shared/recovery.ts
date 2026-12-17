import type { RunEnding } from './attempt';
import { RESERVED_VARS } from './types';
import type { PendingStep, Request, ResumePoint, Run, RunContext, RunnerSelection, StepRecord } from './types';

export const USAGE_RECHECK_MS = 300_000;

/** A completed source of a fresh recovery retry succeeded before its transition failed. */
export function unmatchedOutcome(source: StepRecord | undefined): string | undefined {
  return source?.status === 'succeeded' && source.exitCode === 0
    ? 'succeeded but no edge matched its outcome'
    : undefined;
}

export function resetOf(rec: StepRecord): string {
  if (rec.failure?.kind === 'usage_limit' && rec.failure.resetAt !== undefined) return rec.failure.resetAt;
  return new Date(Date.parse(rec.finishedAt ?? rec.startedAt) + USAGE_RECHECK_MS).toISOString();
}

export function attemptCwd(record: Pick<StepRecord, 'cwd' | 'context'>): string {
  return record.cwd ?? record.context.vars[RESERVED_VARS.cwd] ?? '';
}

export function resumableIn(record: StepRecord, cwd: string): record is StepRecord & { session: string } {
  return Boolean(record.session) && cwd === attemptCwd(record);
}

export function dispatchContext(run: Run, entry: PendingStep): RunContext {
  return (entry.selection?.kind === 'asking' ? entry.selection.context : undefined) ?? run.current;
}

export function keepsSession(run: Run, entry: PendingStep, source: StepRecord): boolean {
  return resumableIn(source, source.cwd ?? dispatchContext(run, entry).vars[RESERVED_VARS.cwd] ?? '');
}

export function unansweredLimit(run: Run, entry: PendingStep): StepRecord | undefined {
  const { retry } = entry;
  if (retry === undefined || !('kind' in retry) || retry.kind !== 'fresh') return undefined;
  const source: StepRecord | undefined = run.history[retry.stepIndex];
  if (source?.failure?.kind !== 'usage_limit') return undefined;
  const chosen = run.requests.some((r) => r.purpose === 'quota' && r.stepIndex === source.index && r.status === 'answered');
  return chosen ? undefined : source;
}

export function resumeMayAsk(run: Run, entry: PendingStep): StepRecord | undefined {
  const holdsBrokerKey = entry.selection !== undefined;
  return holdsBrokerKey ? undefined : unansweredLimit(run, entry);
}

export function waitEnd(run: Run, entry: PendingStep): 'reset' | 'check' | undefined {
  const { retry, selection } = entry;
  if (selection?.kind !== 'waiting' || retry === undefined || !('kind' in retry)) return undefined;
  const source: StepRecord | undefined = run.history[retry.stepIndex];
  if (source?.failure?.kind !== 'usage_limit' || Date.parse(selection.notBefore) !== Date.parse(resetOf(source))) return undefined;
  return source.failure.resetAt === undefined ? 'check' : 'reset';
}

export type ResumePlan =
  | { ok: true; pending: PendingStep[]; joins: Run['joins']; reopen: string[]; legacy: boolean }
  | { ok: false; reason: string };

export function isQuotaStop(request: Request): boolean {
  return request.purpose === 'quota' && request.status === 'answered' && request.answer?.option === 'Stop';
}

/**
 * The end of a run that is decided, while its steps are still being stopped. Undefined before that and once the run has ended.
 * Only this reads how runs say so that were saved before they had `ending`: a recovery point on a run that has not
 * ended, or an answered Stop.
 */
export function endingOf(run: Run): RunEnding | undefined {
  if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') return undefined;
  if (run.ending) return run.ending;
  if (run.resumePoint !== undefined) return { kind: 'failure', reason: run.error ?? 'no reason was saved', at: run.updatedAt };
  if (run.requests.some(isQuotaStop)) return { kind: 'cancel', at: run.updatedAt };
  return undefined;
}

export function againOf(rec: StepRecord): PendingStep {
  const c = rec.continues;
  return {
    stepId: rec.stepId,
    ...(rec.from !== undefined ? { from: rec.from } : {}),
    ...(c && 'request' in c ? { answer: c.request } : {}),
    ...(c && 'call' in c ? { call: { id: c.call, result: c.result } } : {}),
  };
}

export function resumePlan(run: Run): ResumePlan {
  const no = (reason: string): ResumePlan => ({ ok: false, reason });
  if (run.status !== 'failed') return no(`it is ${run.status}, not failed`);
  if (run.requests.some(isQuotaStop)) return no('the owner chose Stop on a quota question');
  const live = liveWork(run);
  if (live) return no(live);
  const point = run.resumePoint;
  if (point === null) return no(`its failure is not safe to resume: ${run.error ?? 'no reason was saved'}`);
  if (point === undefined) return legacyPlan(run);
  const problem = pointProblem(run, point);
  if (problem) return no(`its saved recovery point ${problem}`);
  const { pending, joins, reopen } = structuredClone(point);
  return { ok: true, pending, joins, reopen, legacy: false };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function finished(run: Run, index: unknown): index is number {
  return Number.isInteger(index) && (index as number) >= 0 && (index as number) < run.history.length &&
    run.history[index as number].status !== 'running';
}

function isExecutable(rec: StepRecord): boolean {
  return rec.kind === 'agent' || rec.kind === 'script';
}

/** Before attempts, a lost session was recorded as 137 and a stopped sibling had no result.
 * Neither establishes that the work ended. A runner refusal never launched work. */
export function needsEvidence(rec: StepRecord): boolean {
  return !rec.attempt && isExecutable(rec) && rec.status === 'failed' &&
    (rec.exitCode === 137 || rec.exitCode === undefined) && !rec.error?.startsWith('no runner: ');
}

function liveWork(run: Run): string | undefined {
  if (run.pending.length > 0 || Object.keys(run.joins).length > 0) return 'it still has queued work';
  if (run.history.some((rec) => rec.status === 'running')) return 'a step still runs';
  if (run.requests.some((request) => request.status === 'open')) return 'a question is still open';
  return undefined;
}

function pointProblem(run: Run, point: ResumePoint): string | undefined {
  if (!isObject(point) || !Array.isArray(point.pending) || !isObject(point.joins) || !Array.isArray(point.reopen)) return 'is malformed';
  if (point.confirmedLegacy !== undefined && (!Array.isArray(point.confirmedLegacy) || point.confirmedLegacy.some((index) => {
    const attempt = run.history[index]?.attempt;
    return !finished(run, index) || attempt?.host !== 'legacy' || attempt.lifecycle.kind !== 'ended';
  }))) return 'names an invalid confirmed legacy step';
  if (point.pending.length === 0 && point.reopen.length === 0) return 'holds no work';
  const sources = new Set<number>();
  let reserved = 0;
  for (const entry of point.pending) {
    const problem = entryProblem(run, entry);
    if (problem) return problem;
    if (entry.retry !== undefined) {
      if (sources.has(entry.retry.stepIndex)) return `runs step ${entry.retry.stepIndex} again twice`;
      sources.add(entry.retry.stepIndex);
    }
    if (entry.selection?.kind === 'asking' && ++reserved > 1) return 'reserves more than one runner lookup';
  }
  for (const joinId of Object.keys(point.joins)) {
    const problem = arrivalsProblem(run, joinId, point.joins[joinId]);
    if (problem) return problem;
  }
  if (new Set(point.reopen).size !== point.reopen.length) return 'reopens a question twice';
  for (const id of point.reopen) {
    const request = run.requests.find((r) => r.id === id);
    if (request?.status !== 'cancelled' || run.history[request.stepIndex]?.asked !== id) {
      return `reopens question ${JSON.stringify(id)}, which this failure did not close`;
    }
  }
  return undefined;
}

function entryProblem(run: Run, entry: PendingStep): string | undefined {
  const step = isObject(entry) ? run.workflow.steps.find((s) => s.id === entry.stepId) : undefined;
  if (!step) return `queues step ${JSON.stringify(isObject(entry) ? entry.stepId : entry)}, which the run's workflow does not have`;
  const what = `queues step "${step.name}"`;
  if (entry.from !== undefined && !finished(run, entry.from)) return `${what} after no finished step`;
  if (entry.retry !== undefined) {
    const problem = retryProblem(run, entry);
    if (problem) return `${what} ${problem}`;
  }
  if (entry.answer !== undefined) {
    const request = run.requests.find((r) => r.id === entry.answer);
    if (request?.status !== 'answered' || request.purpose !== undefined || run.history[request.stepIndex]?.stepId !== entry.stepId) {
      return `${what} with an answer to no answered question of that step`;
    }
  }
  if (entry.call !== undefined) {
    const source = entry.from === undefined ? undefined : run.history[entry.from];
    const call = entry.call;
    if (entry.answer !== undefined || !isObject(call) || typeof call.id !== 'string' ||
        !isObject(call.result) || !isObject(call.result.outputs) || source?.stepId !== entry.stepId ||
        (source.called !== call.id && source.answered?.call !== call.id)) {
      return `${what} with a tool result that does not match its call or answer`;
    }
  }
  if (entry.selection !== undefined && (step.kind !== 'agent' || !isSelection(entry.selection))) return `${what} with a malformed runner selection`;
  if (step.kind !== 'join') return entry.joined === undefined ? undefined : `${what} with join arrivals`;
  const incoming = run.workflow.edges.filter((e) => e.to === step.id);
  const { joined } = entry;
  if (!Array.isArray(joined) || joined.length !== incoming.length ||
      joined.some((index, i) => !finished(run, index) || run.history[index].stepId !== incoming[i].from)) {
    return `${what} with arrivals that do not match its incoming edges`;
  }
  return undefined;
}

function retryProblem(run: Run, entry: PendingStep): string | undefined {
  const retry = entry.retry!;
  const source = finished(run, retry.stepIndex) ? run.history[retry.stepIndex] : undefined;
  if (!source || source.stepId !== entry.stepId || !isExecutable(source)) return 'to run again an attempt it does not have';
  if ('kind' in retry) {
    if (retry.kind !== 'fresh' && retry.kind !== 'wait') return 'with an unknown kind of attempt';
    return retry.kind === 'wait' && source.runner === undefined ? 'to wait for a login it never ran on' : undefined;
  }
  return source.failure?.kind === 'capacity' && isTime(retry.notBefore) ? undefined : 'with a capacity retry of no capacity failure';
}

function isSelection(selection: RunnerSelection): boolean {
  if (selection?.kind === 'asking') {
    const { request, context, assignmentId } = selection;
    const contextOk = context === undefined || (isObject(context) && isObject(context.vars) && Array.isArray(context.artifacts));
    return isObject(request) && typeof request.key === 'string' && typeof request.model === 'string' && contextOk &&
      (assignmentId === undefined || typeof assignmentId === 'string');
  }
  if (selection?.kind === 'waiting') return isTime(selection.notBefore) && typeof selection.reason === 'string';
  return false;
}

function arrivalsProblem(run: Run, joinId: string, arrivals: unknown): string | undefined {
  const join = run.workflow.steps.find((s) => s.id === joinId);
  if (join?.kind !== 'join' || !isObject(arrivals)) return `holds arrivals at ${JSON.stringify(joinId)}, which is no join`;
  const incoming = run.workflow.edges.filter((e) => e.to === joinId);
  const edges = Object.keys(arrivals);
  if (edges.length === 0 || edges.length >= incoming.length) return `holds an empty or complete set of arrivals at join "${join.name}"`;
  for (const edgeId of edges) {
    const edge = incoming.find((e) => e.id === edgeId);
    const index = arrivals[edgeId];
    if (!edge || !finished(run, index) || run.history[index].stepId !== edge.from) {
      return `holds an arrival at join "${join.name}" that does not match its edge ${JSON.stringify(edgeId)}`;
    }
  }
  return undefined;
}

function legacyPlan(run: Run): ResumePlan {
  const no = (why: string): ResumePlan => ({ ok: false, reason: `it failed before recovery points were saved, and ${why}` });
  const tail = run.history.at(-1);
  if (!run.error) return no('it names no cause');
  if (run.error.includes("could not kill the run's session")) return no('its session could not be killed');
  if (run.requests.some((request) => request.status !== 'answered')) return no('it closed a question that cannot be asked again');
  if (!tail || !isExecutable(tail) || tail.status !== 'failed') return no('its last step is not a failed agent or script step');
  if (!causes(run.error, tail)) return no(`its error does not name the failure of its last step "${tail.stepName}"`);
  if (run.workflow.edges.some((e) => e.from === tail.stepId && e.rule.kind === 'error')) {
    return no(`"${tail.stepName}" has an error edge, so its failure did not end the run`);
  }
  const open = lastOfSeries(run.history).find((rec) => rec !== tail && !resolved(run, rec));
  if (open) return no(`step ${open.index} "${open.stepName}" did not finish either`);
  const topology = topologyProblem(run, tail);
  if (topology) return no(topology);
  const entry: PendingStep = { ...againOf(tail), retry: { kind: 'fresh', stepIndex: tail.index } };
  if (entry.answer !== undefined && entryProblem(run, entry)) return no(`"${tail.stepName}" continues a question that is not answered`);
  if (entry.call !== undefined && entryProblem(run, entry)) return no(`"${tail.stepName}" has no matching call or answer for its tool result`);
  return { ok: true, pending: [entry], joins: {}, reopen: [], legacy: true };
}

function causes(error: string, rec: StepRecord): boolean {
  if (rec.error !== undefined && /^(no runner|could not start step): /.test(rec.error)) return error === rec.error;
  if (rec.exitCode === undefined || rec.exitCode === 0 || rec.error?.startsWith('run failed: ')) return false;
  return error === `step exited ${rec.exitCode}` || error === `agent exited ${rec.exitCode}` ||
    (rec.error !== undefined && error === `step exited ${rec.exitCode}: ${rec.error}`);
}

function lastOfSeries(history: StepRecord[]): StepRecord[] {
  const last = new Map<number, StepRecord>();
  for (const rec of history) last.set(rec.retry !== undefined && !('kind' in rec.retry) ? rec.retry.of : rec.index, rec);
  return [...last.values()];
}

function resolved(run: Run, rec: StepRecord): boolean {
  if (rec.status === 'succeeded') return true;
  if (rec.status !== 'failed' || rec.error?.startsWith('run failed: ')) return false;
  return run.workflow.edges.some((e) => e.from === rec.stepId && e.rule.kind === 'error');
}

function topologyProblem(run: Run, tail: StepRecord): string | undefined {
  const { history } = run;
  if (history.some((rec) => rec.from !== undefined && !(Number.isInteger(rec.from) && rec.from >= 0 && rec.from < rec.index))) {
    return 'a step names no earlier step as its previous one';
  }
  const splits = history.filter((rec) => rec.kind === 'split');
  const joins = history.filter((rec) => rec.kind === 'join');
  if (splits.length === 0 && joins.length === 0) return undefined;
  if (splits.length !== 1 || joins.length !== 1) return 'its parallel branches cannot be told apart';
  const [split] = splits;
  const [join] = joins;
  let back: StepRecord = tail;
  while (back.index > join.index && back.from !== undefined) back = history[back.from];
  if (split.index > join.index || back !== join) return 'it failed in a branch whose join had not fired';
  const incoming = run.workflow.edges.filter((e) => e.to === join.stepId);
  const { joined } = join;
  if (!joined || joined.length !== incoming.length || joined.some((index, i) => !finished(run, index) || history[index].stepId !== incoming[i].from)) {
    return 'its join does not name one finished step per incoming edge';
  }
  const firsts: string[] = [];
  for (const index of joined) {
    let rec = history[index];
    while (rec.from !== split.index) {
      if (rec.from === undefined || rec.from < split.index) return 'a joined branch does not lead back to the split';
      rec = history[rec.from];
    }
    firsts.push(rec.stepId);
  }
  const targets = run.workflow.edges.filter((e) => e.from === split.stepId).map((e) => e.to);
  if (JSON.stringify(firsts.sort()) !== JSON.stringify(targets.sort())) return "its joined branches are not the split's branches";
  return undefined;
}
