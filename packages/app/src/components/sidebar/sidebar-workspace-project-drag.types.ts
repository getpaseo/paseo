import type { ReactNode } from "react";
import type { PointerEvent, View } from "react-native";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { MoveSidebarWorkspaceToProject } from "@/hooks/use-sidebar-workspace-project-move";
import type { MovableSidebarWorkspace } from "./workspace-project-move";

export interface SidebarWorkspaceProjectDragProviderProps {
  projects: readonly SidebarProjectEntry[];
  supportsMoveByServerId: ReadonlyMap<string, boolean>;
  supportsProjectlessByServerId: ReadonlyMap<string, boolean>;
  onMoveWorkspaceToProject: MoveSidebarWorkspaceToProject;
  children: ReactNode;
}

export interface SidebarWorkspaceProjectDragContextValue {
  activeDragWorkspaceKey: string | null;
  hoveredTargetKey: string | null;
  registerDropZone: (targetKey: string, node: View | null) => void;
  beginPointerDrag: (input: {
    workspace: MovableSidebarWorkspace;
    event: PointerEvent;
    disabled?: boolean;
    manualSort?: boolean;
  }) => void;
  consumeCrossProjectMove: (workspaceKey: string) => boolean;
}
