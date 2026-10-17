import type { Artifact } from '../../../shared/types';
import { formatBytes, formatDateTime } from '../format';

interface Props {
  artifacts: Artifact[];
  selected?: string;
  onSelect: (name: string) => void;
}

/** The run's registered artifacts with the step that produced each. */
export function ArtifactsTable({ artifacts, selected, onSelect }: Props) {
  if (artifacts.length === 0) return <p className="muted">No artifacts yet.</p>;
  return (
    <table className="vars-table artifacts-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Produced by</th>
          <th>Size</th>
        </tr>
      </thead>
      <tbody>
        {artifacts.map((a) => (
          <tr key={a.name} className={a.name === selected ? 'row-active' : undefined}>
            <th>
              <button
                type="button"
                className="link-button artifact-link"
                title={`Show ${a.name}`}
                onClick={() => onSelect(a.name)}
              >
                {a.name}
              </button>
            </th>
            <td title={formatDateTime(a.createdAt)}>
              <span className="muted">#{a.producedBy.stepIndex}</span> {a.producedBy.stepName}
            </td>
            <td className="nowrap">{formatBytes(a.bytes)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
