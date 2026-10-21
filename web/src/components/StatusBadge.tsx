import type { RequestStatus, RunStatus, StepStatus } from '../../../shared/types';

export function StatusBadge({ status }: { status: RunStatus | StepStatus | RequestStatus }) {
  return <span className={`badge status-${status}`}>{status}</span>;
}
