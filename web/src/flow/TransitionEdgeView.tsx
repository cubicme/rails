import { BaseEdge, getBezierPath, type EdgeProps } from '@xyflow/react';
import type { TransitionEdge } from './convert';
import { backEdgePath, isBackEdge } from './edgePath';

/** Bezier edge with its rule label; loops back around the side when the target is above. */
export function TransitionEdgeView(props: EdgeProps<TransitionEdge>) {
  const source = { x: props.sourceX, y: props.sourceY };
  const target = { x: props.targetX, y: props.targetY };
  const [path, labelX, labelY] = isBackEdge(source, target)
    ? backEdgePath(source, target)
    : getBezierPath({
        sourceX: props.sourceX,
        sourceY: props.sourceY,
        sourcePosition: props.sourcePosition,
        targetX: props.targetX,
        targetY: props.targetY,
        targetPosition: props.targetPosition,
      });

  return (
    <BaseEdge
      id={props.id}
      path={path}
      labelX={labelX}
      labelY={labelY}
      label={props.label}
      labelStyle={props.labelStyle}
      labelShowBg={props.labelShowBg}
      labelBgStyle={props.labelBgStyle}
      labelBgPadding={props.labelBgPadding}
      labelBgBorderRadius={props.labelBgBorderRadius}
      markerStart={props.markerStart}
      markerEnd={props.markerEnd}
      style={props.style}
      interactionWidth={props.interactionWidth}
    />
  );
}
