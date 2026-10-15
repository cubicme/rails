import type { OutcomeEdge } from '../flow/convert';

interface Props {
  edge: OutcomeEdge;
  fromName: string;
  toName: string;
  onChange: (outcome: string) => void;
  onDelete: () => void;
}

const PRESETS: { value: string; label: string }[] = [
  { value: '', label: 'empty' },
  { value: '*', label: '*' },
  { value: 'error', label: 'error' },
];

export function EdgePanel({ edge, fromName, toName, onChange, onDelete }: Props) {
  const outcome = edge.data?.outcome ?? '';
  return (
    <aside className="side-panel">
      <h3>Transition</h3>
      <p className="muted">
        {fromName} &rarr; {toName}
      </p>
      <label className="field">
        <span>Outcome</span>
        <input
          value={outcome}
          onChange={(e) => onChange(e.target.value)}
          placeholder="(empty: always taken)"
        />
      </label>
      <div className="preset-row">
        <span className="muted">Reserved:</span>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            className={`small${outcome === p.value ? ' active' : ''}`}
            onClick={() => onChange(p.value)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <dl className="help-list">
        <dt>any label</dt>
        <dd>
          Taken when the step reports <code>OUTCOME: &lt;label&gt;</code> (case-insensitive).
        </dd>
        <dt>empty</dt>
        <dd>Only valid when this is the step's single outgoing edge; always taken.</dd>
        <dt>*</dt>
        <dd>Fallback: taken when the reported outcome matches no other edge.</dd>
        <dt>error</dt>
        <dd>Taken when the agent or script exits non-zero.</dd>
      </dl>
      <div className="panel-actions">
        <button type="button" className="danger" onClick={onDelete}>
          Delete transition
        </button>
      </div>
    </aside>
  );
}
