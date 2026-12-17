import { keepsSession, resumeMayAsk, unmatchedOutcome, type ResumePlan } from '../../../shared/recovery';
import type { PendingStep, Run } from '../../../shared/types';
import { formatDateTime } from '../format';

interface Props {
  run: Run;
  plan: Extract<ResumePlan, { ok: true }>;
  busy: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
}

export function ResumeConfirm({ run, plan, busy, onConfirm, onDismiss }: Props) {
  const named = (index: number) => `#${index} ${run.history[index]?.stepName ?? '?'}`;
  const stepName = (stepId: string) => run.workflow.steps.find((s) => s.id === stepId)?.name ?? stepId;
  const recovered = run.resumePoint?.confirmedLegacy?.filter((i) => run.history[i].exitCode === 0) ?? [];
  const again = plan.pending.filter((entry) => entry.retry && !recovered.includes(entry.retry.stepIndex)).map((entry) => againLine(run, entry));
  const waiting = plan.pending.filter((entry) => entry.retry === undefined).map((entry) => {
    if (entry.joined) return `${stepName(entry.stepId)}, with ${entry.joined.map(named).join(', ')}`;
    return entry.from === undefined ? stepName(entry.stepId) : `${stepName(entry.stepId)}, after ${named(entry.from)}`;
  });
  const joins = Object.entries(plan.joins).map(([joinId, arrivals]) => `${stepName(joinId)}: ${Object.values(arrivals).map(named).join(', ')}`);
  const questions = plan.reopen.map((id) => {
    const request = run.requests.find((r) => r.id === id);
    return request ? `${request.title} (asked by ${named(request.stepIndex)})` : id;
  });

  return (
    <section className="resume-confirm waiting-banner card" aria-label="Resume this run">
      <p>
        <strong>Resume this failed run?</strong> It goes on in place from where it failed. Re-run starts a new run instead.
      </p>
      {run.parent && (
        <p>This tool runs independently after Resume. Its caller keeps the original failure. Questions for the caller come to you.</p>
      )}
      {run.calls?.some((call) => call.status === 'released') && (
        <p>Tools released when this run failed stay closed. Steps waiting for them receive a failed result.</p>
      )}
      <List heading="Recovered results to apply" items={recovered.map(named)} />
      <List heading="Runs again" items={again} />
      <List heading="Not started yet" items={waiting} />
      <List heading="Join inputs kept" items={joins} />
      <List heading="Asked again" items={questions} />
      {plan.legacy && (
        <p>
          This run failed before Rails saved recovery points, so only its last step runs again. If that step stopped on a
          usage limit, Rails may ask you how to go on instead.
        </p>
      )}
      {!plan.legacy && plan.pending.some((entry) => resumeMayAsk(run, entry)) && (
        <p>
          A step that stopped on a usage limit has no answer to a quota question. If its session worked long, Rails asks
          you how to go on instead of starting it again.
        </p>
      )}
      <p className="warn-text">
        Check for detached work that Rails cannot see. A step that runs again repeats its work. A script runs again, and an agent may repeat outside effects such as a
        push or a message.
      </p>
      <div className="panel-actions">
        <button type="button" className="primary" disabled={busy} onClick={onConfirm}>
          Resume run
        </button>
        <button type="button" disabled={busy} onClick={onDismiss}>
          Not now
        </button>
      </div>
    </section>
  );
}

function List({ heading, items }: { heading: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <>
      <h3>{heading}</h3>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </>
  );
}

function againLine(run: Run, entry: PendingStep): string {
  const retry = entry.retry!;
  const source = run.history[retry.stepIndex];
  const why = unmatchedOutcome(source) ?? (source?.error?.startsWith('run failed: ') ? 'stopped when the run failed' : 'failed');
  let how: string;
  if (!('kind' in retry)) how = `capacity retry ${retry.attempt} of ${retry.maxAttempts}, not before ${formatDateTime(retry.notBefore)}`;
  else if (source?.kind === 'script') how = 'the script runs again';
  else if (retry.kind === 'wait') {
    const login = source?.runner?.account ?? 'its login';
    how = source && keepsSession(run, entry, source) ? `waits for ${login}, then tries to resume its session` : `waits for ${login}, then starts a fresh session there`;
  } else if (source?.failure?.kind === 'usage_limit' && keepsSession(run, entry, source)) {
    how = 'a fresh session, or its own session again if its login is the first with room';
  } else how = 'a fresh session';
  return `#${retry.stepIndex} ${source?.stepName ?? entry.stepId} (${why}): ${how}`;
}
