// Requests: the rules of a run that asks. Pure functions over the Run aggregate; no I/O.
//
// Lifecycle of a Request:   open ──answer──> answered
//                              └──decline / cancel──> cancelled
//
// A run holds at most one open request, and only while its status is `waiting`. Answering puts
// the run back to `running` with the asking step pending and `pendingAnswer` set, so the next
// dispatch is a continuation of that step (see continuationOf). The engine owns everything else:
// failing the run on decline, persisting, and announcing a new request.

import type { AnswerInput } from '../shared/api';
import type { Answer, Ask, Request, Run, StepRecord } from '../shared/types';
import { EngineError } from './errors';

/** The run's open request, if any. */
export function openRequestOf(run: Run): Request | undefined {
  return run.requests.find((r) => r.status === 'open');
}

/**
 * Opens a request for `ask`, raised by the finished record `rec`: pushes it onto run.requests,
 * sets rec.asked, and makes the run wait (status waiting, no pending step). A requested pause is
 * kept, so it takes effect once the answer arrives. 409 when the run already has an open request.
 */
export function raiseRequest(run: Run, rec: StepRecord, ask: Ask, opts: { id: string; at: string }): Request {
  const open = openRequestOf(run);
  if (open) throw new EngineError(409, `step "${rec.stepName}" asked while request "${open.title}" is still open`);
  const request: Request = {
    id: opts.id,
    runId: run.id,
    stepIndex: rec.index,
    stepName: rec.stepName,
    to: ask.to,
    title: ask.title,
    options: [...ask.options],
    status: 'open',
    createdAt: opts.at,
  };
  run.requests.push(request);
  rec.asked = request.id;
  run.status = 'waiting';
  run.pendingStepId = null;
  return request;
}

/** 404 unknown id; 409 when the request is not open or the run does not wait on it. */
function openRequest(run: Run, requestId: string): Request {
  const request = run.requests.find((r) => r.id === requestId);
  if (!request) throw new EngineError(404, `request ${requestId} not found`);
  if (request.status !== 'open') throw new EngineError(409, `request "${request.title}" is ${request.status}`);
  if (run.status !== 'waiting') throw new EngineError(409, `run ${run.id} is ${run.status}, not waiting`);
  return request;
}

/**
 * The answer `input` gives to `request`, or 400. With options, `option` is required and matches one
 * of them trimmed and ignoring case (the canonical spelling is kept); the text may be empty.
 * Without options, `option` must be absent and the text non-blank. The text is kept as given.
 */
function answerFor(request: Request, input: AnswerInput, at: string): Answer {
  if (request.options.length) {
    const wanted = input.option?.trim().toLowerCase();
    const option = request.options.find((o) => o.toLowerCase() === wanted);
    if (!option) {
      throw new EngineError(400, `answer to "${request.title}" must choose one of: ${request.options.join(', ')}`);
    }
    return { option, text: input.text, by: 'user', at };
  }
  if (input.option !== undefined) {
    throw new EngineError(400, `request "${request.title}" has no options; answer with text only`);
  }
  if (!input.text.trim()) throw new EngineError(400, `answer to "${request.title}" is invalid: the text is blank`);
  return { text: input.text, by: 'user', at };
}

/**
 * Answers the open request `requestId` of the waiting `run`: the request is answered, and the run
 * runs again with the asking step pending and pendingAnswer = requestId. Throws 400/404/409.
 */
export function answerRequest(run: Run, requestId: string, input: AnswerInput, at: string): Request {
  const request = openRequest(run, requestId);
  const answer = answerFor(request, input, at);
  const asking = run.history[request.stepIndex];
  if (!asking) throw new Error(`request ${request.id} names step ${request.stepIndex}, which the run does not have`);
  request.answer = answer;
  request.status = 'answered';
  run.status = 'running';
  run.pendingStepId = asking.stepId;
  run.pendingAnswer = request.id;
  return request;
}

/** Cancels the open request `requestId` of the waiting `run` and returns it. Same 404/409 as answerRequest. */
export function declineRequest(run: Run, requestId: string): Request {
  const request = openRequest(run, requestId);
  request.status = 'cancelled';
  run.pendingAnswer = null;
  return request;
}

/** Cancels the run's open request, if any, and drops a pending continuation. */
export function cancelOpenRequest(run: Run): void {
  const open = openRequestOf(run);
  if (open) open.status = 'cancelled';
  run.pendingAnswer = null;
}

/** What the next dispatch continues: the answered request, its answer and the record that asked. */
export interface Continuation {
  request: Request;
  answer: Answer;
  asking: StepRecord;
}

/** The continuation run.pendingAnswer names, or undefined when the next dispatch is an ordinary step. */
export function continuationOf(run: Run): Continuation | undefined {
  if (!run.pendingAnswer) return undefined;
  const request = run.requests.find((r) => r.id === run.pendingAnswer);
  const asking = request && run.history[request.stepIndex];
  if (!request || request.status !== 'answered' || !request.answer || !asking) {
    throw new Error(`pending answer ${run.pendingAnswer} is not an answered request of this run`);
  }
  return { request, answer: request.answer, asking };
}
