import { useMemo } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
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
  const location = useLocation();
  const rerun = rerunOf(search);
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
          {/* Each Re-run click is a new location (key), even for the same run: the form fills again. */}
          <StartRunForm
            dispatchedContextId={dispatchedContextId(search)}
            rerunOf={rerun}
            rerunKey={rerun ? location.key : undefined}
          />
          <AgentUsageLine />
        </aside>
      </div>
    </div>
  );
}
