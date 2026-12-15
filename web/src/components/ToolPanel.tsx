import type { OutputDef, Workflow } from '../../../shared/types';

export type ToolSide = Required<Pick<Workflow, 'description' | 'outputs' | 'release'>>;

export function toolSideOf(workflow: Workflow | null): ToolSide {
  return {
    description: workflow?.description ?? '',
    outputs: workflow?.outputs ?? [],
    release: workflow?.release ?? '',
  };
}

interface Props {
  value: ToolSide;
  onChange: (value: ToolSide) => void;
}

export function ToolPanel({ value, onChange }: Props) {
  const { description, outputs, release } = value;
  const setOutputs = (next: OutputDef[]) => onChange({ ...value, outputs: next });
  const updateOutput = (index: number, patch: Partial<OutputDef>) =>
    setOutputs(outputs.map((o, i) => (i === index ? { ...o, ...patch } : o)));

  return (
    <aside className="side-panel tool-panel">
      <h3>Used as a tool</h3>
      <p className="muted">
        What a step sees when its context offers this workflow as a tool. The step sets the run variables as the
        tool's inputs, except the ones the context fixes.
      </p>
      <label className="field">
        <span>Description</span>
        <textarea
          rows={4}
          value={description}
          placeholder="What it does, when to use it, and when not to."
          onChange={(e) => onChange({ ...value, description: e.target.value })}
        />
      </label>
      <div className="field">
        <span>Outputs</span>
        <small className="help">
          Variables a run of it returns to the step that called it, read when the run ends or asks its caller.
        </small>
        {outputs.map((output, index) => (
          <fieldset key={index} className="variable-row output-row">
            <label className="field">
              <span>Name</span>
              <input className="mono" value={output.name} onChange={(e) => updateOutput(index, { name: e.target.value })} />
            </label>
            <label className="field">
              <span>Description</span>
              <input
                value={output.description ?? ''}
                placeholder="Shown to the step that calls"
                onChange={(e) => updateOutput(index, { description: e.target.value || undefined })}
              />
            </label>
            <div className="panel-actions">
              <button type="button" className="small danger" onClick={() => setOutputs(outputs.filter((_, i) => i !== index))}>
                Remove
              </button>
            </div>
          </fieldset>
        ))}
        <div className="panel-actions">
          <button type="button" onClick={() => setOutputs([...outputs, { name: '' }])}>
            Add output
          </button>
        </div>
      </div>
      <label className="field">
        <span>Release answer</span>
        <input value={release} onChange={(e) => onChange({ ...value, release: e.target.value })} />
        <small className="help">
          The answer a run of it that waits for its caller gets when the calling run ends. Blank: that run is cancelled
          instead.
        </small>
      </label>
    </aside>
  );
}
