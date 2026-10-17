import { RESERVED_VARS, type Vars } from '../../../shared/types';
import { sortVars } from '../format';

/** Variables by key, with the reserved `cwd` first and labelled as the working directory. */
export function VarsTable({ vars, empty = 'No variables.' }: { vars: Vars | undefined; empty?: string }) {
  const entries = sortVars(vars ?? {});
  if (entries.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table className="vars-table">
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th>
              {key}
              {key === RESERVED_VARS.cwd && (
                <span className="badge reserved" title="Reserved: the next step runs in this directory">
                  working directory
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
