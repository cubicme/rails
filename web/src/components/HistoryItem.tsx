import { useState } from 'react';
import type { StepRecord } from '../../../shared/types';
import { elapsed, formatDateTime, modelSettingsLabel } from '../format';
import { StatusBadge } from './StatusBadge';
import { StepLogView } from './StepLogView';
import { VarsTable } from './VarsTable';

interface Props {
  runId: string;
  record: StepRecord;
  onAttachCommand?: (command: string) => void;
}

export function HistoryItem({ runId, record, onAttachCommand }: Props) {
  const [showLog, setShowLog] = useState(false);
  const substituted = record.agent !== record.preferredAgent;
  const hasVarsOut = record.varsOut && Object.keys(record.varsOut).length > 0;

  return (
    <li className={`history-item status-border-${record.status}`}>
      <div className="history-head">
        <span className="history-index">#{record.index}</span>
        <strong>{record.stepName}</strong>
        <StatusBadge status={record.status} />
        <span className="badge agent">{record.agent}</span>
        {substituted && <span className="muted">preferred {record.preferredAgent}</span>}
        <span className="spacer" />
        <button type="button" className="small" onClick={() => setShowLog((v) => !v)}>
          {showLog ? 'Hide log' : 'Log'}
        </button>
      </div>
      <dl className="history-facts">
        <dt>Allocation</dt>
        <dd>{record.allocationReason || '-'}</dd>
        <dt>Model</dt>
        <dd>{modelSettingsLabel(record) ?? 'default'}</dd>
        <dt>Exit code</dt>
        <dd>{record.exitCode ?? '-'}</dd>
        <dt>Outcome</dt>
        <dd>{record.outcome ? <code>{record.outcome}</code> : '-'}</dd>
        <dt>Duration</dt>
        <dd title={`${formatDateTime(record.startedAt)} - ${formatDateTime(record.finishedAt)}`}>
          {elapsed(record.startedAt, record.finishedAt)}
          {!record.finishedAt && ' (running)'}
        </dd>
      </dl>
      {record.error && <div className="error-banner">{record.error}</div>}
      {record.lastMessage !== undefined && (
        <details>
          <summary>Last message</summary>
          <pre className="message">{record.lastMessage || '(empty)'}</pre>
        </details>
      )}
      {hasVarsOut && (
        <details>
          <summary>Vars out ({Object.keys(record.varsOut ?? {}).length})</summary>
          <VarsTable vars={record.varsOut} />
        </details>
      )}
      {showLog && <StepLogView runId={runId} index={record.index} onAttachCommand={onAttachCommand} />}
    </li>
  );
}
