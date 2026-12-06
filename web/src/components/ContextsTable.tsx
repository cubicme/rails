import type { Context } from '../../../shared/types';
import { formatDateTime } from '../format';
import { OpenableRow } from './OpenableRow';

interface Props {
  contexts: Context[];
  /** The context in the edit form, if any. */
  editingId: string | null;
  onEdit: (context: Context) => void;
  onDelete: (context: Context) => void;
  /** Start a run with the context. */
  onDispatch: (context: Context) => void;
}

/**
 * The contexts, one row each; a click on a row, or on its name from the keyboard, opens the context
 * in the edit form. Dispatch starts a run with the row's context.
 */
export function ContextsTable({ contexts, editingId, onEdit, onDelete, onDispatch }: Props) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Working directory</th>
          <th>Text</th>
          <th>Updated</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {contexts.map((ctx) => (
          <OpenableRow key={ctx.id} active={ctx.id === editingId} onOpen={() => onEdit(ctx)}>
            <td>
              <button type="button" className="link-button" onClick={() => onEdit(ctx)}>
                {ctx.name}
              </button>
              {ctx.personal && (
                <span className="badge flag" title="Runs use only personal accounts">
                  personal
                </span>
              )}
            </td>
            <td>
              <code>{ctx.cwd}</code>
            </td>
            <td className="truncate" title={ctx.text}>
              {ctx.text}
            </td>
            <td className="nowrap">{formatDateTime(ctx.updatedAt)}</td>
            <td className="actions">
              <button type="button" className="small" title="Start a run with this context" onClick={() => onDispatch(ctx)}>
                Dispatch
              </button>
              <button type="button" className="small danger" onClick={() => onDelete(ctx)}>
                Delete
              </button>
            </td>
          </OpenableRow>
        ))}
      </tbody>
    </table>
  );
}
