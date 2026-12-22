// Small snapshots shared by polling readers. A decision that changes a run still loads it under its lock.
import type { RunSummary } from '../shared/api';
import { activeCaller, workingCalls } from '../shared/calls';
import { countedByModel } from '../shared/cost';
import type { Run } from '../shared/types';
import { goesOn, running } from './domain/ending';
import { phaseOf } from './domain/standing';
import type { Store } from './interfaces';

/**
 * The running steps in history order, each with its phase unless it simply runs, then the pending ones, then `in tool: <name>` per
 * working call; an unknown pending step id shows as the id.
 */
function currentStepNames(run: Run): string[] {
  const running = run.history.flatMap((r) => {
    const phase = phaseOf(r);
    return phase === undefined ? [] : [phase === 'running' ? r.stepName : `${r.stepName} (${phase})`];
  });
  const pending = run.pending.map((p) => run.workflow.steps.find((s) => s.id === p.stepId)?.name ?? p.stepId);
  const tools = workingCalls(run).map((c) => `in tool: ${c.tool}`);
  return [...running, ...pending, ...tools];
}

export function toRunSummary(run: Run): RunSummary {
  const open = run.requests.find((r) => r.status === 'open');
  const counted = countedByModel(run.history, (r) => r.runner?.model);
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflow.name,
    workflowVersion: run.workflow.version,
    contextName: run.context.name,
    status: run.status,
    currentStepNames: currentStepNames(run),
    stepsCompleted: run.history.filter((r) => r.status !== 'running').length,
    ...(open && { openRequest: { id: open.id, title: open.title } }),
    ...(run.parent && { parentRunId: run.parent.runId }),
    ...(counted.length > 0 && { counted }),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function indexRun(run: Run) {
  return {
    id: run.id,
    status: run.status,
    updatedAt: run.updatedAt,
    summary: toRunSummary(run),
    advances: goesOn(run),
    hasRunning: running(run).length > 0,
    callerId: activeCaller(run)?.runId,
    requests: run.requests,
    messages: new Map(run.requests.map(q => [q.stepIndex, run.history[q.stepIndex]?.messageArtifact])),
  };
}
export type RunIndex = ReturnType<typeof indexRun>;

type Entry = { version: string; row: Promise<RunIndex | undefined> };
const caches = new WeakMap<Store['runs'], Map<string, Entry>>();

/** Recheck file identities on every poll. Share only the small projection, including while its read
 * is in flight. Never keep a whole history, a failed read or a workflow snapshot in the cache. */
export async function listRunIndex(runs: Store['runs']): Promise<RunIndex[]> {
  if (!runs.versions) return (await runs.list()).map(indexRun);
  const versions = await runs.versions();
  const cache = caches.get(runs) ?? new Map<string, Entry>();
  caches.set(runs, cache);
  for (const id of cache.keys()) if (!versions.has(id)) cache.delete(id);

  const rows: RunIndex[] = [];
  const files = versions.entries();
  async function read() {
    for (const [id, version] of files) {
      let entry = cache.get(id);
      if (entry?.version !== version) {
        const row = runs.get(id).then(run => run && indexRun(run)).catch(err => {
          console.warn(`[store] skipping unreadable run ${id}:`, err);
          return undefined;
        });
        entry = { version, row };
        cache.set(id, entry);
      }
      const row = await entry.row;
      if (row) rows.push(row);
      else if (cache.get(id) === entry) cache.delete(id);
    }
  }
  // Bound simultaneous JSON decodes on a cold start. One run can be tens of megabytes.
  await Promise.all(Array.from({ length: 4 }, read));
  return rows.sort((a, b) => {
    const left = a.summary.createdAt ?? '';
    const right = b.summary.createdAt ?? '';
    if (left !== right) return left < right ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
