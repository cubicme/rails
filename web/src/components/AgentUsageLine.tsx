import { useEffect, useState } from 'react';
import type { AgentUsageResponse } from '../../../shared/api';
import { api } from '../api';

/** Weekly agent quota usage. Silent when the endpoint fails; it is informational only. */
export function AgentUsageLine() {
  const [usage, setUsage] = useState<AgentUsageResponse>();

  useEffect(() => {
    api.agentUsage().then(setUsage, () => setUsage(undefined));
  }, []);

  if (!usage) return null;
  const entries = Object.entries(usage);
  if (entries.length === 0) return null;
  return (
    <p className="muted usage-line">
      Agent usage, week of {entries[0][1].weekStart}:{' '}
      {entries.map(([agent, u], i) => (
        <span key={agent}>
          {i > 0 && ', '}
          {agent} {u.used}/{u.quota}
        </span>
      ))}
    </p>
  );
}
