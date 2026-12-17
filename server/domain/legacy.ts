// Upgrade old work before deciding whether anything can start or the run can end.
import { needsEvidence, resumePlan } from '../../shared/recovery';
import type { PendingStep, Run, StepRecord } from '../../shared/types';
import { adoptLegacy } from './attempt';

export const legacyId = (run: Run, rec: StepRecord) => `legacy:${run.id}:${rec.index}`;

/** Follow retry links only. A continuation is different work, even in the same session. */
function retrySources(run: Run, entry: PendingStep): StepRecord[] {
  const sources: StepRecord[] = [];
  let index = entry.retry?.stepIndex;
  while (index !== undefined && run.history[index]) {
    const rec: StepRecord = run.history[index];
    sources.push(rec);
    if (!rec.retry || rec.retry.of >= index) break;
    index = rec.retry.of;
  }
  return sources;
}

/** The old engine may have saved Resume after several retries. An intervening real exit
 * establishes only its own end. Reopen every unproven end before dispatch or cancellation. */
export function adoptLegacyWork(run: Run): boolean {
  const queued = new Set(run.pending.flatMap((entry) => retrySources(run, entry)));
  let changed = false;
  for (const rec of run.history) {
    if (rec.attempt) continue;
    if (queued.has(rec) && needsEvidence(rec)) {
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
  return retrySources(run, entry).some((rec) =>
    needsEvidence(rec) || (rec.status === 'running' && rec.attempt?.host === 'legacy'));
}

/** The successor in history remains even if a late direct result consumes the pending retry. */
export function alreadyRetried(run: Run, rec: StepRecord): boolean {
  return rec.attempt?.host === 'legacy' && run.history.some((later) => later.retry?.of === rec.index);
}

export function hasSavedReplay(run: Run, rec: StepRecord): boolean {
  return alreadyRetried(run, rec) || (rec.attempt?.host === 'legacy' && run.pending.some((entry) => entry.retry?.stepIndex === rec.index));
}

export function legacyConfirmations(run: Run) {
  if (run.status !== 'failed' || !resumePlan(run).ok) return [];
  return run.history.filter(needsEvidence).map((rec) => ({ index: rec.index, attemptId: legacyId(run, rec) }));
}

export function checkingLegacy(run: Run): StepRecord[] {
  const point = run.resumePoint;
  return run.history.filter((rec) => {
    if (needsEvidence(rec) || point?.confirmedLegacy?.includes(rec.index)) return true;
    // Confirmation while active can itself fail the run. Only recheck that loss when
    // Resume would repeat it, never on a later failure of its replacement.
    const attempt = rec.attempt;
    if (attempt?.host !== 'legacy' || attempt.lifecycle.kind !== 'ended') return false;
    const { end } = attempt.lifecycle;
    return end.kind === 'lost' && end.evidence === 'operator' &&
      point?.pending.some((entry) => entry.retry?.stepIndex === rec.index);
  });
}
