import type { Catalog } from '../../../shared/broker';
import type { Tool, VariableDef, Workflow } from '../../../shared/types';
import { toolProblems } from '../../../shared/validate';
import { VariableValueInput } from './VariableValueInput';

interface Props {
  tools: Tool[];
  workflows: Workflow[] | undefined;
  catalog: Catalog | undefined;
  onChange: (tools: Tool[]) => void;
}

export function ToolsEditor({ tools, workflows, catalog, onChange }: Props) {
  const update = (index: number, patch: Partial<Tool>) => onChange(tools.map((t, i) => (i === index ? { ...t, ...patch } : t)));
  const problems = workflows ? toolProblems(tools, workflows) : [];

  return (
    <div className="field tools-editor">
      <span>Tools</span>
      <small className="help">
        Workflows a step of this context's runs may call by name. A call starts a run of the workflow, and the step
        continues with its result.
      </small>
      {tools.map((tool, index) => (
        <ToolRow
          key={index}
          index={index}
          tool={tool}
          workflows={workflows}
          catalog={catalog}
          onChange={(patch) => update(index, patch)}
          onRemove={() => onChange(tools.filter((_, i) => i !== index))}
        />
      ))}
      {problems.length > 0 && (
        <ul className="tool-problems warn-text">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <div className="panel-actions">
        <button type="button" onClick={() => onChange([...tools, { name: '', workflowId: '', fixed: {} }])}>
          Add tool
        </button>
      </div>
    </div>
  );
}

interface RowProps {
  index: number;
  tool: Tool;
  workflows: Workflow[] | undefined;
  catalog: Catalog | undefined;
  onChange: (patch: Partial<Tool>) => void;
  onRemove: () => void;
}

function ToolRow({ index, tool, workflows, catalog, onChange, onRemove }: RowProps) {
  const workflow = workflows?.find((w) => w.id === tool.workflowId);
  const setFixed = (name: string, value: string | undefined) => {
    if (value !== undefined) return onChange({ fixed: { ...tool.fixed, [name]: value } });
    const fixed = { ...tool.fixed };
    delete fixed[name];
    onChange({ fixed });
  };

  return (
    <fieldset className="variable-row tool-row">
      <label className="field">
        <span>Name</span>
        <input value={tool.name} placeholder="run app" onChange={(e) => onChange({ name: e.target.value })} />
      </label>
      <label className="field">
        <span>Workflow</span>
        <select value={tool.workflowId} disabled={!workflows} onChange={(e) => onChange({ workflowId: e.target.value, fixed: {} })}>
          {!workflow && <option value={tool.workflowId}>{unmatchedLabel(tool.workflowId, workflows)}</option>}
          {workflows?.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </label>
      {workflow && workflow.variables.length === 0 && <small className="help">This workflow has no inputs.</small>}
      {workflow?.variables.map((variable) => (
        <ToolInput
          key={variable.name}
          id={`tool-${index}-${variable.name}`}
          variable={variable}
          value={Object.hasOwn(tool.fixed, variable.name) ? tool.fixed[variable.name] : undefined}
          workflow={workflow}
          catalog={catalog}
          onChange={(value) => setFixed(variable.name, value)}
        />
      ))}
      {workflow &&
        Object.keys(tool.fixed)
          .filter((name) => !workflow.variables.some((v) => v.name === name))
          .map((name) => <StaleInput key={name} name={name} value={tool.fixed[name]} onClear={() => setFixed(name, undefined)} />)}
      <div className="panel-actions">
        <button type="button" className="small danger" onClick={onRemove}>
          Remove
        </button>
      </div>
    </fieldset>
  );
}

function unmatchedLabel(workflowId: string, workflows: Workflow[] | undefined): string {
  if (!workflowId) return 'Choose a workflow';
  return workflows ? `${workflowId} (not found)` : 'Loading...';
}

function StaleInput({ name, value, onClear }: { name: string; value: string; onClear: () => void }) {
  return (
    <div className="tool-input">
      <div className="tool-input-head">
        <code>{name}</code>
        <label className="inline-check">
          <input type="checkbox" checked onChange={onClear} />
          Fixed
        </label>
      </div>
      <small className="warn-text">
        Fixed to "{value}", but the workflow no longer has this input. Untick Fixed to drop it.
      </small>
    </div>
  );
}

interface InputProps {
  id: string;
  variable: VariableDef;
  value: string | undefined;
  workflow: Workflow;
  catalog: Catalog | undefined;
  onChange: (value: string | undefined) => void;
}

function ToolInput({ id, variable, value, workflow, catalog, onChange }: InputProps) {
  const fixed = value !== undefined;
  return (
    <div className="tool-input">
      <div className="tool-input-head">
        <label htmlFor={id}>
          <code>{variable.name}</code>
        </label>
        <label className="inline-check">
          <input type="checkbox" checked={fixed} onChange={(e) => onChange(e.target.checked ? variable.default : undefined)} />
          Fixed
        </label>
      </div>
      {fixed ? (
        <VariableValueInput id={id} variable={variable} value={value} catalog={catalog} steps={workflow.steps} onChange={onChange} />
      ) : (
        <small className="muted">left to the caller</small>
      )}
      {variable.description && <small className="help">{variable.description}</small>}
    </div>
  );
}
