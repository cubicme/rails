// Requests: the rules of a run that asks. Pure functions over the Run aggregate; no I/O.
//
// Lifecycle of a Request:   open ──answer──> answered
//                              └──decline / cancel──> cancelled
//
// A run may hold any number of open requests: a step that asks stops only its own branch, its
// siblings go on. The run is `waiting` only while nothing runs or waits for dispatch and a request
// is open (the engine settles the status). Answering queues a pending entry for the asking step that
// carries the answer, so its dispatch is a continuation of that step (see continuationOf). A quota question
// (purpose 'quota', raised by the engine after a usage limit) queues another attempt of the stopped record instead,
// or nothing for Stop. The engine owns everything else: failing the run on decline, cancelling it on a quota Stop,
// persisting, and announcing a new request.

import type { AnswerInput } from '../shared/api';
import type { Answer, Ask, PendingStep, Request, Run, StepRecord } from '../shared/types';
import { EngineError } from './errors';
import { resetOf, restartEntry } from './retries';

export const QUOTA_OPTIONS = ['Wait', 'Switch now', 'Stop'] as const;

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
  const request: Request = {
    id: opts.id,
    runId: run.id,
    stepIndex: rec.index,
    stepName: rec.stepName,
    ...ask,
    options: [...ask.options],
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    status: 'open',
    createdAt: opts.at,
  };
  run.requests.push(request);
  rec.asked = request.id;
  return request;
}

/** 404 unknown id; 409 when the request is not open or the run has ended. */
function openRequest(run: Run, requestId: string): Request {
  const request = run.requests.find((r) => r.id === requestId);
  if (!request) throw new EngineError(404, `request ${requestId} not found`);
  if (request.status !== 'open') throw new EngineError(409, `request "${request.title}" is ${request.status}`);
  if (run.status !== 'running' && run.status !== 'waiting' && run.status !== 'paused') {
    throw new EngineError(409, `run ${run.id} is ${run.status}`);
  }
  return request;
}

/**
 * The answer `input` gives to `request`, or 400. With options, a given `option` matches one of them
 * trimmed and ignoring case (the canonical spelling is kept) and the text may be empty; without an
 * option the text is the user's own answer and must be non-blank. Without options, `option` must be
 * absent and the text non-blank. The text is kept as given.
 */
function answerFor(request: Request, input: AnswerInput, at: string): Answer {
  if (request.options.length && input.option !== undefined) {
    const wanted = input.option.trim().toLowerCase();
    const option = request.options.find((o) => o.toLowerCase() === wanted);
    if (!option) {
      throw new EngineError(400, `answer to "${request.title}" must choose one of: ${request.options.join(', ')}, or answer with text only`);
    }
    return { option, text: input.text, by: 'user', at };
  }
  if (request.options.length) {
    if (!input.text.trim()) {
      throw new EngineError(400, `answer to "${request.title}" must choose one of: ${request.options.join(', ')}, or give its own text`);
    }
    return { text: input.text, by: 'user', at };
  }
  if (input.option !== undefined) {
    throw new EngineError(400, `request "${request.title}" has no options; answer with text only`);
  }
  if (!input.text.trim()) throw new EngineError(400, `answer to "${request.title}" is invalid: the text is blank`);
  return { text: input.text, by: 'user', at };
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

/** Whether `request` is an answered quota question whose answer is Stop: its run must end cancelled. */
export function isQuotaStop(request: Request): boolean {
  return request.purpose === 'quota' && request.status === 'answered' && request.answer?.option === 'Stop';
}

/**
 * Answers the open request `requestId` of `run`. A step's request queues a pending entry { asking step,
 * from: the asking record, answer: requestId }. A quota question queues another attempt of its usage-limit
 * record instead: Wait the same login at its reset (restartEntry 'wait'), Switch now a fresh one; Stop
 * queues nothing (the engine cancels the run, isQuotaStop). A waiting run runs again; a running or paused
 * run keeps its status. Throws 400/404/409.
 */
export function answerRequest(run: Run, requestId: string, input: AnswerInput, at: string): Request {
  const request = openRequest(run, requestId);
  const quota = request.purpose === 'quota';
  const answer = quota ? quotaAnswerFor(request, input, at) : answerFor(request, input, at);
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
  const request = openRequest(run, requestId);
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

/** What the next dispatch continues: the answered request, its answer and the record that asked. */
export interface Continuation {
  request: Request;
  answer: Answer;
  asking: StepRecord;
}

/**
 * The continuation the pending `entry` names, or undefined when it dispatches an ordinary step. Throws
 * unless the answer is an answered request a record of the entry's own step raised; an engine question
 * about quota (purpose `quota`) is never a step's answer.
 */
export function continuationOf(run: Run, entry: PendingStep): Continuation | undefined {
  if (!entry.answer) return undefined;
  const request = run.requests.find((r) => r.id === entry.answer);
  const asking = request && run.history[request.stepIndex];
  if (!request || request.status !== 'answered' || !request.answer || !asking || asking.stepId !== entry.stepId || request.purpose !== undefined) {
    throw new Error(`pending answer ${entry.answer} is not an answered request of this run`);
  }
  return { request, answer: request.answer, asking };
}
