import { AGENT_IDS, type Agent, type AgentId, type Effort, type StepKind } from '../../../shared/types';
import { changeAgent, type StepNode, type StepNodeData } from '../flow/convert';

interface Props {
  node: StepNode;
  /** The catalog from `GET /agents`; undefined while loading or when it failed. */
  agents: Agent[] | undefined;
  isInitial: boolean;
  onChange: (patch: Partial<StepNodeData>) => void;
  onSetInitial: () => void;
  onDelete: () => void;
}

export function StepPanel({ node, agents, isInitial, onChange, onSetInitial, onDelete }: Props) {
  const { data } = node;
  const agent = agents?.find((a) => a.id === data.agent);
  const agentIds = agents ? agents.map((a) => a.id) : AGENT_IDS;
  const unknownModel = data.model !== '' && !agent?.models.some((m) => m.id === data.model);
  const unknownEffort = data.effort !== '' && !agent?.efforts.includes(data.effort);
  const agentName = agent?.label ?? data.agent;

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
            <span>Agent</span>
            <select
              value={data.agent}
              onChange={(e) => onChange(changeAgent(data, e.target.value as AgentId, agents ?? []))}
            >
              {agentIds.map((id) => (
                <option key={id} value={id}>
                  {agents?.find((a) => a.id === id)?.label ?? id}
                </option>
              ))}
              {!agentIds.includes(data.agent) && (
                <option value={data.agent}>{data.agent} (unknown)</option>
              )}
            </select>
            <small className="help">Preferred agent; the allocator may substitute a fallback.</small>
          </label>
          <label className="field">
            <span>Model</span>
            <select
              value={data.model}
              disabled={!agents}
              onChange={(e) => onChange({ model: e.target.value })}
            >
              <option value="">default</option>
              {agent?.models.map((m) => (
                <option key={m.id} value={m.id} title={m.id}>
                  {m.label ?? m.id}
                </option>
              ))}
              {unknownModel && <option value={data.model}>{data.model} (not offered by {agentName})</option>}
            </select>
            <small className="help">
              {agents
                ? `Only for ${agentName}; a fallback agent runs its own default model.`
                : 'Waiting for the agent list.'}
            </small>
          </label>
          <label className="field">
            <span>Effort</span>
            <select
              value={data.effort}
              disabled={!agents}
              onChange={(e) => onChange({ effort: e.target.value as Effort | '' })}
            >
              <option value="">default</option>
              {agent?.efforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
              {unknownEffort && <option value={data.effort}>{data.effort} (not offered by {agentName})</option>}
            </select>
            <small className="help">A fallback agent keeps this effort only when it lists it.</small>
          </label>
          <label className="field">
            <span>Dispatch</span>
            <textarea
              rows={12}
              value={data.dispatch}
              onChange={(e) => onChange({ dispatch: e.target.value })}
              placeholder="Plain-text instructions for the agent."
            />
            <small className="help">
              The prompt also carries the project context, the run request, the previous step, variables, artifacts
              and how to report with <code>OUTCOME:</code> and <code>VARS:</code> lines. Setting the{' '}
              <code>cwd</code> var moves later steps.
            </small>
          </label>
        </>
      ) : (
        <label className="field">
          <span>Script (bash)</span>
          <textarea
            className="mono"
            rows={14}
            spellCheck={false}
            value={data.script}
            onChange={(e) => onChange({ script: e.target.value })}
            placeholder={'#!/bin/bash\necho "OUTCOME: ok"'}
          />
          <small className="help">
            Runs in the run's cwd with WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_REQUEST, WF_ARTIFACTS_DIR,
            WF_ARTIFACTS_JSON, WF_VARS_JSON and WF_VAR_&lt;KEY&gt;. Files written to WF_ARTIFACTS_DIR become
            artifacts. Output may end with <code>OUTCOME:</code> and <code>VARS:</code> lines; a <code>cwd</code> var
            moves later steps.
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
