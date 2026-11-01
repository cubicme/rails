import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { AgentUsageLine } from '../components/AgentUsageLine';
import { ErrorBanner } from '../components/ErrorBanner';
import { RunsTable } from '../components/RunsTable';
import { StartRunForm } from '../components/StartRunForm';
import { dispatchedContextId } from '../dispatch';
import { usePoll } from '../hooks/usePoll';
import { rerunOf, rerunPath } from '../rerun';

export default function RunsPage() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const { data, error } = usePoll(api.listRuns, 3000, []);
  const runs = useMemo(
    () => [...(data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [data],
  );

  return (
    <div className="page">
      <h1>Runs</h1>
      <div className="two-col runs-layout">
        <section>
          <ErrorBanner error={error} />
          {!data ? (
            <p className="muted">Loading...</p>
          ) : runs.length === 0 ? (
            <p className="muted">No runs yet.</p>
          ) : (
            <RunsTable
              runs={runs}
              onOpen={(run) => navigate(`/runs/${run.id}`)}
              onRerun={(run) => navigate(rerunPath(run.id))}
            />
          )}
        </section>
        <aside>
          <StartRunForm dispatchedContextId={dispatchedContextId(search)} rerunOf={rerunOf(search)} />
          <AgentUsageLine />
        </aside>
      </div>
    </div>
  );
}
