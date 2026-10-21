import { useState } from 'react';
import { RESERVED_VARS, type Artifact, type Request, type StepRecord } from '../../../shared/types';
import { elapsed, formatDateTime } from '../format';
import { ArtifactText } from './ArtifactText';
import { PromptView } from './PromptView';
import { StatusBadge } from './StatusBadge';
import { StepLogView } from './StepLogView';
import { VarsTable } from './VarsTable';

interface Props {
  runId: string;
  record: StepRecord;
  /** The run's requests, for the titles of what a step asked or continues. */
  requests: Request[];
  /** The run's artifacts, for sizes. */
  artifacts: Artifact[];
  onViewArtifact?: (name: string) => void;
  onAttachCommand?: (command: string) => void;
}

type Panel = 'message' | 'prompt' | 'log';

export function HistoryItem({ runId, record, requests, artifacts, onViewArtifact, onAttachCommand }: Props) {
  const [open, setOpen] = useState<Record<Panel, boolean>>({ message: false, prompt: false, log: false });
  const toggle = (panel: Panel) => setOpen((o) => ({ ...o, [panel]: !o[panel] }));
  const isAgent = record.kind === 'agent';
  const substituted = record.agent !== record.preferredAgent;
  const report = record.report;
  const varsOut = report?.vars ?? {};
  const varsOutCount = Object.keys(varsOut).length;
  const ranIn = record.context.vars[RESERVED_VARS.cwd];
  const sizeOf = (name: string) => artifacts.find((a) => a.name === name)?.bytes;
  const titleOf = (id: string) => requests.find((r) => r.id === id)?.title ?? id;
  const asked = record.asked ? requests.find((r) => r.id === record.asked) : undefined;

  return (
    <li className={`history-item status-border-${record.status}`}>
      <div className="history-head">
        <span className="history-index">#{record.index}</span>
        <strong>{record.stepName}</strong>
        <span className={`badge kind-${record.kind}`}>{record.kind}</span>
        <StatusBadge status={record.status} />
        {isAgent && <span className="badge agent">{record.agent}</span>}
        {isAgent && substituted && <span className="muted">preferred {record.preferredAgent}</span>}
        <span className="spacer" />
        {record.messageArtifact && (
          <button type="button" className={`small${open.message ? ' active' : ''}`} onClick={() => toggle('message')}>
            Message
          </button>
        )}
        {isAgent && (
          <button type="button" className={`small${open.prompt ? ' active' : ''}`} onClick={() => toggle('prompt')}>
            Prompt
          </button>
        )}
        <button type="button" className={`small${open.log ? ' active' : ''}`} onClick={() => toggle('log')}>
          {open.log ? 'Hide log' : 'Log'}
        </button>
      </div>
      <dl className="history-facts">
        {isAgent && (
          <>
            <dt>Allocation</dt>
            <dd>{record.allocationReason || '-'}</dd>
            <dt>Model</dt>
            <dd>{record.model ? <code>{record.model}</code> : <span className="muted">default</span>}</dd>
            <dt>Effort</dt>
            <dd>{record.effort ?? <span className="muted">default</span>}</dd>
            <dt>Driver</dt>
            <dd>{record.driver ?? <span className="muted">default</span>}</dd>
          </>
        )}
        {record.continues && (
          <>
            <dt>Continues</dt>
            <dd>
              {titleOf(record.continues.request)}{' '}
              <span className="muted">({record.continues.resumed ? 'resumed' : 'fresh'})</span>
            </dd>
          </>
        )}
        <dt>Exit code</dt>
        <dd>{record.exitCode ?? '-'}</dd>
        {record.asked ? (
          <>
            <dt>Asked</dt>
            <dd>
              {asked?.title ?? record.asked} {asked && <StatusBadge status={asked.status} />}
              {asked?.answer && (
                <span className="muted">
                  {' '}
                  {[asked.answer.option, asked.answer.text.trim()].filter(Boolean).join(': ')}
                </span>
              )}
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
              {record.artifactsOut.map((name) =>
                onViewArtifact ? (
                  <button
                    key={name}
                    type="button"
                    className="link-button artifact-link"
                    title={`Show ${name}`}
                    onClick={() => onViewArtifact(name)}
                  >
                    {name}
                  </button>
                ) : (
                  <code key={name}>{name}</code>
                ),
              )}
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
      {open.message && record.messageArtifact && (
        <div className="history-panel">
          <ArtifactText runId={runId} name={record.messageArtifact} bytes={sizeOf(record.messageArtifact)} />
        </div>
      )}
      {open.prompt && (
        <div className="history-panel">
          <PromptView runId={runId} index={record.index} />
        </div>
      )}
      {open.log && <StepLogView runId={runId} index={record.index} onAttachCommand={onAttachCommand} />}
    </li>
  );
}
