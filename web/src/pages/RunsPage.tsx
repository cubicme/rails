import { useMemo } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { AvailabilityPanel } from '../components/AvailabilityPanel';
import { ErrorBanner } from '../components/ErrorBanner';
import { RunsTable } from '../components/RunsTable';
import { StartRunForm } from '../components/StartRunForm';
import { dispatchedContextId } from '../dispatch';
import { useAvailability } from '../hooks/useAvailability';
import { useCatalog } from '../hooks/useCatalog';
import { usePoll } from '../hooks/usePoll';
import { rerunOf, rerunPath } from '../rerun';

export default function RunsPage() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const location = useLocation();
  const rerun = rerunOf(search);
  const { data, error } = usePoll(api.listRuns, 3000, []);
  const usage = useAvailability();
  const { catalog } = useCatalog();
  const runs = useMemo(
    () => [...(data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [data],
  );

  return (
    <div className="page">
      <h1>Runs</h1>
      <div className="two-col runs-layout">
        <section>
          <AvailabilityPanel
            availability={usage.availability}
            catalog={catalog}
            error={usage.error}
            onRefresh={usage.refresh}
          />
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
        </aside>
      </div>
    </div>
  );
}
