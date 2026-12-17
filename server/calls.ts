import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { AnswerInput } from '../shared/api';
import { activeCaller, callableTools, findTool, holdQuestion, nestingProblem, toolKey } from '../shared/calls';
import { endingOf } from '../shared/recovery';
import type { AnswerLine, Call, CallerRef, CallLine, CallResult, PendingStep, Run, ShownTool, StepRecord, Tool, Vars } from '../shared/types';
import { EngineError } from './errors';
import type { Store } from './interfaces';
import { answerInputFor } from './requests';
import { writeJsonAtomic } from './store';

export function failedResult(error: string, at: string): CallResult {
  return { state: 'failed', error, outputs: {}, at };
}

function releasedResult(at: string): CallResult {
  return failedResult('the calling run released this tool when it failed', at);
}

function refusal(run: Run, line: CallLine): string | undefined {
  if (!line.ok) return line.problem;
  const tool = findTool(run.context.tools, line.tool);
  if (!tool) {
    const names = callableTools(run).map((t) => `"${t.name}"`);
    return `no tool is called "${line.tool}" in this run's context (tools: ${names.length ? names.join(', ') : 'none'})`;
  }
  const fixed = Object.keys(line.input).filter((k) => Object.hasOwn(tool.fixed, k));
  if (fixed.length) return `tool "${tool.name}" fixes ${fixed.map((k) => `"${k}"`).join(', ')}; a caller may not set ${fixed.length > 1 ? 'them' : 'it'}`;
  return nestingProblem(run, tool);
}

function resultEntry(run: Run, index: number, callId: string, result: CallResult): PendingStep {
  const waiting = run.history[index];
  if (!waiting) throw new Error(`call ${callId} names step ${index}, which the run does not have`);
  return { stepId: waiting.stepId, from: index, call: { id: callId, result } };
}

export function deliver(run: Run, call: Call, result: CallResult): void {
  if (call.waiter === undefined) throw new Error(`call ${call.id} has no waiting step`);
  const waiter = call.waiter;
  call.result = result;
  call.status = result.state;
  delete call.waiter;
  run.pending.push(resultEntry(run, waiter, call.id, result));
}

export function makeCall(run: Run, rec: StepRecord, line: CallLine, opts: { id: string; at: string }): Call {
  const tool = line.ok ? findTool(run.context.tools, line.tool) : undefined;
  const call: Call = {
    id: opts.id,
    tool: line.tool,
    ...(tool ? { workflowId: tool.workflowId } : {}),
    input: line.ok ? { ...line.input } : {},
    stepIndex: rec.index,
    stepName: rec.stepName,
    status: 'working',
    waiter: rec.index,
    answers: [],
    createdAt: opts.at,
  };
  (run.calls ??= []).push(call);
  rec.called = call.id;
  const refused = refusal(run, line);
  if (refused !== undefined) deliver(run, call, failedResult(refused, opts.at));
  return call;
}

function answerOf(run: Run, line: AnswerLine): { call: Call; requestId: string; input: AnswerInput } | { error: string } {
  if (!line.ok) return { error: line.problem };
  const call = run.calls?.find((c) => c.id === line.call);
  if (!call) return { error: `this run has no call ${line.call}` };
  if (call.status !== 'ready' || call.result?.state !== 'ready') {
    const why = call.result?.state === 'failed' ? ` (${call.result.error})` : '';
    return { error: `call ${call.id} of tool "${call.tool}" is ${call.status}${why}; only a call whose tool holds can be answered` };
  }
  if (line.request !== call.result.requestId) {
    return {
      error:
        `call ${call.id} of tool "${call.tool}" now asks request ${call.result.requestId} ("${call.result.question.title}"); ` +
        `this answer names request ${line.request}, which it no longer asks`,
    };
  }
  const input: AnswerInput = { ...(line.option !== undefined ? { option: line.option } : {}), text: line.text };
  try {
    return { call, requestId: call.result.requestId, input: answerInputFor(call.result.question, input) };
  } catch (err) {
    if (err instanceof EngineError) return { error: err.message };
    throw err;
  }
}

export function answerCall(run: Run, rec: StepRecord, line: AnswerLine, at: string): void {
  const found = answerOf(run, line);
  if ('error' in found) {
    rec.answered = { call: line.call, error: found.error };
    run.pending.push(resultEntry(run, rec.index, line.call, failedResult(found.error, at)));
    return;
  }
  const { call, requestId, input } = found;
  call.answers.push({ stepIndex: rec.index, requestId, ...input, at });
  call.status = 'working';
  call.waiter = rec.index;
  rec.answered = { call: call.id };
}

export interface ChildOutcome {
  result: CallResult;
  childMessage?: string;
  messageSha256?: string;
}

function outputsOf(child: Run): Vars {
  const declared = (child.workflow.outputs ?? []).filter(({ name }) => Object.hasOwn(child.current.vars, name));
  return Object.fromEntries(declared.map(({ name }) => [name, child.current.vars[name]]));
}

function lastMessage(records: StepRecord[]): string | undefined {
  return records
    .filter((r) => r.messageArtifact !== undefined)
    .sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? ''))
    .at(-1)?.messageArtifact;
}

function endMessage(child: Run): string | undefined {
  if (child.status !== 'failed') return lastMessage(child.history);
  if (child.failedStep === undefined) return lastMessage(child.history.filter((r) => r.status === 'failed'));
  return child.failedStep === null ? undefined : child.history[child.failedStep]?.messageArtifact;
}

export function failedOutcome(child: Run, at: string): NonNullable<CallerRef['returned']> {
  const childMessage = endMessage(child);
  return {
    result: { state: 'failed', error: child.error ?? "the tool's run failed", outputs: outputsOf(child), at },
    ...(childMessage !== undefined ? { childMessage } : {}),
  };
}

function snapshotFile(store: Store, childId: string): string {
  return path.join(store.runDir(childId), '.returned-message.json');
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function readMessageFile(file: string): Promise<string> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      return (await handle.stat()).isFile() ? await handle.readFile('utf8') : '';
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') return '';
    throw err;
  }
}

async function childArtifact(store: Store, childId: string, name: string): Promise<string> {
  if (name === '.' || name === '..' || /[/\\\0]/.test(name)) return '';
  return readMessageFile(path.join(store.artifactsDir(childId), name));
}

export async function freezeFailedOutcome(store: Store, child: Run): Promise<NonNullable<CallerRef['returned']>> {
  const outcome = failedOutcome(child, child.updatedAt);
  if (!outcome.childMessage) return outcome;
  const text = await childArtifact(store, child.id, outcome.childMessage);
  await writeJsonAtomic(snapshotFile(store, child.id), text);
  return { ...outcome, messageSha256: digest(text) };
}

export async function readChildMessage(store: Store, childId: string, outcome: ChildOutcome): Promise<string> {
  if (!outcome.childMessage) return '';
  let expected = outcome.messageSha256;
  if (!expected) {
    const text = await childArtifact(store, childId, outcome.childMessage);
    if (outcome.result.state !== 'failed') return text;
    // Resume may have committed between reading the child record and opening its old artifact.
    const returned = (await store.runs.get(childId))?.parent?.returned;
    if (!returned?.messageSha256 || returned.childMessage !== outcome.childMessage) return text;
    expected = returned.messageSha256;
  }
  const raw = await readMessageFile(snapshotFile(store, childId));
  const text: unknown = raw && JSON.parse(raw);
  if (typeof text !== 'string' || digest(text) !== expected) throw new Error(`the saved failure message of child ${childId} is missing or changed`);
  return text;
}

export function childOutcome(child: Run | undefined, call: Call, at: string): ChildOutcome | undefined {
  if (!child) return { result: failedResult("the tool's run is gone", at) };
  if (child.parent?.returned) return child.parent.returned;
  if (child.status === 'failed') return failedOutcome(child, at);
  const outputs = outputsOf(child);
  const message = endMessage(child);
  const withMessage = message !== undefined ? { childMessage: message } : {};
  if (child.status === 'done') return { result: { state: 'done', outputs, at }, ...withMessage };
  if (child.status === 'cancelled') {
    return { result: { state: 'failed', error: "the tool's run was cancelled", outputs, at }, ...withMessage };
  }
  const answered = new Set(call.answers.map((a) => a.requestId));
  const hold = child.requests.find((r) => r.status === 'open' && r.to === 'caller' && !answered.has(r.id));
  if (!hold) return undefined;
  const asking = child.history[hold.stepIndex]?.messageArtifact;
  return {
    result: { state: 'ready', requestId: hold.id, question: holdQuestion(hold), outputs, at },
    ...(asking !== undefined ? { childMessage: asking } : {}),
  };
}

export function endHold(call: Call, result: CallResult): void {
  call.result = result;
  call.status = result.state;
}

export function releaseCalls(run: Run, at: string): void {
  for (const call of run.calls ?? []) {
    if (call.status !== 'ready' && call.status !== 'working') continue;
    // A working call still owes its branch a result. A held call already queued one, and
    // continuationOf will replace its unanswered question with this final result.
    if (run.resumePoint) {
      call.result = releasedResult(at);
      if (call.waiter !== undefined) run.resumePoint.pending.push(resultEntry(run, call.waiter, call.id, call.result));
    }
    call.status = 'released';
    delete call.waiter;
  }
}

export function upgradeLegacyReleases(run: Run): void {
  for (const call of run.calls ?? []) if (call.status === 'released' && call.result?.state === 'ready') call.result = releasedResult(run.updatedAt);
}

export type CallerAction =
  | { kind: 'cancel'; reason: string }
  | { kind: 'answer'; answers: { requestId: string; input: AnswerInput }[] };

function releaseInput(release: string, options: string[]): AnswerInput {
  const option = options.find((o) => o.toLowerCase() === release.trim().toLowerCase());
  return option !== undefined ? { option, text: '' } : { text: release };
}

/** A released call says what the caller came to, also while the caller's own steps are still being stopped. */
export function callerAction(child: Run, parent: Run | undefined): CallerAction | undefined {
  const ref = activeCaller(child);
  if (!ref) return undefined;
  const call = parent?.calls?.find((c) => c.id === ref.callId);
  if (!call) return { kind: 'cancel', reason: 'released: the calling run or its call is gone' };
  const holds = child.requests.filter((r) => r.status === 'open' && r.to === 'caller');
  if (call.status === 'released') {
    const ending = endingOf(parent!);
    const end = ending ? (ending.kind === 'failure' ? 'failed' : 'cancelled') : parent!.status;
    const reason = `released: the calling run is ${end}`;
    if (!holds.length) return child.requests.some((r) => r.to === 'caller') ? undefined : { kind: 'cancel', reason };
    const release = child.workflow.release?.trim();
    if (!release) return { kind: 'cancel', reason: `${reason}, and the tool has no release answer` };
    return { kind: 'answer', answers: holds.map((r) => ({ requestId: r.id, input: releaseInput(release, r.options) })) };
  }
  const answers = holds.flatMap((r) => {
    const given = call.answers.find((a) => a.requestId === r.id);
    return given ? [{ requestId: r.id, input: { ...(given.option !== undefined ? { option: given.option } : {}), text: given.text } }] : [];
  });
  return answers.length ? { kind: 'answer', answers } : undefined;
}

export function lastShownTool(history: StepRecord[], index: number, tool: Tool): ShownTool | undefined {
  for (const rec of sessionRecords(history, index)) {
    const shown = rec.tools?.find((t) => t.workflowId === tool.workflowId && toolKey(t.name) === toolKey(tool.name));
    if (shown) return shown;
  }
  return undefined;
}

function* sessionRecords(history: StepRecord[], index: number): Generator<StepRecord> {
  let rec: StepRecord | undefined = history[index];
  while (rec) {
    yield rec;
    if (!(rec.retry ?? rec.continues)?.resumed) return;
    const earlier = resumedIndex(history, rec);
    rec = earlier !== undefined && earlier < rec.index ? history[earlier] : undefined;
  }
}

function resumedIndex(history: StepRecord[], rec: StepRecord): number | undefined {
  const { retry } = rec;
  if (!retry) return rec.from;
  if ('kind' in retry || retry.attempt === 1) return retry.of;
  return history.find((r) => r.retry?.of === retry.of && !('kind' in r.retry) && r.retry.attempt === retry.attempt - 1)?.index;
}
