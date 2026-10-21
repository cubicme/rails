// Answering a request from the inbox or a waiting run's banner. Pure, so the form's rules are
// unit-testable; they agree with the engine's (400 for a bad option or text).
import type { AnswerInput } from '../../shared/api';
import type { Request, Run } from '../../shared/types';

/** The canonical option `option` names, matched trimmed and ignoring case. */
function matchOption(options: string[], option: string | undefined): string | undefined {
  const key = option?.trim().toLowerCase();
  return key ? options.find((o) => o.toLowerCase() === key) : undefined;
}

/**
 * Why the form cannot send this answer, or undefined when it can. With options one must be chosen
 * and the text is optional; without options the text must be non-blank.
 */
export function answerProblem(request: Pick<Request, 'options'>, option: string | undefined, text: string): string | undefined {
  const { options } = request;
  if (options.length > 0) {
    if (!option?.trim()) return `Choose one of: ${options.join(', ')}.`;
    if (!matchOption(options, option)) return `"${option.trim()}" is not one of: ${options.join(', ')}.`;
    return undefined;
  }
  if (option) return 'This request offers no options; write an answer.';
  if (!text.trim()) return 'Write an answer.';
  return undefined;
}

/** The body for `POST /requests/:id/answer`: the option only when the request offers options, the text as written. */
export function answerInput(request: Pick<Request, 'options'>, option: string | undefined, text: string): AnswerInput {
  const chosen = request.options.length > 0 ? (matchOption(request.options, option) ?? option) : undefined;
  return chosen !== undefined ? { option: chosen, text } : { text };
}

/** The request a run waits on, while it waits. */
export function openRequest(run: Pick<Run, 'status' | 'requests'>): Request | undefined {
  if (run.status !== 'waiting') return undefined;
  return run.requests.find((r) => r.status === 'open');
}
