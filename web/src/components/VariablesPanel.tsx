import { useState } from 'react';
import type { Catalog } from '../../../shared/broker';
import { VARIABLE_TYPES, type Step, type VariableDef, type VariableType } from '../../../shared/types';
import { newVariable } from '../flow/bindings';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  variables: VariableDef[];
  /** The broker's catalog; undefined while loading or when it failed. */
  catalog: Catalog | undefined;
  /** The workflow's steps, so default choices fit the steps that bind each variable. */
  steps: Step[];
  onChange: (variables: VariableDef[]) => void;
  /** Renames variable `index` and the bindings to it; returns why the name was refused, if it was. */
  onRename: (index: number, name: string) => string | undefined;
}

/** Declares the workflow's run variables: what a run exposes and the defaults it starts with. */
export function VariablesPanel({ variables, catalog, steps, onChange, onRename }: Props) {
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
          {/* Keyed by name: a renamed or removed variable starts its row's draft afresh. */}
          <VariableNameField key={variable.name} name={variable.name} onRename={(name) => onRename(index, name)} />
          <label className="field">
            <span>Type</span>
            <select
              value={variable.type}
              // The old default rarely fits the new type, so it goes back to empty.
              onChange={(e) => {
                const type = e.target.value as VariableType;
                // Only an enum has options; another type drops them. A boolean is never empty.
                update(index, { type, default: type === 'boolean' ? 'false' : '', options: type === 'enum' ? [] : undefined });
              }}
            >
              {VARIABLE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          {variable.type === 'enum' && (
            <label className="field">
              <span>Options</span>
              <textarea
                className="mono"
                rows={Math.max(2, (variable.options ?? []).length + 1)}
                placeholder="One option on each line"
                value={(variable.options ?? []).join('\n')}
                onChange={(e) => update(index, enumOptionsPatch(variable, e.target.value))}
                // Typing keeps blank lines so a new line can be started; leaving the field removes them.
                onBlur={() => update(index, { options: (variable.options ?? []).map((o) => o.trim()).filter(Boolean) })}
              />
            </label>
          )}
          <label className="field">
            <span>Default</span>
            <VariableValueInput
              variable={variable}
              value={variable.default}
              catalog={catalog}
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

/**
 * The options as typed, one on each line, and a default that is still one of them: the first option
 * when the old default is gone, so a new enum starts with a valid default.
 */
export function enumOptionsPatch(variable: VariableDef, text: string): Partial<VariableDef> {
  const options = text.split('\n');
  const usable = options.map((o) => o.trim()).filter(Boolean);
  return { options, default: usable.includes(variable.default) ? variable.default : (usable[0] ?? '') };
}

/**
 * The name is edited as a draft and renamed once, on Enter or leaving the field, so the names it
 * passes through while typing never take over another variable's bindings. Escape or a refused
 * name puts the saved name back.
 */
function VariableNameField({ name, onRename }: { name: string; onRename: (name: string) => string | undefined }) {
  const [draft, setDraft] = useState(name);
  const [problem, setProblem] = useState<string>();
  const commit = () => {
    const refused = onRename(draft);
    setProblem(refused);
    if (refused) setDraft(name);
  };
  return (
    <label className="field">
      <span>Name</span>
      <input
        className="mono"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setDraft(name);
            setProblem(undefined);
          }
        }}
      />
      {problem && <small className="help warn-text">{problem}</small>}
    </label>
  );
}
