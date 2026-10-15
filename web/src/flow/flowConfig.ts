import { MarkerType, type DefaultEdgeOptions, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import { STEP_NODE_TYPE } from './convert';
import { OutcomeEdgeView } from './OutcomeEdgeView';
import { StepNodeView } from './StepNodeView';

const OUTCOME_EDGE_TYPE = 'outcome';

// Module-level constants: React Flow warns when nodeTypes/edgeTypes change identity between renders.
export const nodeTypes: NodeTypes = { [STEP_NODE_TYPE]: StepNodeView };
export const edgeTypes: EdgeTypes = { [OUTCOME_EDGE_TYPE]: OutcomeEdgeView };

export const defaultEdgeOptions: DefaultEdgeOptions = {
  type: OUTCOME_EDGE_TYPE,
  markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
  labelBgPadding: [4, 2],
  labelBgBorderRadius: 3,
};

export const fitViewOptions = { padding: 0.2, maxZoom: 1 };
