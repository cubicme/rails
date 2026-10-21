import { Background, Controls, ReactFlow } from '@xyflow/react';
import { useMemo } from 'react';
import type { Run } from '../../../shared/types';
import { runStepStates, workflowToFlow } from './convert';
import { defaultEdgeOptions, edgeTypes, fitViewOptions, nodeTypes, viewportGestures } from './flowConfig';
import { FlowDisplayContext, type FlowDisplay } from './FlowDisplayContext';

/** Read-only canvas of the run's workflow snapshot with progress overlaid on the nodes. */
export function RunFlow({ run }: { run: Run }) {
  const { workflow } = run;
  // The snapshot is immutable, so the graph only needs rebuilding for another run.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const graph = useMemo(() => workflowToFlow(workflow), [run.id, workflow.version]);
  const display = useMemo<FlowDisplay>(
    () => ({ initialStepId: workflow.initialStepId, runStates: runStepStates(run) }),
    [run, workflow.initialStepId],
  );

  return (
    <FlowDisplayContext.Provider value={display}>
      <ReactFlow
        nodes={graph.nodes}
        edges={graph.edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={defaultEdgeOptions}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        fitView
        fitViewOptions={fitViewOptions}
        {...viewportGestures}
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </FlowDisplayContext.Provider>
  );
}
