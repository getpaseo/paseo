import { createContext, useContext, type ReactNode } from "react";
import type { DragPayload } from "@/dnd";
import type { SplitDropZonePosition } from "./split-drop-position";

export type WorkspaceTabPayload = Extract<DragPayload, { kind: "workspace-tab" }>;
export type WorkspaceTabDropKind = "tab-strip" | "split-pane";

export interface WorkspaceTabDragCapabilities {
  allowCrossPane: boolean;
  canDropTabInPane: (
    payload: WorkspaceTabPayload,
    targetPaneId: string,
    kind: WorkspaceTabDropKind,
  ) => boolean;
  reorderTabsInPane: (paneId: string, tabIds: string[], movedTabId: string) => void;
  dropTabInPaneStrip: (
    payload: WorkspaceTabPayload,
    targetPaneId: string,
    insertionIndex: number,
  ) => void;
  dropTabOnSplitPane: (
    payload: WorkspaceTabPayload,
    targetPaneId: string,
    position: SplitDropZonePosition,
  ) => void;
  renderTabPreview: (tabId: string) => ReactNode;
}

export const WorkspaceTabDragContext = createContext<WorkspaceTabDragCapabilities | null>(null);

export function useWorkspaceTabDrag(): WorkspaceTabDragCapabilities | null {
  return useContext(WorkspaceTabDragContext);
}
