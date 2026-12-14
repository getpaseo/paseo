import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { Text, View, type PointerEvent as RNPointerEvent, type View as RNView } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import { getOverlayRoot } from "@/lib/overlay-root";
import { NO_PROJECT_GROUP_KEY } from "./sidebar-projection";
import {
  resolveNoProjectMoveTarget,
  resolveProjectMoveTarget,
  type MovableSidebarWorkspace,
  type WorkspaceProjectMoveTarget,
} from "./workspace-project-move";
import type {
  SidebarWorkspaceProjectDragContextValue,
  SidebarWorkspaceProjectDragProviderProps,
} from "./sidebar-workspace-project-drag.types";

export type {
  SidebarWorkspaceProjectDragContextValue,
  SidebarWorkspaceProjectDragProviderProps,
} from "./sidebar-workspace-project-drag.types";

const DRAG_ACTIVATION_DISTANCE_PX = 8;

const INTERACTIVE_CHILD_SELECTOR =
  'a, input, textarea, [data-testid^="sidebar-workspace-kebab-"], [data-testid^="sidebar-workspace-archive-button-"]';

interface PendingDragSession {
  workspace: MovableSidebarWorkspace;
  startX: number;
  startY: number;
  manualSort: boolean;
  activated: boolean;
  hoveredTarget: WorkspaceProjectMoveTarget | null;
}

interface FloatingDragPreviewState {
  workspace: MovableSidebarWorkspace;
  targetName: string | null;
  x: number;
  y: number;
  showPill: boolean;
}

const NOOP_CONTEXT: SidebarWorkspaceProjectDragContextValue = {
  activeDragWorkspaceKey: null,
  hoveredTargetKey: null,
  registerDropZone: () => {},
  beginPointerDrag: () => {},
  consumeCrossProjectMove: () => false,
};

const SidebarWorkspaceProjectDragContext =
  createContext<SidebarWorkspaceProjectDragContextValue>(NOOP_CONTEXT);

function isInteractiveEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return target.closest(INTERACTIVE_CHILD_SELECTOR) !== null;
}

function suppressNextClick(): void {
  let cleared = false;
  const cleanup = () => {
    if (cleared) return;
    cleared = true;
    window.removeEventListener("click", handleClick, true);
  };
  const handleClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    cleanup();
  };
  window.addEventListener("click", handleClick, true);
  window.requestAnimationFrame(cleanup);
}

export function SidebarWorkspaceProjectDragProvider({
  projects,
  supportsMoveByServerId,
  supportsProjectlessByServerId,
  onMoveWorkspaceToProject,
  children,
}: SidebarWorkspaceProjectDragProviderProps) {
  const { t } = useTranslation();
  const [activeDragWorkspaceKey, setActiveDragWorkspaceKey] = useState<string | null>(null);
  const [hoveredTargetKey, setHoveredTargetKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<FloatingDragPreviewState | null>(null);

  const dropZonesRef = useRef<Map<string, HTMLElement>>(new Map());
  const pendingRef = useRef<PendingDragSession | null>(null);
  const detachListenersRef = useRef<(() => void) | null>(null);
  const movedWorkspaceKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      detachListenersRef.current?.();
      detachListenersRef.current = null;
    };
  }, []);
  const latestPropsRef = useRef({
    projects,
    supportsMoveByServerId,
    supportsProjectlessByServerId,
    onMoveWorkspaceToProject,
  });
  latestPropsRef.current = {
    projects,
    supportsMoveByServerId,
    supportsProjectlessByServerId,
    onMoveWorkspaceToProject,
  };

  useEffect(() => {
    if (!activeDragWorkspaceKey) return undefined;
    return suspendBrowserSurfacePointerEvents();
  }, [activeDragWorkspaceKey]);

  const resolveDropTargetAtPoint = useCallback(
    (
      workspace: MovableSidebarWorkspace,
      x: number,
      y: number,
    ): WorkspaceProjectMoveTarget | null => {
      const {
        projects: currentProjects,
        supportsMoveByServerId: moveMap,
        supportsProjectlessByServerId: projectlessMap,
      } = latestPropsRef.current;
      if (moveMap.get(workspace.serverId) !== true) {
        return null;
      }
      const projectsByViewKey = new Map(
        currentProjects.map((project) => [project.viewKey, project]),
      );
      for (const [targetKey, element] of dropZonesRef.current) {
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
        if (targetKey === NO_PROJECT_GROUP_KEY) {
          const target = resolveNoProjectMoveTarget({
            workspace,
            supportsProjectless: projectlessMap.get(workspace.serverId) === true,
          });
          if (target) return target;
          continue;
        }
        const project = projectsByViewKey.get(targetKey);
        if (!project) continue;
        const target = resolveProjectMoveTarget({ workspace, project });
        if (target) return target;
      }
      return null;
    },
    [],
  );

  const registerDropZone = useCallback((targetKey: string, node: RNView | null) => {
    const element = node as unknown as HTMLElement | null;
    if (element) {
      dropZonesRef.current.set(targetKey, element);
    } else {
      dropZonesRef.current.delete(targetKey);
    }
  }, []);

  const clearDragState = useCallback(() => {
    pendingRef.current = null;
    setActiveDragWorkspaceKey(null);
    setHoveredTargetKey(null);
    setPreview(null);
  }, []);

  const beginPointerDrag = useCallback(
    ({
      workspace,
      event,
      disabled = false,
      manualSort = false,
    }: {
      workspace: MovableSidebarWorkspace;
      event: RNPointerEvent;
      disabled?: boolean;
      manualSort?: boolean;
    }) => {
      if (disabled) return;
      if (latestPropsRef.current.supportsMoveByServerId.get(workspace.serverId) !== true) {
        return;
      }
      const nativeEvent = (event.nativeEvent ?? event) as unknown as globalThis.PointerEvent;
      if (nativeEvent.button !== 0 || nativeEvent.pointerType === "touch") {
        return;
      }
      if (isInteractiveEventTarget(nativeEvent.target)) {
        return;
      }

      const session: PendingDragSession = {
        workspace,
        startX: nativeEvent.clientX,
        startY: nativeEvent.clientY,
        manualSort,
        activated: false,
        hoveredTarget: null,
      };
      pendingRef.current = session;

      const detach = () => {
        window.removeEventListener("pointermove", handlePointerMove, true);
        window.removeEventListener("pointerup", handlePointerUp, true);
        window.removeEventListener("pointercancel", handlePointerCancel, true);
        window.removeEventListener("keydown", handleKeyDown, true);
        if (detachListenersRef.current === detach) {
          detachListenersRef.current = null;
        }
      };
      detachListenersRef.current?.();
      detachListenersRef.current = detach;

      const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
        const current = pendingRef.current;
        if (current !== session) {
          detach();
          return;
        }
        const dx = moveEvent.clientX - current.startX;
        const dy = moveEvent.clientY - current.startY;
        if (!current.activated && Math.hypot(dx, dy) < DRAG_ACTIVATION_DISTANCE_PX) {
          return;
        }
        if (!current.activated) {
          current.activated = true;
          if (!current.manualSort) {
            setActiveDragWorkspaceKey(current.workspace.workspaceKey);
          }
        }
        const target = resolveDropTargetAtPoint(
          current.workspace,
          moveEvent.clientX,
          moveEvent.clientY,
        );
        current.hoveredTarget = target;
        setHoveredTargetKey(target?.key ?? null);
        // In manual sort, dnd-kit draws the lifted row while dragging inside the source project;
        // once the pointer crosses onto another project, show the cross-project badge pill too.
        const showPill = !current.manualSort || target !== null;
        if (current.manualSort) {
          setActiveDragWorkspaceKey(target ? current.workspace.workspaceKey : null);
        }
        setPreview(
          showPill
            ? {
                workspace: current.workspace,
                targetName:
                  target === null ? null : (target.projectName ?? t("sidebar.noProject.title")),
                x: moveEvent.clientX,
                y: moveEvent.clientY,
                showPill,
              }
            : null,
        );
      };

      const handlePointerUp = () => {
        const current = pendingRef.current;
        detach();
        clearDragState();
        if (current !== session || !current.activated) {
          return;
        }
        suppressNextClick();
        if (current.hoveredTarget) {
          movedWorkspaceKeysRef.current.add(current.workspace.workspaceKey);
          latestPropsRef.current.onMoveWorkspaceToProject(current.workspace, current.hoveredTarget);
        }
      };

      const handlePointerCancel = () => {
        detach();
        clearDragState();
      };

      const handleKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape") return;
        detach();
        clearDragState();
      };

      window.addEventListener("pointermove", handlePointerMove, true);
      window.addEventListener("pointerup", handlePointerUp, true);
      window.addEventListener("pointercancel", handlePointerCancel, true);
      window.addEventListener("keydown", handleKeyDown, true);
    },
    [clearDragState, resolveDropTargetAtPoint, t],
  );

  const consumeCrossProjectMove = useCallback((workspaceKey: string) => {
    return movedWorkspaceKeysRef.current.delete(workspaceKey);
  }, []);

  const contextValue = useMemo<SidebarWorkspaceProjectDragContextValue>(
    () => ({
      activeDragWorkspaceKey,
      hoveredTargetKey,
      registerDropZone,
      beginPointerDrag,
      consumeCrossProjectMove,
    }),
    [
      activeDragWorkspaceKey,
      hoveredTargetKey,
      registerDropZone,
      beginPointerDrag,
      consumeCrossProjectMove,
    ],
  );

  const overlayRoot = preview?.showPill ? getOverlayRoot() : null;
  const floatingStyle = useMemo<CSSProperties | undefined>(
    () =>
      preview
        ? {
            position: "fixed",
            left: preview.x + 12,
            top: preview.y + 12,
            pointerEvents: "none",
            zIndex: 9999,
          }
        : undefined,
    [preview],
  );

  return (
    <SidebarWorkspaceProjectDragContext.Provider value={contextValue}>
      {children}
      {preview && overlayRoot
        ? createPortal(
            <div style={floatingStyle} data-testid="sidebar-workspace-project-drag-preview">
              <View style={styles.previewCard}>
                <Text style={styles.previewTitle} numberOfLines={1}>
                  {preview.workspace.name}
                </Text>
                {preview.targetName ? (
                  <Text style={styles.previewDestination} numberOfLines={1}>
                    {`→ ${preview.targetName}`}
                  </Text>
                ) : null}
              </View>
            </div>,
            overlayRoot,
          )
        : null}
    </SidebarWorkspaceProjectDragContext.Provider>
  );
}

export function useSidebarWorkspaceProjectDrag(): SidebarWorkspaceProjectDragContextValue {
  return useContext(SidebarWorkspaceProjectDragContext);
}

export function useIsSidebarProjectDropHovered(targetKey: string): boolean {
  const { hoveredTargetKey } = useContext(SidebarWorkspaceProjectDragContext);
  return hoveredTargetKey === targetKey;
}

export function useIsSidebarWorkspaceProjectDragging(workspaceKey: string): boolean {
  const { activeDragWorkspaceKey } = useContext(SidebarWorkspaceProjectDragContext);
  return activeDragWorkspaceKey === workspaceKey;
}

const styles = StyleSheet.create((theme) => ({
  previewCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: 260,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    ...theme.shadow.md,
  },
  previewTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
  },
  previewDestination: {
    color: theme.colors.accent,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 0,
  },
}));
