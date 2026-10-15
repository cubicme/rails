import type { RunStatus, StepStatus } from '../../../shared/types';

export function StatusBadge({ status }: { status: RunStatus | StepStatus }) {
  return <span className={`badge status-${status}`}>{status}</span>;
}
