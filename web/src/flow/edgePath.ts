// Pure geometry for transition edges. Nodes take input on the left and emit on the right, so a
// workflow reads left to right. An edge whose target is not clearly to the right of its source
// (a loop back, or a self-loop) would be drawn straight through the nodes by a plain bezier.
// Those edges bow out below the nodes instead, so their labels stay visible.

export interface Point {
  x: number;
  y: number;
}

/** Target handles closer than this to the right of the source handle count as back edges. */
export const BACK_EDGE_GAP = 24;

export function isBackEdge(source: Point, target: Point): boolean {
  return target.x < source.x + BACK_EDGE_GAP;
}

/**
 * SVG path plus label position [path, labelX, labelY] for an edge that loops back leftward.
 * The curve passes below both endpoints, further down for longer loops.
 */
export function backEdgePath(source: Point, target: Point): [string, number, number] {
  const outY = Math.max(source.y, target.y) + 110 + Math.min(Math.abs(source.x - target.x), 600) * 0.15;
  const c1 = { x: source.x + 90, y: outY };
  const c2 = { x: target.x - 90, y: outY };
  // Cubic bezier at t = 0.5.
  const labelX = 0.125 * source.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * target.x;
  const labelY = 0.125 * source.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * target.y;
  const path = `M ${source.x},${source.y} C ${c1.x},${c1.y} ${c2.x},${c2.y} ${target.x},${target.y}`;
  return [path, labelX, labelY];
}
