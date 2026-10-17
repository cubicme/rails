import { api } from '../api';
import { formatBytes } from '../format';
import { useLoad } from '../hooks/useLoad';
import { ErrorBanner } from './ErrorBanner';

/** Artifacts larger than this are shown from their end. */
export const ARTIFACT_TAIL_BYTES = 256 * 1024;

interface Props {
  runId: string;
  name: string;
  /** Size from the run's artifact list, to say when only the tail is shown. */
  bytes?: number;
}

/** The text of one run artifact, loaded through the artifact route. */
export function ArtifactText({ runId, name, bytes }: Props) {
  const { data, error, loading, reload } = useLoad(
    () => api.artifact(runId, name, ARTIFACT_TAIL_BYTES),
    [runId, name],
  );
  const truncated = bytes !== undefined && bytes > ARTIFACT_TAIL_BYTES;

  return (
    <div className="artifact-text">
      <div className="artifact-text-head">
        <code>{name}</code>
        {truncated && (
          <span className="muted">
            last {formatBytes(ARTIFACT_TAIL_BYTES)} of {formatBytes(bytes ?? 0)}
          </span>
        )}
        <span className="spacer" />
        <button type="button" className="small" onClick={reload} disabled={loading}>
          {loading ? 'Loading...' : 'Reload'}
        </button>
      </div>
      <ErrorBanner error={error} />
      {data !== undefined ? (
        <pre className="message">{data || '(empty)'}</pre>
      ) : (
        !error && <p className="muted">Loading...</p>
      )}
    </div>
  );
}
