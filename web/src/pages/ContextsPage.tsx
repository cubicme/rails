import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ContextInput } from '../../../shared/api';
import type { Context, Workflow } from '../../../shared/types';
import { api, errorMessage } from '../api';
import { ContextsTable } from '../components/ContextsTable';
import { ErrorBanner } from '../components/ErrorBanner';
import { ToolsEditor } from '../components/ToolsEditor';
import { dispatchPath } from '../dispatch';
import { useCatalog } from '../hooks/useCatalog';
import { PageSidebar } from '../layout/PageSidebar';

const EMPTY: Required<ContextInput> = { name: '', cwd: '', text: '', personal: false, tools: [] };

export default function ContextsPage() {
  const navigate = useNavigate();
  const [contexts, setContexts] = useState<Context[]>();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<Required<ContextInput>>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [workflows, setWorkflows] = useState<Workflow[]>();
  const { catalog } = useCatalog();

  const reload = () =>
    api
      .listContexts()
      .then((list) => setContexts([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch((err) => setError(errorMessage(err)));

  useEffect(() => {
    void reload();
    api
      .listWorkflows()
      .then((list) => setWorkflows([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch((err) => setError(`Could not read the workflows for the tools: ${errorMessage(err)}`));
  }, []);

  const startEdit = (ctx: Context) => {
    setEditingId(ctx.id);
    setForm({ name: ctx.name, cwd: ctx.cwd, text: ctx.text, personal: ctx.personal === true, tools: ctx.tools ?? [] });
  };

  const resetForm = () => {
    setEditingId(null);
    setForm(EMPTY);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const input: ContextInput = { name: form.name.trim(), cwd: form.cwd.trim(), text: form.text, personal: form.personal, ...(form.tools.length > 0 && { tools: form.tools }) };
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
      {!contexts ? (
        <p className="muted">Loading...</p>
      ) : contexts.length === 0 ? (
        <p className="muted">No contexts yet. Create one with the form.</p>
      ) : (
        <ContextsTable
          contexts={contexts}
          editingId={editingId}
          onEdit={startEdit}
          onDelete={remove}
          onDispatch={(ctx) => navigate(dispatchPath(ctx.id))}
        />
      )}

      <PageSidebar>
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
          <label className="field check">
            <span>
              <input type="checkbox" checked={form.personal} onChange={(e) => setForm({ ...form, personal: e.target.checked })} />
              Personal
            </span>
            <small className="help">Runs in this context use only personal accounts, never a work account.</small>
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
          <ToolsEditor tools={form.tools} workflows={workflows} catalog={catalog} onChange={(tools) => setForm({ ...form, tools })} />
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
      </PageSidebar>
    </div>
  );
}
