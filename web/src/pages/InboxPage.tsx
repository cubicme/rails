import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { RequestSummary } from '../../../shared/api';
import { api } from '../api';
import { ArtifactContent } from '../components/ArtifactContent';
import { ReviewLink } from '../components/ReviewLink';
import { AnswerForm } from '../components/AnswerForm';
import { ArtifactText } from '../components/ArtifactText';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusBadge } from '../components/StatusBadge';
import { elapsed, formatDateTime } from '../format';
import { usePoll } from '../hooks/usePoll';

/** Every request across runs: open ones to answer, then the answered and cancelled ones. */
export default function InboxPage() {
  const poll = usePoll(() => api.listRequests('all'), 3000, []);
  const { open, closed } = useMemo(() => {
    const newestFirst = [...(poll.data ?? [])].sort(
      (a, b) => Date.parse(b.request.createdAt) - Date.parse(a.request.createdAt),
    );
    return {
      open: newestFirst.filter((s) => s.request.status === 'open'),
      closed: newestFirst.filter((s) => s.request.status !== 'open'),
    };
  }, [poll.data]);

  return (
    <div className="page inbox-page">
      <h1>Inbox</h1>
      <ErrorBanner error={poll.error} />
      {!poll.data ? (
        !poll.error && <p className="muted">Loading...</p>
      ) : (
        <>
          {open.length === 0 ? (
            <p className="muted">Nothing is waiting for you.</p>
          ) : (
            <ul className="requests">
              {open.map((summary) => (
                <li key={summary.request.id} className="request card">
                  <RequestHead summary={summary} />
                  <AnswerForm request={summary.request} onDone={poll.refresh} />
                </li>
              ))}
            </ul>
          )}
          {closed.length > 0 && (
            <details className="closed-requests">
              <summary>Answered and cancelled ({closed.length})</summary>
              <ul className="requests">
                {closed.map((summary) => (
                  <li key={summary.request.id} className="request card">
                    <RequestHead summary={summary} />
                    {summary.request.answer && (
                      <div className="request-answer">
                        {summary.request.answer.option && <code>{summary.request.answer.option}</code>}{' '}
                        {summary.request.answer.text && <ArtifactContent format="markdown" text={summary.request.answer.text} />}
                        <span className="muted">
                          {' '}
                          by {summary.request.answer.by}, {formatDateTime(summary.request.answer.at)}
                        </span>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

/** Title, where the request comes from, and the asking step's message. */
function RequestHead({ summary }: { summary: RequestSummary }) {
  const { request, workflowName, contextName, runStatus, messageArtifact } = summary;
  return (
    <>
      <div className="request-title">
        <strong>{request.title}</strong>
        <StatusBadge status={request.status} />
        <ReviewLink request={request} />
        <span className="spacer" />
        <span className="muted" title={formatDateTime(request.createdAt)}>
          {request.status === 'open' ? `waiting ${elapsed(request.createdAt)}` : `asked ${formatDateTime(request.createdAt)}`}
        </span>
      </div>
      <dl className="facts">
        <dt>Run</dt>
        <dd>
          <Link to={`/runs/${request.runId}`}>{workflowName}</Link> <StatusBadge status={runStatus} />
        </dd>
        <dt>Context</dt>
        <dd>{contextName}</dd>
        <dt>Step</dt>
        <dd>
          #{request.stepIndex} {request.stepName}
        </dd>
        {request.to !== 'user' && (
          <>
            <dt>To</dt>
            <dd>{request.to}</dd>
          </>
        )}
      </dl>
      {messageArtifact && (
        <StepMessage runId={request.runId} name={messageArtifact} initiallyOpen={request.status === 'open'} />
      )}
    </>
  );
}

/** The asking step's final message, collapsible; loaded only while shown. */
function StepMessage({ runId, name, initiallyOpen }: { runId: string; name: string; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className="request-message" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Message from the step</summary>
      {open && <ArtifactText brief runId={runId} name={name} />}
    </details>
  );
}
