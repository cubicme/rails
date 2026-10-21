import {
  AGENT_IDS,
  type Agent,
  type BindableStepField,
  type Driver,
  type StepKind,
  type VariableDef,
} from '../../../shared/types';
import { BINDING_TYPES } from '../../../shared/variables';
import {
  bindableVariables,
  bindingValue,
  chooseFieldValue,
  effectiveAgent,
  extractedVariableName,
  fieldValue,
} from '../flow/bindings';
import type { StepNode, StepNodeData } from '../flow/convert';

interface Props {
  node: StepNode;
  /** The catalog from `GET /agents`; undefined while loading or when it failed. */
  agents: Agent[] | undefined;
  /** The workflow's run variables; a field may bind one of the type it takes. */
  variables: VariableDef[];
  isInitial: boolean;
  onChange: (patch: Partial<StepNodeData>) => void;
  /** Declares a run variable from the field's current value and binds the field to it. */
  onExtract: (field: BindableStepField) => void;
  onSetInitial: () => void;
  onDelete: () => void;
}

export function StepPanel({ node, agents, variables, isInitial, onChange, onExtract, onSetInitial, onDelete }: Props) {
  const { data } = node;
  const choose = (field: BindableStepField, value: string) => onChange(chooseFieldValue(data, field, value, agents ?? []));
  const bindingOptions = (field: BindableStepField) => <BindingOptions field={field} data={data} variables={variables} />;
  const head = (label: string, field: BindableStepField) => (
    <FieldHead label={label} field={field} data={data} variables={variables} onExtract={onExtract} />
  );
  // Model, effort and driver choices follow the agent the step runs by default, which a bound agent takes from its variable.
  const agentId = effectiveAgent(data, variables);
  const agent = agents?.find((a) => a.id === agentId);
  const agentIds = agents ? agents.map((a) => a.id) : AGENT_IDS;
  const unknownModel = data.model !== '' && !agent?.models.some((m) => m.id === data.model);
  const unknownEffort = data.effort !== '' && !agent?.efforts.includes(data.effort);
  const unknownDriver = data.driver !== '' && !agent?.drivers.includes(data.driver);
  const agentName = agent?.label ?? agentId;

  return (
    <aside className="side-panel">
      <h3>Step</h3>
      <label className="field">
        <span>Name</span>
        <input value={data.name} onChange={(e) => onChange({ name: e.target.value })} />
      </label>
      <label className="field">
        <span>Kind</span>
        <select value={data.kind} onChange={(e) => onChange({ kind: e.target.value as StepKind })}>
          <option value="agent">agent</option>
          <option value="script">script</option>
        </select>
      </label>

      {data.kind === 'agent' ? (
        <>
          <label className="field">
            {head('Agent', 'agent')}
            <select value={fieldValue(data, 'agent')} onChange={(e) => choose('agent', e.target.value)}>
              {agentIds.map((id) => (
                <option key={id} value={id}>
                  {agents?.find((a) => a.id === id)?.label ?? id}
                </option>
              ))}
              {!agentIds.includes(data.agent) && (
                <option value={data.agent}>{data.agent} (unknown)</option>
              )}
              {bindingOptions('agent')}
            </select>
            <small className="help">Preferred agent; the allocator may substitute a fallback.</small>
          </label>
          <label className="field">
            {head('Model', 'model')}
            <select value={fieldValue(data, 'model')} disabled={!agents} onChange={(e) => choose('model', e.target.value)}>
              <option value="">default</option>
              {agent?.models.map((m) => (
                <option key={m.id} value={m.id} title={m.id}>
                  {m.label ?? m.id}
                </option>
              ))}
              {unknownModel && <option value={data.model}>{data.model} (not offered by {agentName})</option>}
              {bindingOptions('model')}
            </select>
            <small className="help">
              {agents
                ? `Only for ${agentName}${data.bindings.agent ? `, the default of $${data.bindings.agent}` : ''}; a fallback agent runs its own default model.`
                : 'Waiting for the agent list.'}
            </small>
          </label>
          <label className="field">
            {head('Effort', 'effort')}
            <select value={fieldValue(data, 'effort')} disabled={!agents} onChange={(e) => choose('effort', e.target.value)}>
              <option value="">default</option>
              {agent?.efforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
              {unknownEffort && <option value={data.effort}>{data.effort} (not offered by {agentName})</option>}
              {bindingOptions('effort')}
            </select>
            <small className="help">A fallback agent keeps this effort only when it lists it.</small>
          </label>
          {/* Literal only: a driver is not bindable, so this field has no extract button. */}
          <label className="field">
            <span>Driver</span>
            <select
              value={data.driver}
              disabled={!agents}
              onChange={(e) => onChange({ driver: e.target.value as Driver | '' })}
            >
              <option value="">default{agent ? ` (${agent.defaultDriver})` : ''}</option>
              {agent?.drivers.map((driver) => (
                <option key={driver} value={driver}>
                  {driver}
                </option>
              ))}
              {unknownDriver && <option value={data.driver}>{data.driver} (not offered by {agentName})</option>}
            </select>
            <small className="help">
              interactive runs claude in the step's tmux pane (Artifact tool); batch runs it to completion.
            </small>
          </label>
          <label className="field">
            {head('Dispatch', 'dispatch')}
            <TextSource field="dispatch" data={data} variables={variables} onChoose={choose} />
            <textarea
              rows={12}
              value={data.dispatch}
              disabled={!!data.bindings.dispatch}
              onChange={(e) => onChange({ dispatch: e.target.value })}
              placeholder="Plain-text instructions for the agent."
            />
            <small className="help">
              The prompt also carries the project context, the run request, the previous step, variables (run
              variables included), artifacts and how to report with <code>OUTCOME:</code> and <code>VARS:</code>{' '}
              lines, or how to ask the user with an <code>ASK:</code> line. Setting the <code>cwd</code> var moves
              later steps.
            </small>
          </label>
        </>
      ) : (
        <label className="field">
          {head('Script (bash)', 'script')}
          <TextSource field="script" data={data} variables={variables} onChoose={choose} />
          <textarea
            className="mono"
            rows={14}
            spellCheck={false}
            disabled={!!data.bindings.script}
            value={data.script}
            onChange={(e) => onChange({ script: e.target.value })}
            placeholder={'#!/bin/bash\necho "OUTCOME: ok"'}
          />
          <small className="help">
            Runs in the run's cwd with WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_REQUEST, WF_ARTIFACTS_DIR,
            WF_ARTIFACTS_JSON, WF_VARS_JSON and WF_VAR_&lt;KEY&gt; (run variables included). Files written to WF_ARTIFACTS_DIR become
            artifacts. Output may end with <code>OUTCOME:</code> and <code>VARS:</code> lines; a <code>cwd</code> var
            moves later steps. An <code>ASK:</code> line waits for an answer, after which the script runs again with
            WF_ANSWER, WF_ANSWER_OPTION, WF_REQUEST_TITLE and WF_REQUEST_JSON.
          </small>
        </label>
      )}

      <div className="panel-actions">
        <button type="button" onClick={onSetInitial} disabled={isInitial}>
          {isInitial ? 'Initial step' : 'Set as initial step'}
        </button>
        <button type="button" className="danger" onClick={onDelete}>
          Delete step
        </button>
      </div>
    </aside>
  );
}

/**
 * A field's title with, while the field is literal, a shortcut that declares a run variable from its
 * value and binds the field to it. The variable's type follows the field and its name the step and the field.
 */
function FieldHead({
  label,
  field,
  data,
  variables,
  onExtract,
}: {
  label: string;
  field: BindableStepField;
  data: StepNodeData;
  variables: VariableDef[];
  onExtract: (field: BindableStepField) => void;
}) {
  if (data.bindings[field]) return <span>{label}</span>;
  const name = extractedVariableName(data.name, field, variables);
  return (
    <span className="field-head">
      {label}
      <button
        type="button"
        className="link-button extract"
        title={`Declare the ${BINDING_TYPES[field]} run variable "${name}" with this value and bind this field to it`}
        onClick={() => onExtract(field)}
      >
        Extract to variable
      </button>
    </span>
  );
}

/** The variables a field may bind, as an option group of its select. */
function BindingOptions({ field, data, variables }: { field: BindableStepField; data: StepNodeData; variables: VariableDef[] }) {
  const choices = bindableVariables(field, variables);
  const bound = data.bindings[field];
  const missing = bound && !choices.some((v) => v.name === bound);
  if (choices.length === 0 && !missing) return null;
  return (
    <optgroup label="Run variable">
      {choices.map((v) => (
        <option key={v.name} value={bindingValue(v.name)}>
          ${v.name}
        </option>
      ))}
      {missing && <option value={bindingValue(bound)}>${bound} (not declared as {BINDING_TYPES[field]})</option>}
    </optgroup>
  );
}

/** Whether a text field (dispatch, script) is written here or taken from a string run variable. */
function TextSource({
  field,
  data,
  variables,
  onChoose,
}: {
  field: 'dispatch' | 'script';
  data: StepNodeData;
  variables: VariableDef[];
  onChoose: (field: BindableStepField, value: string) => void;
}) {
  const bound = data.bindings[field];
  if (!bound && bindableVariables(field, variables).length === 0) return null;
  return (
    <>
      <select
        aria-label={`${field} source`}
        value={bound ? fieldValue(data, field) : ''}
        onChange={(e) => onChoose(field, e.target.value || data[field])}
      >
        <option value="">Written here</option>
        <BindingOptions field={field} data={data} variables={variables} />
      </select>
      {bound && (
        <small className="help">
          Bound to run variable <code>{bound}</code>; its value at dispatch is used instead of the text below.
        </small>
      )}
    </>
  );
}
