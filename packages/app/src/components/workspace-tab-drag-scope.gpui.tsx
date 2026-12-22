import { useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import { Portal } from "@gorhom/portal";
import {
  measureFloatingPanelPortalHost,
  useFloatingPanelPortalHostName,
} from "@/components/ui/floating-panel-portal";
import {
  DragDrop,
  DragPreview,
  GpuiDropHandlersContext,
  useIsDragging,
  type GpuiDropHandlers,
} from "./gpui-tab-drag";
import { WorkspaceTabDragContext } from "./workspace-tab-drag-context";
import { WorkspaceTabDragGhost } from "./workspace-tab-drag-ghost";
import type { WorkspaceTabDragScope as WebScope } from "./workspace-tab-drag-scope.web";
import { useWorkspaceTabDragSession } from "./workspace-tab-drag-session";

const GHOST_POINTER_GAP = 12;

/**
 * `DragPreview` places itself in window coordinates, and the host it draws in starts wherever the
 * layout puts it, so the offset takes the host's origin back out.
 */
function useGhostOffset(hostName: string, isDragging: boolean) {
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!isDragging) return undefined;
    let ignore = false;
    void measureFloatingPanelPortalHost(hostName).then((host) => {
      if (!ignore && host) {
        setOffset({ x: GHOST_POINTER_GAP - host.x, y: GHOST_POINTER_GAP - host.y });
      }
      return undefined;
    });
    return () => {
      ignore = true;
      setOffset(null);
    };
  }, [hostName, isDragging]);
  return offset;
}

export function WorkspaceTabDragScope({ children, ...input }: ComponentProps<typeof WebScope>) {
  const { context, start, hover, drop, cancel } = useWorkspaceTabDragSession(input);
  const { workspace, uiTabs } = input;
  const { activeDragTabId } = context;
  const portalHostName = useFloatingPanelPortalHostName();

  const isDragging = useIsDragging();
  const ghostOffset = useGhostOffset(portalHostName, isDragging);
  useEffect(() => {
    if (isDragging) {
      start(DragDrop.getState().payload);
    } else {
      cancel();
    }
  }, [isDragging, start, cancel]);

  const handlers = useMemo<GpuiDropHandlers>(
    () => ({
      over: (data, rects) => hover(DragDrop.getState().payload, data, rects),
      leave: () => hover(DragDrop.getState().payload, null, null),
      drop: (data, rects) => {
        const active = DragDrop.getState().payload;
        hover(active, data, rects);
        drop(active, data);
      },
    }),
    [hover, drop],
  );

  const renderGhost = useCallback(
    () =>
      activeDragTabId ? (
        <WorkspaceTabDragGhost tabId={activeDragTabId} uiTabs={uiTabs} workspace={workspace} />
      ) : null,
    [activeDragTabId, uiTabs, workspace],
  );

  return (
    <GpuiDropHandlersContext value={handlers}>
      <WorkspaceTabDragContext value={context}>{children}</WorkspaceTabDragContext>
      {activeDragTabId && ghostOffset ? (
        <Portal hostName={portalHostName}>
          <DragPreview render={renderGhost} offset={ghostOffset} />
        </Portal>
      ) : null}
    </GpuiDropHandlersContext>
  );
}
