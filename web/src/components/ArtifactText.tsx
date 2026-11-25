import { useState, type ReactNode } from 'react';
import { decisionBrief } from '../../../shared/decisionBrief';
import { api } from '../api';
import { formatBytes } from '../format';
import { useLoad } from '../hooks/useLoad';
import { ArtifactContent, artifactFormat, type ArtifactFormat } from './ArtifactContent';
import { ErrorBanner } from './ErrorBanner';

/** Artifacts larger than this are shown from their end. */
export const ARTIFACT_TAIL_BYTES = 256 * 1024;

interface Props {
  runId: string;
  name: string;
  /** Size from the run's artifact list, to say when only the tail is shown. */
  bytes?: number;
  /** How to show the text; markdown can also be read raw. Inferred from the filename by default. */
  format?: ArtifactFormat;
  brief?: boolean;
  /** Shown after the name, like who produced the artifact. */
  detail?: ReactNode;
  /** Extra controls at the end of the head, like Close. */
  actions?: ReactNode;
}

/** The text of one run artifact, loaded through the artifact route. */
export function ArtifactText({ runId, name, bytes, format = artifactFormat(name), brief, detail, actions }: Props) {
  const { data, error, loading, reload } = useLoad(
    () => api.artifact(runId, name, ARTIFACT_TAIL_BYTES),
    [runId, name],
  );
  const [raw, setRaw] = useState(false);
  const truncated = bytes !== undefined && bytes > ARTIFACT_TAIL_BYTES;

  return (
    <div className="artifact-text">
      <div className="artifact-text-head">
        <code>{name}</code>
        {detail}
        {truncated && (
          <span className="muted">
            last {formatBytes(ARTIFACT_TAIL_BYTES)} of {formatBytes(bytes ?? 0)}
          </span>
        )}
        <span className="spacer" />
        {format === 'markdown' && (
          <button type="button" className="small" onClick={() => setRaw((cur) => !cur)}>
            {raw ? 'Rendered' : 'Raw'}
          </button>
        )}
        <button type="button" className="small" onClick={reload} disabled={loading}>
          {loading ? 'Loading...' : 'Reload'}
        </button>
        {actions}
      </div>
      <ErrorBanner error={error} />
      {data !== undefined ? (
        <ArtifactContent text={brief && !raw ? decisionBrief(data) : data} format={raw ? 'text' : format} />
      ) : (
        !error && <p className="muted">Loading...</p>
      )}
    </div>
  );
}
