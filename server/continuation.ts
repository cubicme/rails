// Continuation: how an answered step is dispatched again. The continuation is pinned to the
// asking record (its agent, driver, model and effort; no allocation, because a fallback agent
// cannot resume another agent's session). It resumes the asking session when the adapter captured
// a token, the driver has a resume template and the cwd did not move; otherwise it starts fresh
// and the prompt carries the answer next to the asking step's message. Both paths must work.

import { RESERVED_VARS } from '../shared/types';
import type { ModelSettings, Step, StepRecord } from '../shared/types';
import type { AgentAdapter, AgentInvocation, PromptInput } from './interfaces';
import type { Continuation } from './requests';

/** The settings the asking step ran with, so the continuation runs on the same model, effort and driver. */
export function pinnedSettings(asking: Continuation['asking']): ModelSettings {
  return {
    ...(asking.model !== undefined ? { model: asking.model } : {}),
    ...(asking.effort !== undefined ? { effort: asking.effort } : {}),
    ...(asking.driver !== undefined ? { driver: asking.driver } : {}),
  };
}

/**
 * The resolved step with the asking record's agent and settings in place of whatever the current
 * variables bind them to, so validating the continuation checks what it will actually run with.
 * Every other field keeps its current value. Script continuations are left as they are.
 */
export function pinStep(step: Step, asking: Continuation['asking']): Step {
  if (asking.kind !== 'agent') return step;
  const { model: _model, effort: _effort, driver: _driver, ...rest } = step;
  return { ...rest, agent: asking.agent, ...pinnedSettings(asking) };
}

/**
 * The command for an agent continuation running in `inv.cwd`: the adapter's resume command when
 * the asking record has a session, ran in the same directory, and the driver can resume; else the
 * fresh command. `resumed` says which, and decides the prompt's shape.
 */
export function continuationCommand(
  adapter: AgentAdapter,
  inv: AgentInvocation,
  settings: ModelSettings,
  c: Continuation,
): { command: string; resumed: boolean } {
  return commandForSession(adapter, inv, settings, c.asking);
}

/** Resume a completed attempt when its session and working directory still match. */
export function commandForSession(
  adapter: AgentAdapter,
  inv: AgentInvocation,
  settings: ModelSettings,
  record: StepRecord,
): { command: string; resumed: boolean } {
  const { session, context } = record;
  const sameCwd = inv.cwd === (context.vars[RESERVED_VARS.cwd] ?? '');
  const resume = session && sameCwd ? adapter.resumeCommand(inv, settings, session) : undefined;
  return resume !== undefined ? { command: resume, resumed: true } : { command: adapter.command(inv, settings), resumed: false };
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
