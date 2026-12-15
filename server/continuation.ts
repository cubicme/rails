// Continuation and retry: how a step runs again after an earlier attempt, and what the engine asks the
// broker for. An answered step (a continuation), a capacity retry and a wait retry are pinned to the
// earlier attempt's runner: the engine asks the broker again with that runner's harness and account as
// the pin and its model and effort, so a fresh runner (current templates) lands on the same login and its
// session can be resumed; the broker answers none when that account is exhausted. A fresh retry is never
// pinned; it resumes only after a usage limit, when the broker puts it back on the source's own login. A legacy record without a runner is not pinned. An earlier attempt that ran
// in its step's own directory keeps that directory (the engine dispatches there again); otherwise the
// step runs in the run's cwd at dispatch. The command resumes the earlier session when the adapter
// captured a token, the new runner has a resume template, runs the same model on the same harness and
// account, and the cwd did not move; otherwise it starts fresh and the prompt carries the answer next to
// the asking step's message. Both paths must work. Whatever the broker answers is checked against the
// request before it runs (runnerProblems).

import type { Capability, Catalog, Driver, Runner, RunnerRequest } from '../shared/broker';
import { RESERVED_VARS } from '../shared/types';
import type { Context, Step, StepRecord } from '../shared/types';
import type { AgentInvocation, HarnessAdapter, PromptInput } from './interfaces';
import type { Continuation } from './requests';

/** The runner of an earlier agent attempt, when it has one. */
function runnerOf(record: StepRecord): StepRecord['runner'] {
  return record.kind === 'agent' ? record.runner : undefined;
}

/**
 * The directory an attempt ran in: its step's own (record.cwd) when it had one, else the run's cwd it
 * was dispatched with. A continuation or a retry of an attempt with its own directory runs there again.
 */
export function attemptCwd(record: Pick<StepRecord, 'cwd' | 'context'>): string {
  return record.cwd ?? record.context.vars[RESERVED_VARS.cwd] ?? '';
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

export function runnerProblems(request: RunnerRequest, runner: Runner, catalog: Catalog): string[] {
  const problems: string[] = [];
  if (runner.key !== request.key) problems.push(`it answers key ${runner.key}`);
  const { pin } = request;
  if (pin && (runner.harness !== pin.harness || runner.account !== pin.account)) {
    problems.push(`it runs on ${runner.harness} with ${runner.account}, not the pinned ${pin.harness} with ${pin.account}`);
  }
  if (pin && runner.model !== request.model) problems.push(`it runs ${runner.model}, not the pinned ${request.model}`);
  if (runner.effort !== request.effort) problems.push(`its effort is ${runner.effort ?? 'the default'}, not ${request.effort ?? 'the default'}`);
  const harness = catalog.harnesses.find((h) => h.id === runner.harness);
  const missing = (request.needs ?? []).filter(
    (need) => !harness?.capabilities.includes(need) || (need === 'interactive' && runner.driver !== 'interactive'),
  );
  if (missing.length > 0) problems.push(`its harness ${runner.harness} lacks ${missing.join(', ')}`);
  if (request.personal && !catalog.accounts.find((a) => a.id === runner.account)?.serves.includes('personal')) {
    problems.push(`${runner.account} does not serve personal steps`);
  }
  const block = request.blocked?.find((b) => b.account === runner.account);
  if (block && !(Date.parse(runner.assignedAt) >= Date.parse(block.until))) {
    problems.push(`${runner.account} is blocked until ${block.until}`);
  }
  return problems;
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
  const { session } = record;
  const earlier = runnerOf(record);
  const sameCwd = inv.cwd === attemptCwd(record);
  const sameLogin = earlier !== undefined && earlier.harness === runner.harness && earlier.account === runner.account && earlier.model === runner.model;
  const resume = session && sameCwd && sameLogin ? adapter.resumeCommand(inv, runner, session) : undefined;
  return resume !== undefined ? { command: resume, resumed: true } : { command: adapter.command(inv, runner), resumed: false };
}

/** The prompt's answer section input: the request, its answer and the asking step's message artifact. */
export function promptAnswer(c: Continuation): NonNullable<PromptInput['answer']> {
  return {
    request: c.request,
    answer: c.answer,
    askedAt: { stepIndex: c.asking.index, messageArtifact: c.asking.messageArtifact ?? '' },
  };
}

/** Environment a continuation (agent or script) gets on top of the usual WF_* keys. */
export function continuationEnv(c: Continuation): Record<string, string> {
  return {
    WF_ANSWER: c.answer.text,
    WF_ANSWER_OPTION: c.answer.option ?? '',
    WF_REQUEST_TITLE: c.request.title,
    WF_REQUEST_JSON: JSON.stringify(c.request),
  };
}
