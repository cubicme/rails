// Re-run: fill Start a run from a run of any status, with its workflow, context, request and start
// variables. The Runs list (every row) or a failed run's page hands the run to the Runs tab through
// the URL, like Dispatch. The user checks the form and presses Start; the server then starts the
// workflow and context as stored now, so a fix made since is picked up. The source run is not changed.
import type { Run, RunStatus, Vars, Workflow } from '../../shared/types';
import { variableDefaults } from '../../shared/variables';

const RERUN_PARAM = 'rerun';

/** True when the page of a run with `status` offers Re-run in its header. Every Runs row offers it. */
export function canRerun(status: RunStatus): boolean {
  return status === 'failed';
}

/** The Runs tab with Start a run filled from run `runId`. */
export function rerunPath(runId: string): string {
  return `/runs?${RERUN_PARAM}=${encodeURIComponent(runId)}`;
}

/** The run Start a run is filled from, if any. */
export function rerunOf(search: URLSearchParams): string | undefined {
  return search.get(RERUN_PARAM) || undefined;
}

/** What Start a run is filled with for a re-run. */
export interface RerunPrefill {
  workflowId: string;
  contextId: string;
  request: string;
  /** The run's start values for the variables the stored workflow still declares. */
  variables: Record<string, string>;
  /** True when the run's workflow is no longer stored. */
  missingWorkflow: boolean;
}

/**
 * The form values to re-run `run`, against the `workflows` stored now. Only the start variables the
 * stored workflow still declares are kept: a dropped variable is left out, a new one takes its default.
 */
export function rerunPrefill(run: Run, workflows: Workflow[]): RerunPrefill {
  const workflow = workflows.find((w) => w.id === run.workflowId);
  const declared = new Set(workflow?.variables.map((v) => v.name));
  const kept = Object.entries(run.variables).filter(([name, value]) => {
    if (!declared.has(name)) return false;
    if (typeof value === 'string') return true;
    console.warn(`Re-run of ${run.id}: start variable "${name}" is not text; it takes its default.`, value);
    return false;
  });
  return {
    workflowId: run.workflowId,
    contextId: run.contextId,
    request: run.request,
    // fromEntries defines own properties, so a variable named like an Object property (__proto__) is kept.
    variables: Object.fromEntries(kept),
    missingWorkflow: !workflow,
  };
}

/**
 * The variable values Start a run shows for `workflow`: its defaults, with the re-run's values on
 * top when `workflow` is the one the re-run was filled with.
 */
export function startValues(workflow: Workflow | undefined, prefill: RerunPrefill | undefined): Vars {
  const defaults = variableDefaults(workflow?.variables ?? []);
  if (!workflow || prefill?.workflowId !== workflow.id) return defaults;
  // Spread defines own properties too, so __proto__ stays a value.
  return { ...defaults, ...prefill.variables };
}
