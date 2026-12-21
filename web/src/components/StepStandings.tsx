import type { RunView, StepStanding } from '../../../shared/api';
import type { Run } from '../../../shared/types';
import { formatDateTime } from '../format';

/** How each phase of a step's attempt reads. */
export const PHASE: Record<StepStanding['phase'], string> = {
  launching: 'launching',
  running: 'running',
  stopping: 'stopping',
  lost: 'lost',
  'never-started': 'never started',
};

const LOST: Record<NonNullable<StepStanding['evidence']>, string> = {
  reboot: 'This Mac restarted after the step was started, so nothing of it runs any more.',
  released:
    'Its supervisor and its main command are gone without a result. A tool that it started in a process group of its own, and that hides its environment, can still run: Rails cannot see such a tool.',
  'no-process':
    'An older version of Rails started it, and no process of it can be found any more. That does not rule out a tool that it started and that hides its environment.',
  operator: 'You confirmed that it ended.',
};

/** What to make sure of before work of this run is repeated, by Resume or by a separate Re-run. */
export function repeatCaution(standing: StepStanding): string {
  const detached = standing.evidence === 'reboot' ? '' : 'that nothing it started still runs, and ';
  return `Before you resume or re-run, make sure ${detached}that repeating its work is safe: a script runs again from the start, and an agent may repeat outside effects such as a push or a message.`;
}

/**
 * One caution per step of `run` that was lost without the owner's confirmation: what to make sure of
 * before a separate Re-run repeats its work. The run page asks before it opens Re-run, and Start a run
 * shows the same cautions for as long as it is filled from that run, whichever way it was opened.
 */
export function lossCautions(run: RunView): string[] {
  return (run.standing ?? [])
    .filter((s) => s.phase === 'lost' && s.evidence !== 'operator')
    .map((s) => `#${s.index} ${run.history[s.index]?.stepName ?? ''} was lost. ${repeatCaution(s)}`);
}

/** Whether the owner must know of this step beyond its status: Rails waits for something, its supervisor is gone, or it was lost. */
export const needsAttention = (s: StepStanding) => s.wait !== undefined || s.orphaned === true || s.phase === 'lost';

function headline(s: StepStanding): string {
  if (s.phase === 'lost') return 'Lost: it ended without a result.';
  if (s.wait?.kind === 'unknown') return 'Rails cannot tell whether it still runs.';
  if (s.wait?.kind === 'launch') return 'No terminal has started it yet.';
  if (s.orphaned) return 'Its supervisor is gone, and something that it started still runs. No result will be recorded.';
  return s.phase === 'stopping' ? 'It still runs, and has not stopped yet.' : 'It still runs, and cannot end yet.';
}

/** What Rails does by itself at `nextCheckAt`. */
function nextStep({ kind, nextCheckAt, sendsLeft }: NonNullable<StepStanding['wait']>): string {
  const at = formatDateTime(nextCheckAt!);
  if (kind !== 'launch' || sendsLeft === undefined) return `Rails looks again by itself at ${at}.`;
  if (sendsLeft === 0) return `This was the last launch that Rails sends. Rails withdraws it at ${at}, unless it starts before.`;
  return `Rails sends it again at ${at}, ${sendsLeft === 1 ? 'one more time' : `up to ${sendsLeft} more times`}.`;
}

function advice(s: StepStanding): string[] {
  if (s.phase === 'lost') return [LOST[s.evidence!], ...(s.evidence === 'operator' ? [] : [repeatCaution(s)])];
  const cancel = s.phase === 'stopping' ? 'Rails goes on stopping it by itself.' : 'Cancel stops it.';
  if (s.wait?.kind === 'launch' || (s.wait?.kind === 'unknown' && s.unclaimed)) {
    const arrive = 'A launch may still arrive, so nothing else starts in its place and its end cannot be confirmed by hand.';
    if (s.phase === 'stopping') {
      // A withdrawal that could not be made yet is tried again at its own time. Otherwise it is due now, and no launch follows.
      if (s.wait.kind === 'unknown') return [`${arrive} Rails tries again by itself.`, 'Rails withdraws it by itself.'];
      return [arrive, 'Rails sends it no more and withdraws it by itself. If a launch that was sent before starts it first, Rails stops it.'];
    }
    // The domain's own count: after the last send, Rails does not try again, and only Resume of the failed run launches it anew.
    if (s.wait.kind === 'launch' && s.wait.sendsLeft === 0) {
      return [
        `${arrive} Rails sends it no more. Unless a launch already sent starts it, Rails withdraws it, the step never starts and the run fails. ` +
          'Putting right what the reason names does not start it then: Resume the failed run, if it offers that, to launch it again.',
        'Cancel withdraws it now.',
      ];
    }
    return [`${arrive} Rails tries again by itself.`, 'Cancel withdraws it.'];
  }
  if (s.wait?.kind === 'unknown') {
    return [
      'Rails does not end, stop for good or repeat this step while it cannot tell. Put right what the reason names, and Rails goes on by itself.',
      s.actions.includes('confirm-ended')
        ? 'Its last check found nothing of it running. If you made sure yourself that nothing it started still runs, also no detached tool, you can confirm that it ended.'
        : cancel,
    ];
  }
  return [cancel];
}

interface Props {
  run: Run;
  standing: StepStanding[];
  busy: boolean;
  onConfirmEnded: (s: StepStanding) => void;
}

/** One notice per step that the owner must know of, as the server reports it. The page decides nothing about whether work runs. */
export function StepStandings({ run, standing, busy, onConfirmEnded }: Props) {
  return (
    <>
      {standing.filter(needsAttention).map((s) => {
        const { wait } = s;
        return (
          <div key={s.attemptId} className={`waiting-banner card step-standing phase-${s.phase}`} role="status">
            <p>
              <strong>
                #{s.index} {run.history[s.index]?.stepName ?? '?'} ({PHASE[s.phase]}{s.legacy ? ', started by an older Rails' : ''}):
              </strong>{' '}
              {headline(s)}
            </p>
            {wait && <p className="standing-reason">{wait.reason}</p>}
            {wait && (wait.since || wait.nextCheckAt) && (
              <p className="muted">
                {wait.since && `Since ${formatDateTime(wait.since)}. `}
                {wait.nextCheckAt && nextStep(wait)}
              </p>
            )}
            {advice(s).map((line, i) => (
              <p key={i} className={s.phase === 'lost' && i > 0 ? 'warn-text' : undefined}>
                {line}
              </p>
            ))}
            {s.actions.includes('confirm-ended') && (
              <div className="panel-actions">
                <button type="button" disabled={busy} onClick={() => onConfirmEnded(s)}>
                  Confirm it ended
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** The question asked before the owner's confirmation is sent. */
export function confirmEndedText(run: Run, s: StepStanding): string {
  return (
    `Confirm that step #${s.index} ${run.history[s.index]?.stepName ?? ''} has ended?\n\n` +
    'Do this only after you made sure that nothing it started still runs, also no detached tool. Rails then treats it as over: ' +
    'if something of it still runs, Resume can start a second process that does the same work beside it.'
  );
}
