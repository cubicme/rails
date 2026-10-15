import { RESERVED_VARS, type Vars } from '../../../shared/types';

export function VarsTable({ vars, empty = 'No variables.' }: { vars: Vars | undefined; empty?: string }) {
  const entries = Object.entries(vars ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table className="vars-table">
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th>
              {key}
              {key === RESERVED_VARS.cwd && (
                <span className="badge reserved" title="Later steps run in this directory">
                  reserved
                </span>
              )}
            </th>
            <td>
              <pre className="inline-pre">{value}</pre>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
