import { ArtifactContent } from './ArtifactContent';
import { ReviewLink } from './ReviewLink';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { StepStanding } from '../../../shared/api';
import type { ModelPrice } from '../../../shared/broker';
import { costUsd, counts } from '../../../shared/cost';
import { RESERVED_VARS, type AgentFailure, type Call, type Request, type StepRecord } from '../../../shared/types';
import { isGateway } from '../../../shared/variables';
import { elapsed, formatDateTime, tokensTitle } from '../format';
import { PromptView } from './PromptView';
import { PHASE } from './StepStandings';
import { StatusBadge } from './StatusBadge';
import { StepLogView } from './StepLogView';
import { TokensCost } from './TokensCost';
import { VarsTable } from './VarsTable';

interface Props {
  runId: string;
  record: StepRecord;
  /** What the server says of its attempt beyond its status, when anything. */
  standing?: StepStanding;
  /** The run's requests, for the titles of what a step asked or continues. */
  requests: Request[];
  calls: Call[];
  /** The list price of the attempt's model, from the catalog. Absent: unpriced, or the catalog is not read yet. */
  price?: ModelPrice;
  /** Opens an artifact of the run, like the step's message, in the run's artifact viewer. */
  onViewArtifact: (name: string) => void;
}

type Panel = 'prompt' | 'log';

export function HistoryItem({ runId, record, standing, requests, calls, price, onViewArtifact }: Props) {
  const [open, setOpen] = useState<Record<Panel, boolean>>({ prompt: false, log: false });
  const toggle = (panel: Panel) => setOpen((o) => ({ ...o, [panel]: !o[panel] }));
  const isAgent = record.kind === 'agent';
  // A gateway (split, join) ran nothing: it has no prompt and no log.
  const ranProcess = !isGateway(record.kind) && (!isAgent || record.runner !== undefined);
  // What the broker assigned this attempt. Absent when it could not serve the step: `error` says why.
  const runner = isAgent ? record.runner : undefined;
  const report = record.report;
  const tokens = record.tokens;
  const message = record.messageArtifact;
  const varsOut = report?.vars ?? {};
  const varsOutCount = Object.keys(varsOut).length;
  // The step's own directory when it had one, else the run's cwd it was dispatched with.
  const ranIn = record.cwd ?? record.context.vars[RESERVED_VARS.cwd];
  const titleOf = (id: string) => requests.find((r) => r.id === id)?.title ?? id;
  const asked = record.asked ? requests.find((r) => r.id === record.asked) : undefined;
  const callOf = (id: string) => calls.find((c) => c.id === id);

  return (
    <li className={`history-item status-border-${record.status}`}>
      <div className="history-head">
        <span className="history-index">#{record.index}</span>
        <strong>{record.stepName}</strong>
        <span className={`badge kind-${record.kind}`}>{record.kind}</span>
        <StatusBadge status={record.status} />
        {standing && standing.phase !== 'running' && <span className={`badge phase-${standing.phase}`}>{PHASE[standing.phase]}</span>}
        {runner && (
          <span className="badge harness" title={runner.reason}>
            {runner.harness}
          </span>
        )}
        <span className="spacer" />
        {message && (
          <button type="button" className="small" title={`Show ${message}`} onClick={() => onViewArtifact(message)}>
            Message
          </button>
        )}
        {/* An attempt the broker refused never got a prompt or a log. */}
        {runner && (
          <button type="button" className={`small${open.prompt ? ' active' : ''}`} onClick={() => toggle('prompt')}>
            Prompt
          </button>
        )}
        {ranProcess && (
          <button type="button" className={`small${open.log ? ' active' : ''}`} onClick={() => toggle('log')}>
            {open.log ? 'Hide log' : 'Log'}
          </button>
        )}
      </div>
      <dl className="history-facts">
        {runner ? (
          <>
            <dt>Harness</dt>
            <dd>
              <code>{runner.harness}</code>
            </dd>
            <dt>Account</dt>
            <dd>
              <code>{runner.account}</code>
            </dd>
            <dt>Model</dt>
            <dd>
              <code>{runner.model}</code>
              {runner.harnessModel !== runner.model && <span className="muted"> as {runner.harnessModel}</span>}
            </dd>
            <dt>Effort</dt>
            <dd>{runner.effort ?? <span className="muted">default</span>}</dd>
            <dt>Driver</dt>
            <dd>{runner.driver}</dd>
            <dt>Why</dt>
            <dd className="help">{runner.reason || '-'}</dd>
          </>
        ) : (
          isAgent && (
            <>
              <dt>Runner</dt>
              <dd className="muted">{record.error ? 'none' : '-'}</dd>
            </>
          )
        )}
        {tokens && (
          <>
            <dt>Tokens</dt>
            <dd title={tokensTitle(tokens)}>
              <TokensCost tokens={tokens} usd={price && costUsd(tokens, price)} />
              {!counts(record) && (
                <span className="muted" title="Only succeeded attempts count in the run's total">
                  {' · not counted'}
                </span>
              )}
            </dd>
          </>
        )}
        {record.continues && (
          <>
            <dt>Continues</dt>
            <dd>
              {'request' in record.continues
                ? titleOf(record.continues.request)
                : `call ${callOf(record.continues.call)?.tool || record.continues.call}, ${record.continues.result.state}`}{' '}
              <span className="muted">({record.continues.resumed ? 'resumed' : 'fresh'})</span>
            </dd>
          </>
        )}
        {record.retry && (
          <>
            <dt>{'kind' in record.retry ? 'Retry of' : 'Capacity retry'}</dt>
            <dd>
              {'kind' in record.retry
                ? `step #${record.retry.of}${record.retry.kind === 'wait' ? ' after waiting for its login' : ''}`
                : `${record.retry.attempt} of step #${record.retry.of}`}
              {runner && <span className="muted"> ({record.retry.resumed ? 'resumed session' : 'fresh session'})</span>}
            </dd>
          </>
        )}
        {record.failure && (
          <>
            <dt>Limit</dt>
            <dd>{limitOf(record.failure)}</dd>
          </>
        )}
        <dt>Exit code</dt>
        <dd>
          {standing?.phase === 'lost' ? (
            <span className="warn-text" title="It ended without a result, so it has no exit code">none: lost{standing.evidence ? ` (${standing.evidence})` : ''}</span>
          ) : (
            record.exitCode ?? '-'
          )}
        </dd>
        {record.called ? (
          <CalledFacts id={record.called} call={callOf(record.called)} />
        ) : record.answered ? (
          <AnsweredFacts index={record.index} answered={record.answered} call={callOf(record.answered.call)} />
        ) : record.asked ? (
          <>
            <dt>Asked</dt>
            <dd>
              {asked?.title ?? record.asked} {asked && <StatusBadge status={asked.status} />}
              {asked && <ReviewLink request={asked} />}
              {asked?.answer?.option && <code>{asked.answer.option}</code>}
              {asked?.answer?.text && <ArtifactContent format="markdown" text={asked.answer.text} />}
            </dd>
          </>
        ) : (
          <>
            <dt>Outcome</dt>
            <dd>{report?.outcome ? <code>{report.outcome}</code> : '-'}</dd>
          </>
        )}
        <dt>Duration</dt>
        <dd title={`${formatDateTime(record.startedAt)} - ${formatDateTime(record.finishedAt)}`}>
          {elapsed(record.startedAt, record.finishedAt)}
          {!record.finishedAt && ' (running)'}
        </dd>
        {ranIn && (
          <>
            <dt>Ran in</dt>
            <dd>
              <code>{ranIn}</code>
            </dd>
          </>
        )}
        {record.artifactsOut.length > 0 && (
          <>
            <dt>Artifacts</dt>
            <dd className="artifact-list">
              {record.artifactsOut.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="link-button artifact-link"
                  title={`Show ${name}`}
                  onClick={() => onViewArtifact(name)}
                >
                  {name}
                </button>
              ))}
            </dd>
          </>
        )}
      </dl>
      {record.error && <div className="error-banner">{record.error}</div>}
      {varsOutCount > 0 && (
        <details>
          <summary>Vars out ({varsOutCount})</summary>
          <VarsTable vars={varsOut} />
        </details>
      )}
      {open.prompt && (
        <div className="history-panel">
          <PromptView runId={runId} index={record.index} />
        </div>
      )}
      {open.log && <StepLogView runId={runId} index={record.index} />}
    </li>
  );
}

function limitOf(failure: AgentFailure): string {
  if (failure.kind === 'capacity') return 'model at capacity';
  return failure.resetAt ? `usage limit, resets ${formatDateTime(failure.resetAt)}` : 'usage limit, no reset time is known';
}

function ChildLink({ call }: { call: Call }) {
  return call.childRunId ? <Link to={`/runs/${call.childRunId}`}>Open the tool's run</Link> : null;
}

function CalledFacts({ id, call }: { id: string; call: Call | undefined }) {
  if (!call) {
    return (
      <>
        <dt className="full-width">Called</dt>
        <dd className="full-width">
          <code>{id}</code>
        </dd>
      </>
    );
  }
  const error = call.status === 'failed' && call.result?.state === 'failed' ? call.result.error : undefined;
  return (
    <>
      <dt className="full-width">Called</dt>
      <dd className="full-width">
        <code>{call.tool || '(unread)'}</code> <StatusBadge status={call.status} /> <ChildLink call={call} />
        {error && (
          <div className="warn-text">
            {call.childRunId ? 'Failed' : 'Refused'}: {error}
          </div>
        )}
      </dd>
      <dt className="full-width">Inputs</dt>
      <dd className="full-width">
        <VarsTable vars={call.input} empty="None." />
      </dd>
    </>
  );
}

function AnsweredFacts({ index, answered, call }: { index: number; answered: NonNullable<StepRecord['answered']>; call: Call | undefined }) {
  const answer = call?.answers.find((a) => a.stepIndex === index);
  return (
    <>
      <dt className="full-width">Answered</dt>
      <dd className="full-width">
        call <code>{call?.tool || answered.call}</code> {call && <ChildLink call={call} />}
        {answered.error ? (
          <div className="warn-text">Refused: {answered.error}</div>
        ) : (
          answer && (
            <div>
              {answer.option && <code>{answer.option}</code>}
              {answer.text && <ArtifactContent format="markdown" text={answer.text} />}
            </div>
          )
        )}
      </dd>
    </>
  );
}
