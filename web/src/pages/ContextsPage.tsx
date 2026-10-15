import { useEffect, useState, type FormEvent } from 'react';
import type { ContextInput } from '../../../shared/api';
import type { Context } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { formatDateTime } from '../format';

const EMPTY: ContextInput = { name: '', cwd: '', text: '' };

export default function ContextsPage() {
  const [contexts, setContexts] = useState<Context[]>();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ContextInput>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const reload = () =>
    api
      .listContexts()
      .then((list) => setContexts([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch((err) => setError(errorMessage(err)));

  useEffect(() => {
    void reload();
  }, []);

  const startEdit = (ctx: Context) => {
    setEditingId(ctx.id);
    setForm({ name: ctx.name, cwd: ctx.cwd, text: ctx.text });
  };

  const resetForm = () => {
    setEditingId(null);
    setForm(EMPTY);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const input: ContextInput = { name: form.name.trim(), cwd: form.cwd.trim(), text: form.text };
    if (!input.name || !input.cwd) {
      setError('Name and working directory are required.');
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      if (editingId) await api.updateContext(editingId, input);
      else await api.createContext(input);
      resetForm();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (ctx: Context) => {
    if (!window.confirm(`Delete context "${ctx.name}"?`)) return;
    setError(undefined);
    try {
      await api.deleteContext(ctx.id);
      if (editingId === ctx.id) resetForm();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="page">
      <h1>Contexts</h1>
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      <div className="two-col">
        <section>
          {!contexts ? (
            <p className="muted">Loading...</p>
          ) : contexts.length === 0 ? (
            <p className="muted">No contexts yet. Create one with the form.</p>
          ) : (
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
                  <tr key={ctx.id} className={ctx.id === editingId ? 'row-active' : undefined}>
                    <td>{ctx.name}</td>
                    <td>
                      <code>{ctx.cwd}</code>
                    </td>
                    <td className="truncate" title={ctx.text}>
                      {ctx.text}
                    </td>
                    <td className="nowrap">{formatDateTime(ctx.updatedAt)}</td>
                    <td className="actions">
                      <button type="button" className="small" onClick={() => startEdit(ctx)}>
                        Edit
                      </button>
                      <button type="button" className="small danger" onClick={() => remove(ctx)}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <form className="card form" onSubmit={submit}>
          <h3>{editingId ? 'Edit context' : 'New context'}</h3>
          <label className="field">
            <span>Name</span>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="field">
            <span>Working directory</span>
            <input
              className="mono"
              value={form.cwd}
              placeholder="/absolute/path/to/repo"
              onChange={(e) => setForm({ ...form, cwd: e.target.value })}
            />
          </label>
          <label className="field">
            <span>Text</span>
            <textarea
              rows={12}
              value={form.text}
              placeholder="What every agent should know about this project."
              onChange={(e) => setForm({ ...form, text: e.target.value })}
            />
            <small className="help">Prepended to every step prompt of runs using this context.</small>
          </label>
          <div className="panel-actions">
            <button type="submit" className="primary" disabled={saving}>
              {editingId ? 'Save changes' : 'Create context'}
            </button>
            {editingId && (
              <button type="button" onClick={resetForm}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
