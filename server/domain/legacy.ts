// Upgrade old work before deciding whether anything can start or the run can end.
import { needsEvidence, resumePlan } from '../../shared/recovery';
import type { PendingStep, Run, StepRecord } from '../../shared/types';
import { adoptLegacy } from './attempt';

export const legacyId = (run: Run, rec: StepRecord) => `legacy:${run.id}:${rec.index}`;

/** The old engine may have saved Resume between inferring a failure and launching its retry.
 * Keep that explicit decision linked by retry.stepIndex, but reopen the unproven end. */
export function adoptLegacyWork(run: Run): boolean {
  const queued = new Set(run.pending.map((entry) => entry.retry?.stepIndex));
  let changed = false;
  for (const rec of run.history) {
    if (rec.attempt) continue;
    if (queued.has(rec.index) && needsEvidence(rec)) {
      rec.status = 'running';
      delete rec.exitCode;
      delete rec.finishedAt;
      delete rec.error;
    }
    if (rec.status !== 'running') continue;
    rec.attempt = adoptLegacy(legacyId(run, rec), rec.startedAt);
    changed = true;
  }
  return changed;
}

/** A queued retry can outlive its original broker lookup. Neither may proceed beside its writer. */
export function awaitingSource(run: Run, entry: PendingStep): boolean {
  if (!entry.retry) return false;
  const source = run.history[entry.retry.stepIndex];
  return source?.status === 'running' && source.attempt?.host === 'legacy';
}

export function hasSavedReplay(run: Run, rec: StepRecord): boolean {
  return rec.attempt?.host === 'legacy' && run.pending.some((entry) => entry.retry?.stepIndex === rec.index);
}

export function legacyConfirmations(run: Run) {
  if (run.status !== 'failed' || !resumePlan(run).ok) return [];
  return run.history.filter(needsEvidence).map((rec) => ({ index: rec.index, attemptId: legacyId(run, rec) }));
}

export function checkingLegacy(run: Run): StepRecord[] {
  return run.history.filter((rec) => needsEvidence(rec) || run.resumePoint?.confirmedLegacy?.includes(rec.index));
}
