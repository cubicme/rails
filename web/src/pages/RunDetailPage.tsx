import { useCallback, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { workingCalls } from '../../../shared/calls';
import { countedByModel, priceLookup, pricedUsd, totalOf } from '../../../shared/cost';
import type { RunView, StepStanding } from '../../../shared/api';
import { endingOf, resumePlan, waitEnd } from '../../../shared/recovery';
import type { PendingStep, Run } from '../../../shared/types';
import { openRequests } from '../answer';
import { api, errorMessage } from '../api';
import { ArtifactContent } from '../components/ArtifactContent';
import { ReviewLink } from '../components/ReviewLink';
import { RequestBody } from '../components/RequestBody';
import { ResumeConfirm } from '../components/ResumeConfirm';
import { RunName } from '../components/RunName';
import { confirmEndedText, lossCautions, PHASE, StepStandings } from '../components/StepStandings';
import { ArtifactModal } from '../components/ArtifactModal';
import { ArtifactsTable } from '../components/ArtifactsTable';
import { ErrorBanner } from '../components/ErrorBanner';
import { HistoryItem } from '../components/HistoryItem';
import { StatusBadge } from '../components/StatusBadge';
import { TerminalPanel } from '../components/TerminalPanel';
import { TokensCost } from '../components/TokensCost';
import { VarsTable } from '../components/VarsTable';
import { RunFlow } from '../flow/RunFlow';
import { elapsed, formatDateTime, tokensTitle } from '../format';
import { useCatalog } from '../hooks/useCatalog';
import { usePoll } from '../hooks/usePoll';
import { canRerun, rerunPath } from '../rerun';
import { reconcileTerminal } from '../terminalView';

export default function RunDetailPage() {
  const { id = '' } = useParams();
  return <RunDetail key={id} id={id} />;
}

function RunDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const poll = usePoll(() => api.getRun(id), 2000, [id]);
  // Apart from the run, so that a terminal that cannot be read hides nothing of the run. Rename, Reconnect and the poll all give
  // it views; each part shown is the newest that arrived (reconcileTerminal), whatever order their replies come in.
  const terminal = usePoll(() => api.terminal(id), 3000, [id], true, reconcileTerminal);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [confirmingVersion, setConfirmingVersion] = useState<string>();
  const [viewing, setViewing] = useState<{ runId: string; name: string }>();
  // The list prices of the models; until it is read the tokens show without money.
  const { catalog } = useCatalog();

  // Ignore data left over from a previously viewed run until the new one loads.
  const run = poll.data?.id === id ? poll.data : undefined;
  const viewingName = viewing?.runId === id ? viewing.name : undefined;

  const viewArtifact = useCallback((name: string) => setViewing({ runId: id, name }), [id]);

  if (!run) {
    return (
      <div className="page">
        <ErrorBanner error={poll.error} />
        {!poll.error && <p className="muted">Loading...</p>}
        <Link to="/runs">Back to runs</Link>
      </div>
    );
  }

  const act = async (action: (runId: string) => Promise<RunView>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setActionError(undefined);
    try {
      poll.setData(await action(run.id));
    } catch (err) {
      setActionError(errorMessage(err));
      poll.refresh();
    } finally {
      setBusy(false);
    }
  };

  const { status, pauseRequested } = run;
  const standing = run.standing ?? [];
  const standingOf = (index: number) => standing.find((s) => s.index === index);
  // Decided, while its steps are still being stopped: nothing may be paused or resumed then.
  const ending = endingOf(run);
  // A waiting run can only be answered (below) or cancelled.
  const canPause = status === 'running' && !pauseRequested && !ending;
  const canUnpause = !ending && (status === 'paused' || (status === 'running' && pauseRequested));
  const plan = status === 'failed' ? resumePlan(run) : undefined;
  const confirmOpen = plan?.ok && confirmingVersion === run.updatedAt;
  const confirmChanged = plan?.ok && confirmingVersion !== undefined && confirmingVersion !== run.updatedAt;
  const resume = () => {
    if (plan) setConfirmingVersion(run.updatedAt);
    else void act((runId) => api.resumeRun(runId, { expectedUpdatedAt: run.updatedAt }));
  };
  const confirmResume = async (version: string) => {
    await act((runId) => api.resumeRun(runId, { expectedUpdatedAt: version }));
    setConfirmingVersion(undefined);
  };
  // A failure that is being carried out cannot become a cancel. A cancel that is under way can be asked for again.
  const canCancel = (status === 'running' || status === 'paused' || status === 'waiting') && ending?.kind !== 'failure';
  const confirmEnded = (s: StepStanding) =>
    act((runId) => api.confirmEnded(runId, s.index, { attemptId: s.attemptId, expectedUpdatedAt: run.updatedAt }), confirmEndedText(run, s));
  const rerun = () => {
    const caution = lossCautions(run);
    if (caution.length && !window.confirm(`Re-run starts a separate run that does all of its work again.\n\n${caution.join('\n\n')}`)) return;
    navigate(rerunPath(run.id));
  };
  const waitingOn = openRequests(run);
  const current = currentSteps(run, standing);
  const stopping = standing.filter((s) => s.phase === 'stopping');
  // Steps of this failure that never started, and that Resume starts again: their records are in the recovery point.
  const restarted = new Set(plan?.ok ? plan.pending.flatMap((entry) => (entry.retry ? [entry.retry.stepIndex] : [])) : []);
  const neverStarted = standing.filter((s) => s.phase === 'never-started' && restarted.has(s.index));
  const { artifacts } = run.current;
  const viewed = viewingName ? artifacts.find((a) => a.name === viewingName) : undefined;
  const priceOf = priceLookup(catalog?.models);
  const lines = countedByModel(run.history, (r) => r.runner?.model);
  const counted = lines.length > 0 ? totalOf(lines).tokens : undefined;
  const countedUsd = pricedUsd(lines, priceOf);

  return (
    <div className="page run-page">
      <div className="run-header card">
        <div className="run-title">
          <Link to="/runs" className="muted">
            Runs
          </Link>
          <span className="muted">/</span>
          <RunName runId={run.id} workflowName={run.workflow.name} terminal={terminal} />
          <span className="badge">v{run.workflow.version}</span>
          <StatusBadge status={status} />
          {ending && <span className="badge warn run-stopping">stopping</span>}
          {pauseRequested && status === 'running' && <span className="badge warn">pause requested</span>}
          <span className="spacer" />
          <button type="button" disabled={busy || !canPause} onClick={() => act(api.pauseRun)}>
            Pause
          </button>
          <button
            type="button"
            disabled={busy || !(canUnpause || plan?.ok)}
            title={ending ? 'The run is ending: its steps are being stopped' : plan && !plan.ok ? `Resume is not possible: ${plan.reason}` : undefined}
            onClick={resume}
          >
            Resume
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy || !canCancel}
            title={ending?.kind === 'failure' ? 'The run has failed: its steps are being stopped already' : undefined}
            onClick={() =>
              act(
                api.cancelRun,
                waitingOn.length > 0
                  ? 'Cancel this run? Its open requests are cancelled.'
                  : 'Cancel this run? Its running steps are stopped.',
              )
            }
          >
            Cancel
          </button>
          {canRerun(status) && (
            <button
              type="button"
              disabled={busy}
              title="Fill Start a run with this run's workflow, context, request and variables"
              onClick={rerun}
            >
              Re-run
            </button>
          )}
        </div>
        <dl className="facts">
          {run.parent && (
            <>
              <dt>Called by</dt>
              <dd>
                <Link to={`/runs/${run.parent.runId}`}>{run.parent.runId}</Link>
                <span className="muted"> as tool </span>
                <code>{run.parent.tool}</code>
              </dd>
            </>
          )}
          <dt>Context</dt>
          <dd>
            {run.context.name} <code className="muted">{run.context.cwd}</code>
          </dd>
          <dt>Current</dt>
          <dd>
            {current.length > 0 ? (
              <ul className="current-steps">
                {current.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            ) : (
              <span className="muted">-</span>
            )}
          </dd>
          <dt>Started</dt>
          <dd>{formatDateTime(run.createdAt)}</dd>
          <dt>Updated</dt>
          <dd>{formatDateTime(run.updatedAt)}</dd>
          <dt>Tokens</dt>
          {counted ? (
            <dd title={tokensTitle(counted)}>
              <TokensCost tokens={counted} usd={countedUsd} />
            </dd>
          ) : (
            <dd className="muted" title="No attempt of this run succeeded with token counts">
              -
            </dd>
          )}
        </dl>
      </div>

      {ending && (
        <div className="waiting-banner card run-ending" role="status">
          <strong>{ending.kind === 'cancel' ? 'Cancelling:' : 'Failing:'}</strong>{' '}
          {ending.kind === 'failure' && ending.reason ? `${ending.reason}. ` : ''}
          {stopping.length > 0
            ? `Rails stops ${stopping.map((s) => `#${s.index} ${run.history[s.index]?.stepName ?? ''}`).join(', ')}, and the run has ended once ${stopping.length > 1 ? 'they have' : 'it has'}. Nothing new starts.`
            : 'The run has ended once Rails has seen that its steps stopped. Nothing new starts.'}
        </div>
      )}
      <StepStandings run={run} standing={standing} busy={busy} onConfirmEnded={(s) => void confirmEnded(s)} />

      <TerminalPanel runId={run.id} poll={terminal} />

      {run.error && (
        <div className="error-banner run-error" role="alert">
          <strong>Run error:</strong> {run.error}
        </div>
      )}
      {plan?.ok && neverStarted.length > 0 && (
        <p className="resume-hint help" role="status">
          {neverStarted.map((s) => `#${s.index} ${run.history[s.index]?.stepName ?? ''}`).join(', ')} never started: nothing of{' '}
          {neverStarted.length > 1 ? 'them' : 'it'} ran, and Rails does not try again by itself. Put right what the error names, then
          Resume starts {neverStarted.length > 1 ? 'them' : 'it'} again in this run.
        </p>
      )}
      {plan && !plan.ok && (
        <p className="resume-refused help" role="status">
          Resume is not possible: {plan.reason}. Re-run starts the workflow again with the same inputs, as a separate run: it
          repeats all the work, and its outside effects, from the start.
        </p>
      )}
      {confirmChanged && (
        <p className="resume-changed help" role="status">
          The run changed while you were looking. Press Resume to see what it would restore now.
        </p>
      )}
      {confirmOpen && (
        <ResumeConfirm
          run={run}
          plan={plan}
          lost={lossCautions(run)}
          busy={busy}
          onConfirm={() => void confirmResume(run.updatedAt)}
          onDismiss={() => setConfirmingVersion(undefined)}
        />
      )}
      {!ENDED.has(status) &&
        run.pending.map((entry, i) => (
          <PendingWait key={`wait-${i}`} run={run} entry={entry} paused={status === 'paused' || pauseRequested} />
        ))}
      {waitingOn.map((request) => {
        const forCaller = request.to === 'caller';
        return (
          <div key={request.id} className="waiting-banner card" role="status">
            <div className="request-title">
              <span>
                <strong>{forCaller ? 'Waiting for its caller:' : 'Waiting for you:'}</strong> {request.title}
              </span>
              {!forCaller && <ReviewLink request={request} />}
              <span className="spacer" />
              <span className="muted" title={formatDateTime(request.createdAt)}>
                asked by #{request.stepIndex} {request.stepName}, {elapsed(request.createdAt)} ago
              </span>
            </div>
            {!forCaller && (
              <RequestBody
                request={request}
                messageArtifact={run.history[request.stepIndex]?.messageArtifact}
                bytes={run.current.artifacts.find((a) => a.name === run.history[request.stepIndex]?.messageArtifact)?.bytes}
                onDone={poll.setData}
                onError={poll.refresh}
              />
            )}
          </div>
        );
      })}
      <ErrorBanner error={actionError} onDismiss={() => setActionError(undefined)} />
      {poll.error && <ErrorBanner error={`Refresh failed: ${poll.error}`} />}

      <div className="run-canvas card">
        <RunFlow run={run} />
        <div className="legend">
          <span className="legend-item running">running</span>
          <span className="legend-item pending">pending</span>
          <span className="legend-item visited">visited</span>
          <span className="legend-item failed">failed</span>
        </div>
      </div>

      <div className="two-col run-columns">
        <section>
          <h2>History</h2>
          {run.history.length === 0 ? (
            <p className="muted">No steps dispatched yet.</p>
          ) : (
            <ol className="history">
              {run.history.map((record) => (
                <HistoryItem
                  key={record.index}
                  runId={run.id}
                  record={record}
                  standing={standingOf(record.index)}
                  requests={run.requests}
                  calls={run.calls ?? []}
                  price={record.runner && priceOf(record.runner.model)}
                  onViewArtifact={viewArtifact}
                />
              ))}
            </ol>
          )}
        </section>
        <section className="run-context">
          <h2>Run context</h2>
          <h3>Request</h3>
          {run.request.trim() ? (
            <ArtifactContent format="markdown" text={run.request} />
          ) : (
            <p className="muted">No request.</p>
          )}
          {Object.keys(run.variables).length > 0 && (
            <>
              <h3>Started with</h3>
              <VarsTable vars={run.variables} />
            </>
          )}
          <h3>Variables</h3>
          <VarsTable vars={run.current.vars} />
          <h3>Artifacts</h3>
          <ArtifactsTable artifacts={artifacts} selected={viewingName} onSelect={viewArtifact} />
          {viewed && (
            <ArtifactModal key={viewed.name} runId={run.id} artifact={viewed} onClose={() => setViewing(undefined)} />
          )}
        </section>
      </div>
    </div>
  );
}

const ENDED = new Set<Run['status']>(['done', 'failed', 'cancelled']);

function PendingWait({ run, entry, paused }: { run: Run; entry: PendingStep; paused: boolean }) {
  const { retry, selection } = entry;
  const name = stepNameOf(run, entry.stepId);
  if (retry && !('kind' in retry)) {
    return (
      <div className="waiting-banner card" role="status">
        <strong>Model at capacity.</strong> {name}: retry {retry.attempt} of {retry.maxAttempts}{' '}
        {paused ? 'is paused.' : 'is scheduled.'} Earliest start: {formatDateTime(retry.notBefore)}.
      </div>
    );
  }
  if (selection?.kind !== 'waiting') return null;
  const when = formatDateTime(selection.notBefore);
  const end = waitEnd(run, entry);
  const next =
    end === 'reset' ? `Tries again at ${when}, when the login resets.`
    : end === 'check' ? `Checks again at about ${when}: no reset time is known.`
    : `Tries again at ${when}.`;
  return (
    <div className="waiting-banner card" role="status">
      <strong>Waiting for a runner.</strong> {name}
      {retry && ` (another attempt of #${retry.stepIndex})`}: {selection.reason}.{' '}
      {next}
      {paused && ' Paused: nothing starts until you resume the run.'}
    </div>
  );
}

/** The workflow step's name; an unknown id shows as the id. */
function stepNameOf(run: Run, stepId: string): string {
  return run.workflow.steps.find((s) => s.id === stepId)?.name ?? stepId;
}

/** Every running step with its phase, then every pending one, then each step whose tool works, then each step that waits for an answer. */
function currentSteps(run: Run, standing: StepStanding[]): string[] {
  return [
    ...run.history.filter((r) => r.status === 'running').map((r) => `${r.stepName} (${PHASE[standing.find((s) => s.index === r.index)?.phase ?? 'running']})`),
    ...run.pending.map((p) => `${stepNameOf(run, p.stepId)} (pending)`),
    ...workingCalls(run).map((c) => `${run.history[c.waiter ?? c.stepIndex]?.stepName ?? c.stepName} (in tool: ${c.tool})`),
    ...openRequests(run).map((r) => `${r.stepName} (${r.to === 'caller' ? 'waiting for its caller' : 'waiting for an answer'})`),
  ];
}
