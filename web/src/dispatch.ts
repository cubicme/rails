// Dispatch: start a run from a context. The Contexts tab hands the context to the Runs tab
// through the URL, so the handoff survives a reload and can be linked to.
import type { Context } from '../../shared/types';

const CONTEXT_PARAM = 'context';

/** The Runs tab with `contextId` picked to start a run. */
export function dispatchPath(contextId: string): string {
  return `/runs?${CONTEXT_PARAM}=${encodeURIComponent(contextId)}`;
}

/** The context dispatched to the Runs tab, if any. */
export function dispatchedContextId(search: URLSearchParams): string | undefined {
  return search.get(CONTEXT_PARAM) || undefined;
}

/** The context Start a run picks: the dispatched one when it still exists, else the first, else none. */
export function contextToStart(contexts: Context[], dispatched?: string): string {
  if (dispatched && contexts.some((c) => c.id === dispatched)) return dispatched;
  return contexts[0]?.id ?? '';
}
