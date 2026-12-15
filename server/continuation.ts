// A continuation after an answer or tool result, a capacity retry and a wait retry all ask the
// broker for the earlier runner's harness, account, model and effort. A fresh retry or a legacy
// record without a runner leaves the choice to the broker. A fresh retry can resume only after
// a usage limit, when the broker picks the source's own login and model again.
//
// The engine keeps the step's own directory when it had one, otherwise it uses the run's cwd.
// Resuming requires the same directory, harness, account and model, a session token and a resume
// template. A fresh prompt still carries the answer or tool result. The engine checks every
// assignment against the request before it runs (checkAssignedRunner).

import type { Capability, Catalog, Driver, Runner, RunnerRequest } from '../shared/broker';
import { resumableIn } from '../shared/recovery';
import type { Answer, Call, CallResult, Context, PendingStep, Request, Run, Step, StepRecord } from '../shared/types';
import type { AgentInvocation, BrokerClient, HarnessAdapter, PromptInput } from './interfaces';

/** What the next dispatch continues: the record it continues (`asking`) and what came back to it. */
export type Continuation =
  | { kind: 'answer'; asking: StepRecord; request: Request; answer: Answer }
  | { kind: 'result'; asking: StepRecord; call: { id: string; tool: string }; result: CallResult; how: 'called' | 'answered' };

/**
 * The continuation the pending `entry` names, or undefined when it dispatches an ordinary step. An
 * entry carries at most one of `answer` (the asking record is the request's) and `call` (the record is
 * the entry's `from`). Throws when the entry names what the run does not have.
 */
export function continuationOf(run: Run, entry: PendingStep): Continuation | undefined {
  if (entry.answer) {
    const request = run.requests.find((r) => r.id === entry.answer);
    const asking = request && run.history[request.stepIndex];
    if (!request || request.status !== 'answered' || !request.answer || !asking || asking.stepId !== entry.stepId || request.purpose !== undefined) {
      throw new Error(`pending answer ${entry.answer} is not an answered request of this run`);
    }
    return { kind: 'answer', request, answer: request.answer, asking };
  }
  const { call } = entry;
  if (!call) return undefined;
  const asking = entry.from === undefined ? undefined : run.history[entry.from];
  if (!asking || asking.stepId !== entry.stepId) throw new Error(`pending call result ${call.id} names no step of this run`);
  const live = run.calls?.find((c) => c.id === call.id);
  const tool = live?.tool ?? '';
  const how = asking.called === call.id ? 'called' : 'answered';
  return { kind: 'result', asking, call: { id: call.id, tool }, result: unansweredEnd(call.result, live) ?? call.result, how };
}

function unansweredEnd(queued: CallResult, live: Call | undefined): CallResult | undefined {
  if (queued.state !== 'ready' || !live?.result || live.result.state === 'ready') return undefined;
  return live.answers.some((a) => a.requestId === queued.requestId) ? undefined : live.result;
}

/** The runner of an earlier agent attempt, when it has one. */
function runnerOf(record: StepRecord): StepRecord['runner'] {
  return record.kind === 'agent' ? record.runner : undefined;
}

/** The earlier attempt's harness and account; undefined for a script record or a legacy record without a runner. */
export function pinOf(record: StepRecord): RunnerRequest['pin'] {
  const runner = runnerOf(record);
  return runner === undefined ? undefined : { harness: runner.harness, account: runner.account };
}

/**
 * The step's needs as the earlier runner ran: 'interactive' is in them when it ran on the interactive
 * driver and not when it ran in batch (a migrated step may say interactive while its old record ran
 * on a batch fallback harness). Every other need stays. Undefined when none are left.
 */
function needsAsRan(needs: Capability[] | undefined, driver: Driver): Capability[] | undefined {
  const others = (needs ?? []).filter((need) => need !== 'interactive');
  const pinned: Capability[] = driver === 'interactive' ? (needs?.includes('interactive') ? [...needs] : [...others, 'interactive']) : others;
  return pinned.length > 0 ? pinned : undefined;
}

/**
 * The resolved step with the earlier attempt's model and effort in place of whatever the current
 * variables bind them to, and its needs following the driver that ran (see needsAsRan), so
 * validating the step and asking the broker check what will run on the pinned harness. Every other
 * field keeps its current value. A script record, or one without a runner, leaves the step as it is.
 * Continuations and retries both pin through here.
 */
export function pinStep(step: Step, pinned: StepRecord): Step {
  const runner = runnerOf(pinned);
  if (runner === undefined || step.kind !== 'agent') return step;
  const { effort: _effort, needs, ...rest } = step;
  const pinnedNeeds = needsAsRan(needs, runner.driver);
  return {
    ...rest,
    model: runner.model,
    ...(runner.effort !== undefined ? { effort: runner.effort } : {}),
    ...(pinnedNeeds !== undefined ? { needs: pinnedNeeds } : {}),
  };
}

/**
 * What the engine asks the broker for an agent step: its model, effort and needs as given (absent
 * fields stay absent), pinned to the earlier attempt's harness and account for a continuation or a
 * pinned retry. `step` is the step to dispatch, so for a pinned dispatch it is already the pinStep of
 * `pinned`. `blocked` goes only on an unpinned request (retries.ts, blocksFor).
 */
export function runnerRequest(
  key: string,
  step: Step,
  context: Pick<Context, 'personal'>,
  pinned?: StepRecord,
  blocked?: RunnerRequest['blocked'],
): RunnerRequest {
  const pin = pinned === undefined ? undefined : pinOf(pinned);
  return {
    key,
    model: step.model,
    ...(step.effort !== undefined ? { effort: step.effort } : {}),
    ...(context.personal === true ? { personal: true } : {}),
    ...(step.needs !== undefined ? { needs: [...step.needs] } : {}),
    ...(pin !== undefined ? { pin } : blocked !== undefined ? { blocked: blocked.map((b) => ({ ...b })) } : {}),
  };
}

function inspectRunner(request: RunnerRequest, runner: Runner, catalog: Catalog) {
  const problems: string[] = [];
  if (runner.key !== request.key) problems.push(`it answers key ${runner.key}`);
  const { pin } = request;
  if (pin && (runner.harness !== pin.harness || runner.account !== pin.account)) {
    problems.push(`it runs on ${runner.harness} with ${runner.account}, not the pinned ${pin.harness} with ${pin.account}`);
  }
  if (pin && runner.model !== request.model) problems.push(`it runs ${runner.model}, not the pinned ${request.model}`);
  if (runner.effort !== request.effort) problems.push(`its effort is ${runner.effort ?? 'the default'}, not ${request.effort ?? 'the default'}`);
  const wrongDriver = request.needs?.includes('interactive') && runner.driver !== 'interactive';
  const assignmentMismatch = problems.length > 0 || wrongDriver;
  const harness = catalog.harnesses.find((h) => h.id === runner.harness);
  const missing = (request.needs ?? []).filter(
    (need) => !harness?.capabilities.includes(need) || (need === 'interactive' && wrongDriver),
  );
  if (missing.length > 0) problems.push(`its harness ${runner.harness} lacks ${missing.join(', ')}`);
  if (request.personal && !catalog.accounts.find((a) => a.id === runner.account)?.serves.includes('personal')) {
    problems.push(`${runner.account} does not serve personal steps`);
  }
  const block = request.blocked?.find((b) => b.account === runner.account);
  const blocked = block && !(Date.parse(runner.assignedAt) >= Date.parse(block.until));
  const blockedOnly = !!blocked && problems.length === 0;
  if (blocked) problems.push(`${runner.account} is blocked until ${block.until}`);
  return { problems, blockedOnly, catalogOnly: problems.length > 0 && !assignmentMismatch && !blocked };
}

export function runnerProblems(request: RunnerRequest, runner: Runner, catalog: Catalog): string[] {
  return inspectRunner(request, runner, catalog).problems;
}

/** The broker may have reloaded since the catalog read. Recheck that assignment once. A failed
 * read propagates so Resume can replay the saved lookup without closing its reservation. */
export async function checkAssignedRunner(request: RunnerRequest, runner: Runner, catalog: Catalog, broker: Pick<BrokerClient, 'catalog'>) {
  const check = inspectRunner(request, runner, catalog);
  return check.catalogOnly ? inspectRunner(request, runner, await broker.catalog({ refresh: true })) : check;
}

/**
 * The command for an agent continuation running in `inv.cwd` on `runner`: see commandForSession,
 * with the asking record. `resumed` says which, and decides the prompt's shape.
 */
export function continuationCommand(
  adapter: HarnessAdapter,
  inv: AgentInvocation,
  runner: Runner,
  c: Continuation,
): { command: string; resumed: boolean } {
  return commandForSession(adapter, inv, runner, c.asking);
}

/**
 * Resumes the earlier attempt `record` when it has a session, ran in the same directory (attemptCwd)
 * and the same model on the same harness and account as `runner`, and the runner can resume (the
 * adapter renders its resume template); otherwise the fresh command. A session never moves to another
 * login, harness or model.
 */
export function commandForSession(
  adapter: HarnessAdapter,
  inv: AgentInvocation,
  runner: Runner,
  record: StepRecord,
): { command: string; resumed: boolean } {
  const earlier = runnerOf(record);
  const sameLogin = earlier !== undefined && earlier.harness === runner.harness && earlier.account === runner.account && earlier.model === runner.model;
  const resume = sameLogin && resumableIn(record, inv.cwd) ? adapter.resumeCommand(inv, runner, record.session) : undefined;
  return resume !== undefined ? { command: resume, resumed: true } : { command: adapter.command(inv, runner), resumed: false };
}

/**
 * The prompt's continuation input: for an answer, the request, its answer and the asking step's
 * message artifact; for a call result, the call, the result and the step that called or answered.
 */
export function promptContinuation(c: Continuation): Pick<PromptInput, 'answer' | 'result'> {
  const messageArtifact = c.asking.messageArtifact ?? '';
  if (c.kind === 'answer') {
    return { answer: { request: c.request, answer: c.answer, askedAt: { stepIndex: c.asking.index, messageArtifact } } };
  }
  return {
    result: { call: c.call, result: c.result, how: c.how, askedAt: { stepIndex: c.asking.index, stepName: c.asking.stepName, messageArtifact } },
  };
}

export function callOutputEnvName(name: string): string {
  return `WF_CALL_OUT_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** Environment a continuation (agent or script) gets on top of the usual WF_* keys. */
export function continuationEnv(c: Continuation): Record<string, string> {
  if (c.kind === 'answer') {
    return {
      WF_ANSWER: c.answer.text,
      WF_ANSWER_OPTION: c.answer.option ?? '',
      WF_REQUEST_TITLE: c.request.title,
      WF_REQUEST_JSON: JSON.stringify(c.request),
    };
  }
  const env: Record<string, string> = {
    WF_CALL_ID: c.call.id,
    WF_CALL_TOOL: c.call.tool,
    WF_CALL_STATE: c.result.state,
    WF_CALL_JSON: JSON.stringify({ id: c.call.id, tool: c.call.tool, result: c.result }),
  };
  for (const [name, value] of Object.entries(c.result.outputs)) env[callOutputEnvName(name)] = value;
  return env;
}

export function continuesOf(c: Continuation, resumed: boolean): NonNullable<StepRecord['continues']> {
  return c.kind === 'answer' ? { request: c.request.id, resumed } : { call: c.call.id, result: c.result, resumed };
}
