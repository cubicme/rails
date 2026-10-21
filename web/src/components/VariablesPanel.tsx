import { VARIABLE_TYPES, type Agent, type Step, type VariableDef, type VariableType } from '../../../shared/types';
import { newVariable } from '../flow/bindings';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  variables: VariableDef[];
  /** The catalog from `GET /agents`; undefined while loading or when it failed. */
  agents: Agent[] | undefined;
  /** The workflow's steps, so default choices fit the steps that bind each variable. */
  steps: Step[];
  onChange: (variables: VariableDef[]) => void;
  /** A variable was renamed; steps bound to `from` should follow. */
  onRename: (from: string, to: string) => void;
}

/** Declares the workflow's run variables: what a run exposes and the defaults it starts with. */
export function VariablesPanel({ variables, agents, steps, onChange, onRename }: Props) {
  const update = (index: number, patch: Partial<VariableDef>) =>
    onChange(variables.map((v, i) => (i === index ? { ...v, ...patch } : v)));
  const remove = (index: number) => onChange(variables.filter((_, i) => i !== index));

  return (
    <aside className="side-panel">
      <h3>Run variables</h3>
      <p className="muted">
        Inputs a run of this workflow exposes. The start form asks for each one, prefilled with its default. Steps
        see them under <code># Variables</code> and as <code>WF_VAR_&lt;NAME&gt;</code>, and a step field can be bound
        to one in the step panel.
      </p>
      {variables.map((variable, index) => (
        <fieldset key={index} className="variable-row">
          <label className="field">
            <span>Name</span>
            <input
              className="mono"
              value={variable.name}
              onChange={(e) => {
                const name = e.target.value;
                update(index, { name });
                if (variable.name && name) onRename(variable.name, name);
              }}
            />
          </label>
          <label className="field">
            <span>Type</span>
            <select
              value={variable.type}
              // The old default rarely fits the new type, so it goes back to empty.
              onChange={(e) => update(index, { type: e.target.value as VariableType, default: '' })}
            >
              {VARIABLE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Default</span>
            <VariableValueInput
              variable={variable}
              value={variable.default}
              agents={agents}
              steps={steps}
              onChange={(value) => update(index, { default: value })}
            />
          </label>
          <label className="field">
            <span>Description</span>
            <input
              value={variable.description ?? ''}
              placeholder="Shown in the start form"
              onChange={(e) => update(index, { description: e.target.value || undefined })}
            />
          </label>
          <div className="panel-actions">
            <button type="button" className="small danger" onClick={() => remove(index)}>
              Remove
            </button>
          </div>
        </fieldset>
      ))}
      <div className="panel-actions">
        <button type="button" onClick={() => onChange([...variables, newVariable(variables)])}>
          Add variable
        </button>
      </div>
      <p className="muted">
        Select a step or a transition to edit it. Drag from a step's right handle to another step's left handle to add
        a transition. Backspace or Delete removes the selection.
      </p>
    </aside>
  );
}
