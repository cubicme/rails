import { Handle, Position, type NodeProps } from '@xyflow/react';
import { isGateway } from '../../../shared/variables';
import type { StepNode } from './convert';
import { useFlowDisplay } from './FlowDisplayContext';

export function StepNodeView({ id, data, selected }: NodeProps<StepNode>) {
  const { initialStepId, runStates } = useFlowDisplay();
  const run = runStates?.[id];
  const initial = id === initialStepId;
  const isAgent = data.kind === 'agent';
  // A bound field shows its variable: the value is only known once a run dispatches the step.
  const shown = (field: 'model' | 'effort') => {
    const name = data.bindings?.[field];
    return name ? `$${name}` : data[field];
  };
  const bound = (field: 'model' | 'effort') => (data.bindings?.[field] ? ' bound' : '');
  // A literal directory is too long for a badge; a bound one shows its variable like the fields above.
  const cwdVariable = !isGateway(data.kind) ? data.bindings?.cwd : undefined;
  const interactive = data.needs?.includes('interactive');
  const classes = [
    'step-node',
    isGateway(data.kind) && 'gateway',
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
        {isAgent && shown('model') && (
          <span className={`badge model${bound('model')}`} title={`Model: ${shown('model')}`}>
            {shown('model')}
          </span>
        )}
        {isAgent && shown('effort') && (
          <span className={`badge effort${bound('effort')}`} title={`Effort: ${shown('effort')}`}>
            {shown('effort')}
          </span>
        )}
        {cwdVariable && (
          <span className="badge cwd bound" title={`Working directory: $${cwdVariable}`}>
            ${cwdVariable}
          </span>
        )}
        {isAgent && interactive && (
          <span className="badge flag" title="Interactive: the harness runs as an interactive session in the step's pane (the Artifact tool works)">
            interactive
          </span>
        )}
        {isAgent && data.ask === false && (
          <span className="badge flag" title="Cannot ask for feedback: the prompt has no ASK line and one in the message is ignored">
            no ask
          </span>
        )}
        {run?.running && <span className="badge status-running">running</span>}
        {run?.pending && !run.running && <span className="badge pending">pending</span>}
        {run && run.visits > 1 && <span className="badge visits">x{run.visits}</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
