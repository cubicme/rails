import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import { api, errorMessage } from '../api';
import { AgentUsageLine } from '../components/AgentUsageLine';
import { ErrorBanner } from '../components/ErrorBanner';
import { RunsTable } from '../components/RunsTable';
import { StartRunForm } from '../components/StartRunForm';
import { dispatchedContextId } from '../dispatch';
import { usePoll } from '../hooks/usePoll';
import { rerunInput } from '../rerun';

export default function RunsPage() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const { data, error } = usePoll(api.listRuns, 3000, []);
  const runs = useMemo(
    () => [...(data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [data],
  );
  const [rerunning, setRerunning] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const rerun = async (summary: RunSummary) => {
    setRerunning(summary.id);
    setActionError(undefined);
    try {
      const run = await api.getRun(summary.id);
      const workflow = await api.getWorkflow(run.workflowId);
      const started = await api.startRun(rerunInput(run, workflow));
      navigate(`/runs/${started.id}`);
    } catch (err) {
      setActionError(errorMessage(err));
      setRerunning(undefined);
    }
  };

  return (
    <div className="page">
      <h1>Runs</h1>
      <div className="two-col runs-layout">
        <section>
          <ErrorBanner error={error} />
          <ErrorBanner error={actionError} onDismiss={() => setActionError(undefined)} />
          {!data ? (
            <p className="muted">Loading...</p>
          ) : runs.length === 0 ? (
            <p className="muted">No runs yet.</p>
          ) : (
            <RunsTable
              runs={runs}
              onOpen={(run) => navigate(`/runs/${run.id}`)}
              onRerun={rerun}
              rerunning={rerunning}
            />
          )}
        </section>
        <aside>
          <StartRunForm dispatchedContextId={dispatchedContextId(search)} />
          <AgentUsageLine />
        </aside>
      </div>
    </div>
  );
}
