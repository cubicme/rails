import { Handle, Position, type NodeProps } from '@xyflow/react';
import { modelSettingsLabel } from '../format';
import type { StepNode } from './convert';
import { useFlowDisplay } from './FlowDisplayContext';

export function StepNodeView({ id, data, selected }: NodeProps<StepNode>) {
  const { initialStepId, runStates } = useFlowDisplay();
  const run = runStates?.[id];
  const initial = id === initialStepId;
  const settings = data.kind === 'agent' ? modelSettingsLabel({ model: data.model, effort: data.effort || undefined }) : undefined;
  const classes = [
    'step-node',
    selected && 'selected',
    initial && 'initial',
    run && run.visits > 0 && 'visited',
    run?.failed && 'failed',
    run?.pending && 'pending',
    run?.running && 'running',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes}>
      <Handle type="target" position={Position.Left} />
      {initial && (
        <div className="step-node-start" title="Initial step">
          start
        </div>
      )}
      <div className="step-node-name" title={data.name}>
        {data.name || '(unnamed)'}
      </div>
      <div className="step-node-meta">
        <span className={`badge kind-${data.kind}`}>{data.kind}</span>
        {data.kind === 'agent' && <span className="badge agent">{data.agent}</span>}
        {settings && <span className="badge model">{settings}</span>}
        {run?.running && <span className="badge status-running">running</span>}
        {run?.pending && !run.running && <span className="badge pending">pending</span>}
        {run && run.visits > 1 && <span className="badge visits">x{run.visits}</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
