import { useCallback, useMemo, useRef } from "react";
import type { View } from "react-native";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useWorkspaceRowDeckDrag } from "@/screens/workspace/workspace-deck-drop";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";

/**
 * Lets a sidebar workspace row be dragged into split view. Returns the row's ref, which also
 * feeds the reorder activator, so the row keeps one root node for both drags.
 */
export function useWorkspaceRowDeckDragRef(input: {
  serverId: string;
  workspaceId: string;
  disabled: boolean;
  setActivatorNodeRef: DraggableListDragHandleProps["setActivatorNodeRef"];
}): (node: View | null) => void {
  const { serverId, workspaceId, disabled, setActivatorNodeRef } = input;
  const canSplitWorkspaces = useWorkspaceLayoutStore((state) => state.layoutMode === "split-panes");
  const rowNodeRef = useRef<View>(null);
  const target = useMemo(() => ({ serverId, workspaceId }), [serverId, workspaceId]);
  useWorkspaceRowDeckDrag(rowNodeRef, target, canSplitWorkspaces && !disabled);
  return useCallback(
    (node: View | null) => {
      rowNodeRef.current = node;
      setActivatorNodeRef?.(node);
    },
    [setActivatorNodeRef],
  );
}
