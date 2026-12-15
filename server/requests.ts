// Requests: the rules of a run that asks. Pure functions over the Run aggregate; no I/O.
//
// Lifecycle of a Request:   open ──answer──> answered
//                              └──decline / cancel──> cancelled
//
// A run may hold any number of open requests: a step that asks stops only its own branch, its
// siblings go on. The run is `waiting` only while nothing runs or waits for dispatch and a request
// is open (the engine settles the status). Answering queues a pending entry for the asking step that
// carries the answer, so its dispatch is a continuation of that step (see continuation.ts). A quota question
// (purpose 'quota', raised by the engine after a usage limit) queues another attempt of the stopped record instead,
// or nothing for Stop. The engine owns everything else: failing the run on decline, cancelling it on a quota Stop,
// persisting, and announcing a new request.

import type { AnswerInput } from '../shared/api';
import { activeCaller } from '../shared/calls';
import { resetOf } from '../shared/recovery';
import type { Answer, Ask, DecisionQuestion, Request, Run, StepRecord } from '../shared/types';
import { EngineError } from './errors';
import { restartEntry } from './retries';

export const QUOTA_OPTIONS = ['Wait', 'Switch now', 'Stop'] as const;

export const CALLER = 'caller';

/** The run's oldest open request, if any. */
export function openRequestOf(run: Run): Request | undefined {
  return run.requests.find((r) => r.status === 'open');
}

/**
 * Opens a request for `ask`, raised by the finished record `rec`: pushes it onto run.requests and
 * sets rec.asked. Other open requests stay open; the status is the engine's to settle. Only the engine
 * passes `purpose`: a step's ASK never has one, whatever its words.
 */
export function raiseRequest(run: Run, rec: StepRecord, ask: Ask, opts: { id: string; at: string; purpose?: 'quota' }): Request {
  const toCaller = ask.to.trim().toLowerCase() === CALLER;
  const request: Request = {
    id: opts.id,
    runId: run.id,
    stepIndex: rec.index,
    stepName: rec.stepName,
    ...ask,
    ...(toCaller ? { to: activeCaller(run) ? CALLER : 'user' } : {}),
    options: [...ask.options],
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    status: 'open',
    createdAt: opts.at,
  };
  run.requests.push(request);
  rec.asked = request.id;
  return request;
}

/** 404 unknown id; 409 when the request is not open, the run has ended, or it is the caller's and `by` is not. */
function openRequest(run: Run, requestId: string, by: string): Request {
  const request = run.requests.find((r) => r.id === requestId);
  if (!request) throw new EngineError(404, `request ${requestId} not found`);
  if (request.status !== 'open') throw new EngineError(409, `request "${request.title}" is ${request.status}`);
  if (request.to === CALLER && by !== CALLER) {
    throw new EngineError(409, `request "${request.title}" is addressed to the calling run; only its caller answers it`);
  }
  if (run.status !== 'running' && run.status !== 'waiting' && run.status !== 'paused') {
    throw new EngineError(409, `run ${run.id} is ${run.status}`);
  }
  return request;
}

export function answerInputFor(question: DecisionQuestion, input: AnswerInput): AnswerInput {
  if (question.options.length && input.option !== undefined) {
    const wanted = input.option.trim().toLowerCase();
    const option = question.options.find((o) => o.toLowerCase() === wanted);
    if (!option) {
      throw new EngineError(400, `answer to "${question.title}" must choose one of: ${question.options.join(', ')}, or answer with text only`);
    }
    return { option, text: input.text };
  }
  if (question.options.length) {
    if (!input.text.trim()) {
      throw new EngineError(400, `answer to "${question.title}" must choose one of: ${question.options.join(', ')}, or give its own text`);
    }
    return { text: input.text };
  }
  if (input.option !== undefined) {
    throw new EngineError(400, `request "${question.title}" has no options; answer with text only`);
  }
  if (!input.text.trim()) throw new EngineError(400, `answer to "${question.title}" is invalid: the text is blank`);
  return { text: input.text };
}

function quotaAnswerFor(request: Request, input: AnswerInput, at: string): Answer {
  const wanted = input.option?.trim().toLowerCase();
  const option = QUOTA_OPTIONS.find((o) => o.toLowerCase() === wanted);
  if (!option) throw new EngineError(400, `answer to "${request.title}" must choose one of: ${QUOTA_OPTIONS.join(', ')}`);
  return { option, text: input.text, by: 'user', at };
}

function quotaSource(run: Run, request: Request): StepRecord {
  const source = run.history[request.stepIndex];
  if (source?.asked !== request.id || source.failure?.kind !== 'usage_limit') {
    throw new Error(`quota request ${request.id} does not name the usage limit that raised it`);
  }
  return source;
}

/**
 * Answers the open request `requestId` of `run` on behalf of the user or the calling run.
 * An ordinary answer continues the asking step. A quota answer queues a retry on the same login
 * after reset (Wait) or a fresh attempt (Switch now). Stop lets the engine cancel the run.
 * A waiting run runs again. A running or paused run keeps its status. Throws 400/404/409.
 */
export function answerRequest(run: Run, requestId: string, input: AnswerInput, at: string, by = 'user'): Request {
  const request = openRequest(run, requestId, by);
  const quota = request.purpose === 'quota';
  const answer = quota ? quotaAnswerFor(request, input, at) : { ...answerInputFor(request, input), by, at };
  const asking = quota ? quotaSource(run, request) : run.history[request.stepIndex];
  if (!asking) throw new Error(`request ${request.id} names step ${request.stepIndex}, which the run does not have`);
  request.answer = answer;
  request.status = 'answered';
  if (run.status === 'waiting') run.status = 'running';
  if (!quota) run.pending.push({ stepId: asking.stepId, from: asking.index, answer: request.id });
  else if (answer.option !== 'Stop') run.pending.push(restartEntry(asking, answer.option === 'Wait' ? 'wait' : 'fresh'));
  return request;
}

/** Cancels the open request `requestId` of `run` and returns it. Same 404/409 as answerRequest; 409 for a quota question, which only its options close. */
export function declineRequest(run: Run, requestId: string): Request {
  const request = openRequest(run, requestId, 'user');
  if (request.purpose === 'quota') {
    throw new EngineError(409, `request "${request.title}" cannot be declined: choose ${QUOTA_OPTIONS.join(', ')}`);
  }
  request.status = 'cancelled';
  return request;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function utcTime(iso: string): string {
  const at = new Date(iso);
  return `${iso.slice(11, 16)} UTC on ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`;
}

function workTime(ms: number | undefined): string {
  if (ms === undefined) return 'an unknown time';
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? 'less than a minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export function quotaAsk(rec: StepRecord, workedMs: number | undefined): Ask {
  const model = rec.runner?.model ?? 'its model';
  const login = rec.runner?.account ?? 'its login';
  const known = rec.failure?.kind === 'usage_limit' && rec.failure.resetAt !== undefined;
  const when = known ? `until ${utcTime(resetOf(rec))}` : `to check again at ${utcTime(resetOf(rec))} (no reset time is known)`;
  const wait = rec.session
    ? `Wait ${when} to try this session again`
    : `No session token was saved, so Wait ${when} starts again on ${login} with the files`;
  return {
    title: `${rec.stepName} used ${workTime(workedMs)} on ${model} with ${login}. ${wait}, switch now to a fresh session with the files, or stop the whole run?`,
    options: [...QUOTA_OPTIONS],
    to: 'user',
  };
}

/** Cancels every open request of the run. */
export function cancelOpenRequests(run: Run): void {
  for (const request of run.requests) if (request.status === 'open') request.status = 'cancelled';
}
