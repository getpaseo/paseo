export function acceptsWorkspaceTabDrop(
  allowCrossPane: boolean,
  sourcePaneId: string,
  destination: { kind: "tab-strip" | "split-pane"; paneId: string },
): boolean {
  return (
    allowCrossPane || (destination.kind === "tab-strip" && sourcePaneId === destination.paneId)
  );
}
