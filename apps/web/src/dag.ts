// Lays out a pipeline's nodes for drawing: each node goes in the column after its deepest upstream
// node (so edges always go left to right), in definition order within a column.
export type DagNode = { id: string; dependsOn: string[] };
export type Placed = { id: string; column: number; row: number };
export type Edge = { from: string; to: string };

export function layoutDag(nodes: DagNode[]): {
  placed: Placed[];
  edges: Edge[];
  columns: number;
  rows: number;
} {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  // Config apply rejects cycles; `visiting` only guards against looping forever on bad data.
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const upstream = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const d = upstream.length === 0 ? 0 : Math.max(...upstream.map(depthOf)) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };

  const rowsUsed: number[] = [];
  const placed = nodes.map((n) => {
    const column = depthOf(n.id);
    const row = rowsUsed[column] ?? 0;
    rowsUsed[column] = row + 1;
    return { id: n.id, column, row };
  });
  const edges = nodes.flatMap((n) =>
    n.dependsOn.filter((d) => byId.has(d)).map((d) => ({ from: d, to: n.id })),
  );
  return {
    placed,
    edges,
    columns: rowsUsed.length,
    rows: Math.max(0, ...rowsUsed.map((r) => r ?? 0)),
  };
}
