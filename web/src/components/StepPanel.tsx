import { AGENT_IDS, type AgentId, type StepKind } from '../../../shared/types';
import type { StepNode, StepNodeData } from '../flow/convert';

interface Props {
  node: StepNode;
  isInitial: boolean;
  onChange: (patch: Partial<StepNodeData>) => void;
  onSetInitial: () => void;
  onDelete: () => void;
}

export function StepPanel({ node, isInitial, onChange, onSetInitial, onDelete }: Props) {
  const { data } = node;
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
            <select value={data.agent} onChange={(e) => onChange({ agent: e.target.value as AgentId })}>
              {AGENT_IDS.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <small className="help">Preferred agent; the allocator may substitute a fallback.</small>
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
              The agent may end with <code>OUTCOME: &lt;label&gt;</code> and <code>VARS: {'{json}'}</code> lines.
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
            Runs in the step cwd with WF_RUN_ID, WF_STEP_INDEX, WF_STEP_DIR, WF_CWD, WF_VARS_JSON and
            WF_VAR_&lt;KEY&gt;. Output may end with <code>OUTCOME:</code> and <code>VARS:</code> lines.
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
