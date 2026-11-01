// Re-run: start a new run from a failed one, with the same workflow, context, request and start
// variables. The new run uses the workflow and context as stored now, so a fix made after the
// failure is picked up; the failed run is left as it is.
import type { StartRunInput } from '../../shared/api';
import type { Run, RunStatus, Workflow } from '../../shared/types';

/** True when a run with `status` offers Re-run. */
export function canRerun(status: RunStatus): boolean {
  return status === 'failed';
}

/**
 * What to send to start the re-run of `run`. Only the start variables the stored `workflow` still
 * declares are sent: a dropped variable is left out, a new one takes its default.
 */
export function rerunInput(run: Run, workflow: Workflow): StartRunInput {
  const declared = new Set(workflow.variables.map((v) => v.name));
  const kept = Object.entries(run.variables).filter(([name, value]) => {
    if (!declared.has(name)) return false;
    if (typeof value === 'string') return true;
    console.warn(`Re-run of ${run.id}: start variable "${name}" is not text; it takes its default.`, value);
    return false;
  });
  // fromEntries defines own properties, so a variable named like an Object property (__proto__) is kept.
  const variables: Record<string, string> = Object.fromEntries(kept);
  return { workflowId: run.workflowId, contextId: run.contextId, request: run.request, variables };
}
