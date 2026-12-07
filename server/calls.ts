import type { AnswerInput } from '../shared/api';
import { findTool, holdQuestion, lineage, MAX_CALL_DEPTH } from '../shared/calls';
import type { AnswerLine, Call, CallLine, CallResult, Run, StepRecord, Vars } from '../shared/types';
import { EngineError } from './errors';
import { answerFor } from './requests';

export function failedResult(error: string, at: string): CallResult {
  return { state: 'failed', error, outputs: {}, at };
}

function refusal(run: Run, line: CallLine): string | undefined {
  if (!line.ok) return line.problem;
  const tool = findTool(run.context.tools, line.tool);
  if (!tool) {
    const names = (run.context.tools ?? []).map((t) => `"${t.name}"`);
    return `no tool is called "${line.tool}" in this run's context (tools: ${names.length ? names.join(', ') : 'none'})`;
  }
  const fixed = Object.keys(line.input).filter((k) => Object.hasOwn(tool.fixed, k));
  if (fixed.length) return `tool "${tool.name}" fixes ${fixed.map((k) => `"${k}"`).join(', ')}; a caller may not set ${fixed.length > 1 ? 'them' : 'it'}`;
  const chain = lineage(run);
  if (chain.length >= MAX_CALL_DEPTH) return `calls nest at most ${MAX_CALL_DEPTH} levels, and this run is level ${chain.length}`;
  if (chain.includes(tool.workflowId)) return `tool "${tool.name}" would call itself through the chain`;
  return undefined;
}

function continueWith(run: Run, index: number, callId: string, result: CallResult): void {
  const waiting = run.history[index];
  if (!waiting) throw new Error(`call ${callId} names step ${index}, which the run does not have`);
  run.pending.push({ stepId: waiting.stepId, from: index, call: { id: callId, result } });
}

export function deliver(run: Run, call: Call, result: CallResult): void {
  if (call.waiter === undefined) throw new Error(`call ${call.id} has no waiting step`);
  const waiter = call.waiter;
  call.result = result;
  call.status = result.state;
  delete call.waiter;
  continueWith(run, waiter, call.id, result);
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

function answerOf(run: Run, line: AnswerLine, at: string): { call: Call; requestId: string; input: AnswerInput } | { error: string } {
  if (!line.ok) return { error: line.problem };
  const call = run.calls?.find((c) => c.id === line.call);
  if (!call) return { error: `this run has no call ${line.call}` };
  if (call.status !== 'ready' || call.result?.state !== 'ready') {
    const why = call.result?.state === 'failed' ? ` (${call.result.error})` : '';
    return { error: `call ${call.id} of tool "${call.tool}" is ${call.status}${why}; only a call whose tool holds can be answered` };
  }
  const input: AnswerInput = { ...(line.option !== undefined ? { option: line.option } : {}), text: line.text };
  try {
    const answer = answerFor(call.result.question, input, at);
    return { call, requestId: call.result.requestId, input: { ...(answer.option !== undefined ? { option: answer.option } : {}), text: answer.text } };
  } catch (err) {
    if (err instanceof EngineError) return { error: err.message };
    throw err;
  }
}

export function answerCall(run: Run, rec: StepRecord, line: AnswerLine, at: string): void {
  const found = answerOf(run, line, at);
  if ('error' in found) {
    rec.answered = { call: line.call, error: found.error };
    continueWith(run, rec.index, line.call, failedResult(found.error, at));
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
}

function outputsOf(child: Run): Vars {
  const outputs: Vars = {};
  for (const { name } of child.workflow.outputs ?? []) {
    if (Object.hasOwn(child.current.vars, name)) outputs[name] = child.current.vars[name];
  }
  return outputs;
}

function endMessage(child: Run): string | undefined {
  const said = child.history
    .filter((r) => r.messageArtifact !== undefined)
    .sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? ''));
  const failed = child.status === 'failed' ? said.filter((r) => r.status === 'failed') : [];
  return (failed.at(-1) ?? said.at(-1))?.messageArtifact;
}

export function childOutcome(child: Run | undefined, call: Call, at: string): ChildOutcome | undefined {
  if (!child) return { result: failedResult("the tool's run is gone", at) };
  const outputs = outputsOf(child);
  const message = endMessage(child);
  const withMessage = message !== undefined ? { childMessage: message } : {};
  if (child.status === 'done') return { result: { state: 'done', outputs, at }, ...withMessage };
  if (child.status === 'failed') {
    return { result: { state: 'failed', error: child.error ?? "the tool's run failed", outputs, at }, ...withMessage };
  }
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

export function releaseCalls(run: Run): void {
  for (const call of run.calls ?? []) {
    if (call.status !== 'ready' && call.status !== 'working') continue;
    call.status = 'released';
    delete call.waiter;
  }
}

export type CallerAction =
  | { kind: 'cancel'; reason: string }
  | { kind: 'answer'; answers: { requestId: string; input: AnswerInput }[] };

function releaseInput(release: string, options: string[]): AnswerInput {
  const option = options.find((o) => o.toLowerCase() === release.trim().toLowerCase());
  return option !== undefined ? { option, text: '' } : { text: release };
}

export function callerAction(child: Run, parent: Run | undefined): CallerAction | undefined {
  const ref = child.parent;
  if (!ref) return undefined;
  const call = parent?.calls?.find((c) => c.id === ref.callId);
  if (!call) return { kind: 'cancel', reason: 'released: the calling run or its call is gone' };
  const holds = child.requests.filter((r) => r.status === 'open' && r.to === 'caller');
  if (call.status === 'released') {
    const reason = `released: the calling run is ${parent?.status ?? 'gone'}`;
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
