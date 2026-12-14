import type {
  SidebarWorkspaceProjectDragContextValue,
  SidebarWorkspaceProjectDragProviderProps,
} from "./sidebar-workspace-project-drag.types";

export type {
  SidebarWorkspaceProjectDragContextValue,
  SidebarWorkspaceProjectDragProviderProps,
} from "./sidebar-workspace-project-drag.types";

const NOOP_CONTEXT: SidebarWorkspaceProjectDragContextValue = {
  activeDragWorkspaceKey: null,
  hoveredTargetKey: null,
  registerDropZone: () => {},
  beginPointerDrag: () => {},
  consumeCrossProjectMove: () => false,
};

export function SidebarWorkspaceProjectDragProvider({
  children,
}: SidebarWorkspaceProjectDragProviderProps) {
  return children;
}

export function useSidebarWorkspaceProjectDrag(): SidebarWorkspaceProjectDragContextValue {
  return NOOP_CONTEXT;
}

export function useIsSidebarProjectDropHovered(_targetKey: string): boolean {
  return false;
}

export function useIsSidebarWorkspaceProjectDragging(_workspaceKey: string): boolean {
  return false;
}
