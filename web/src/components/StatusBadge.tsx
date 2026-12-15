import type { CallStatus, RequestStatus, RunStatus, StepStatus } from '../../../shared/types';

export function StatusBadge({ status }: { status: RunStatus | StepStatus | RequestStatus | CallStatus }) {
  return <span className={`badge status-${status}`}>{status}</span>;
}
