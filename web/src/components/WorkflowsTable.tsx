import { Link } from 'react-router-dom';
import type { Workflow } from '../../../shared/types';
import { formatDateTime } from '../format';
import { OpenableRow } from './OpenableRow';

interface Props {
  workflows: Workflow[];
  onOpen: (workflow: Workflow) => void;
  onDuplicate: (workflow: Workflow) => void;
  onDelete: (workflow: Workflow) => void;
}

/** The workflows, one row each; a click on a row opens the workflow in the editor. */
export function WorkflowsTable({ workflows, onOpen, onDuplicate, onDelete }: Props) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Version</th>
          <th>Steps</th>
          <th>Updated</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {workflows.map((wf) => (
          <OpenableRow key={wf.id} onOpen={() => onOpen(wf)}>
            <td>
              <Link to={`/workflows/${wf.id}`}>{wf.name}</Link>
              {wf.steps.length > 0 && !wf.initialStepId && (
                <span className="badge warn" title="Runs cannot start without an initial step">
                  no initial step
                </span>
              )}
            </td>
            <td>v{wf.version}</td>
            <td>{wf.steps.length}</td>
            <td className="nowrap">{formatDateTime(wf.updatedAt)}</td>
            <td className="actions">
              <button type="button" className="small" title="Create a copy and open it" onClick={() => onDuplicate(wf)}>
                Duplicate
              </button>
              <button type="button" className="small danger" onClick={() => onDelete(wf)}>
                Delete
              </button>
            </td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}
