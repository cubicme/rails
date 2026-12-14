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
 * Why the form cannot send this answer, or undefined when it can. With options, a chosen option makes
 * the text optional; with none chosen the text is the user's own answer and must be non-blank.
 * Without options the text must be non-blank. A quota question needs one of its options: its text is a note.
 */
export function answerProblem(request: Pick<Request, 'options' | 'purpose'>, option: string | undefined, text: string): string | undefined {
  const { options } = request;
  if (request.purpose === 'quota') return matchOption(options, option) ? undefined : `Choose one of: ${options.join(', ')}.`;
  if (options.length > 0) {
    if (!option?.trim()) return text.trim() ? undefined : `Choose one of: ${options.join(', ')}, or write your own answer.`;
    if (!matchOption(options, option)) return `"${option.trim()}" is not one of: ${options.join(', ')}.`;
    return undefined;
  }
  if (option) return 'This request offers no options; write an answer.';
  if (!text.trim()) return 'Write an answer.';
  return undefined;
}

/** The body for `POST /requests/:id/answer`: the option only when the request offers options and one is chosen, the text as written. */
export function answerInput(request: Pick<Request, 'options'>, option: string | undefined, text: string): AnswerInput {
  const chosen = request.options.length > 0 && option?.trim() ? (matchOption(request.options, option) ?? option) : undefined;
  return chosen !== undefined ? { option: chosen, text } : { text };
}

/** The run's open requests, oldest first. Any number may be open, whatever the run's status. */
export function openRequests(run: Pick<Run, 'requests'>): Request[] {
  return run.requests.filter((r) => r.status === 'open');
}
