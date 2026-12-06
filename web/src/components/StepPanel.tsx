import type { Catalog } from '../../../shared/broker';
import { STEP_KINDS } from '../../../shared/types';
import type { BindableStepField, StepKind, VariableDef } from '../../../shared/types';
import { fittingHarnesses } from '../../../shared/validate';
import { BINDING_TYPES, isGateway, providerLabel } from '../../../shared/variables';
import {
  bindableVariables,
  bindingValue,
  chooseFieldValue,
  effectiveEffort,
  effectiveModel,
  extractedVariableName,
  fieldValue,
} from '../flow/bindings';
import { withNeed, type StepNode, type StepNodeData } from '../flow/convert';
import { EMPTY_CATALOG } from '../hooks/useCatalog';

/** What a gateway does, shown in place of the fields it does not have. */
const GATEWAY_HELP = {
  split: 'A split starts every outgoing step at once. Every edge from it is "always".',
  join: 'A join waits until every incoming step has arrived, then writes one message with all of theirs.',
} as const;

/** Decision 9 of round 10: what parallel steps do to variables and the cwd. */
const PARALLEL_HELP =
  'Variables from parallel steps merge in the order they finish; the last one wins. A cwd a step reports moves every step dispatched after it, its parallel siblings too, except the steps that have a working directory of their own.';

interface Props {
  node: StepNode;
  /** The broker's catalog; undefined while loading or when it failed. */
  catalog: Catalog | undefined;
  /** The workflow's run variables; a field may bind one of the type it takes. */
  variables: VariableDef[];
  isInitial: boolean;
  onChange: (patch: Partial<StepNodeData>) => void;
  /** Declares a run variable from the field's current value and binds the field to it. */
  onExtract: (field: BindableStepField) => void;
  onSetInitial: () => void;
  onDelete: () => void;
}

export function StepPanel({ node, catalog, variables, isInitial, onChange, onExtract, onSetInitial, onDelete }: Props) {
  const { data } = node;
  const choose = (field: BindableStepField, value: string) =>
    onChange(chooseFieldValue(data, field, value, catalog ?? EMPTY_CATALOG));
  const bindingOptions = (field: BindableStepField) => <BindingOptions field={field} data={data} variables={variables} />;
  const head = (label: string, field: BindableStepField) => (
    <FieldHead label={label} field={field} data={data} variables={variables} onExtract={onExtract} />
  );
  const models = catalog?.models ?? [];
  const providers = [...new Set(models.map((m) => m.provider))];
  // Effort choices follow the model the step runs by default, which a bound model takes from its variable.
  const modelId = effectiveModel(data, variables);
  const model = models.find((m) => m.id === modelId);
  // While the catalog loads, a value is shown as it is; once it has loaded, one it lacks is marked.
  const notOffered = catalog ? ' (not offered)' : '';
  const unknownModel = data.model !== '' && !models.some((m) => m.id === data.model);
  const unknownEffort = data.effort !== '' && !model?.efforts.includes(data.effort);
  const boundModel = data.bindings.model;
  const interactive = data.needs.includes('interactive');
  // Which harnesses could run the step as an interactive session comes from the catalog alone: the
  // step's model and effort, its other needs, and the `interactive` capability. A ticked box stays
  // enabled when no harness fits, so the need can be cleared.
  const effort = effectiveEffort(data, variables);
  // Strict about the effort: one the model does not offer at all fits no harness here (the validator
  // reports it on its own and ignores it for the needs).
  const effortOffered = effort === '' || model?.efforts.some((e) => e === effort) === true;
  const interactiveHarnesses =
    catalog && model && effortOffered
      ? fittingHarnesses(catalog, model.id, effort || undefined, withNeed(data.needs, 'interactive', true))
      : [];
  const interactiveHelp = !catalog
    ? 'Waiting for the harnesses from the broker.'
    : !model
      ? 'Choose a model to see whether it can run interactively.'
      : interactiveHarnesses.length > 0
        ? `Runs ${interactiveHarnesses.map((h) => h.label).join(' or ')} as an interactive session in the step's pane instead of in batch mode. The Artifact tool needs this.`
        : `No harness runs ${model.label} as an interactive session${effort ? ` with effort ${effort}` : ''}.${interactive ? ' Untick it or change the model.' : ''}`;

  const workingDirectory = (
    <label className="field">
      {head('Working directory', 'cwd')}
      <TextSource field="cwd" data={data} variables={variables} onChoose={choose} />
      <input
        className="mono"
        spellCheck={false}
        value={data.cwd}
        disabled={!!data.bindings.cwd}
        onChange={(e) => onChange({ cwd: e.target.value })}
        placeholder="Empty: the run's directory (cwd)"
      />
      <small className="help">
        Where this step runs, such as a git worktree. Empty, or bound to a variable that is empty at dispatch: the
        run's directory. A relative path is resolved against the run's directory. It never moves the run's{' '}
        <code>cwd</code>, so parallel steps can each work in a directory of their own.
      </small>
    </label>
  );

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
          {STEP_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {kind}
            </option>
          ))}
        </select>
      </label>

      {isGateway(data.kind) ? (
        <p className="help gateway-help">{GATEWAY_HELP[data.kind]}</p>
      ) : data.kind === 'agent' ? (
        <>
          <label className="field">
            {head('Model', 'model')}
            <select value={fieldValue(data, 'model')} disabled={!catalog} onChange={(e) => choose('model', e.target.value)}>
              {data.model === '' && <option value="">(choose a model)</option>}
              {providers.map((provider) => (
                <optgroup key={provider} label={providerLabel(provider)}>
                  {models
                    .filter((m) => m.provider === provider)
                    .map((m) => (
                      <option key={m.id} value={m.id} title={m.id}>
                        {m.label}
                      </option>
                    ))}
                </optgroup>
              ))}
              {unknownModel && (
                <option value={data.model}>
                  {data.model}
                  {notOffered}
                </option>
              )}
              {bindingOptions('model')}
            </select>
            <small className="help">
              {catalog ? 'The broker picks the harness and the account that run it.' : 'Waiting for the models from the broker.'}
            </small>
          </label>
          <label className="field">
            {head('Effort', 'effort')}
            <select value={fieldValue(data, 'effort')} disabled={!catalog} onChange={(e) => choose('effort', e.target.value)}>
              <option value="">default</option>
              {model?.efforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
              {unknownEffort && (
                <option value={data.effort}>
                  {data.effort}
                  {notOffered}
                </option>
              )}
              {bindingOptions('effort')}
            </select>
            <small className="help">
              {model
                ? `The efforts of ${model.label}${boundModel ? `, the default of $${boundModel}` : ''}; default leaves it to the harness.`
                : catalog
                  ? 'Choose a model to see its efforts.'
                  : 'Waiting for the models from the broker.'}
            </small>
          </label>
          {/* Literal only: the flags are not bindable, so they have no extract button. */}
          <label className="field check">
            <span>
              <input
                type="checkbox"
                checked={interactive}
                disabled={!catalog || (!interactive && interactiveHarnesses.length === 0)}
                aria-describedby="interactive-help"
                onChange={(e) => onChange({ needs: withNeed(data.needs, 'interactive', e.target.checked) })}
              />
              Interactive
            </span>
            <small id="interactive-help" className="help">
              {interactiveHelp}
            </small>
          </label>
          <label className="field check">
            <span>
              <input type="checkbox" checked={data.ask} onChange={(e) => onChange({ ask: e.target.checked })} />
              Ask for feedback
            </span>
            <small className="help">
              Ticked: the prompt explains the <code>ASK:</code> line, and the run waits in the Inbox when the step asks.
              Unticked: the prompt says nothing about asking, and an <code>ASK:</code> line is ignored.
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
              lines{data.ask && (
                <>
                  , or how to ask the user with an <code>ASK:</code> line
                </>
              )}
              . Setting the <code>cwd</code> var moves later steps.
            </small>
          </label>
          {workingDirectory}
        </>
      ) : (
        <>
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
              Runs in its working directory (below) with WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD (that directory),
              WF_REQUEST, WF_ARTIFACTS_DIR, WF_ARTIFACTS_JSON, WF_VARS_JSON and WF_VAR_&lt;KEY&gt; (run variables included).
              Files written to WF_ARTIFACTS_DIR become artifacts. Output may end with <code>OUTCOME:</code> and{' '}
              <code>VARS:</code> lines; a <code>cwd</code> var moves later steps. An <code>ASK:</code> line waits for an
              answer, after which the script runs again with WF_ANSWER, WF_ANSWER_OPTION, WF_REQUEST_TITLE and
              WF_REQUEST_JSON.
            </small>
          </label>
          {workingDirectory}
        </>
      )}

      {!isGateway(data.kind) && <p className="help">{PARALLEL_HELP}</p>}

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

/** Whether a text field (dispatch, script, cwd) is written here or taken from a string run variable. */
function TextSource({
  field,
  data,
  variables,
  onChoose,
}: {
  field: 'dispatch' | 'script' | 'cwd';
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
