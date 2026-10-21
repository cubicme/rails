import { MarkerType, type DefaultEdgeOptions, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import { STEP_NODE_TYPE } from './convert';
import { StepNodeView } from './StepNodeView';
import { TransitionEdgeView } from './TransitionEdgeView';

const TRANSITION_EDGE_TYPE = 'transition';

// Module-level constants: React Flow warns when nodeTypes/edgeTypes change identity between renders.
export const nodeTypes: NodeTypes = { [STEP_NODE_TYPE]: StepNodeView };
export const edgeTypes: EdgeTypes = { [TRANSITION_EDGE_TYPE]: TransitionEdgeView };

export const defaultEdgeOptions: DefaultEdgeOptions = {
  type: TRANSITION_EDGE_TYPE,
  markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
  labelBgPadding: [4, 2],
  labelBgBorderRadius: 3,
};

export const fitViewOptions = { padding: 0.2, maxZoom: 1 };

// Trackpad friendly: a two-finger scroll pans the canvas; a pinch (or Cmd/Ctrl + wheel) zooms it.
export const viewportGestures = { panOnScroll: true, zoomOnScroll: false, zoomOnPinch: true } as const;
