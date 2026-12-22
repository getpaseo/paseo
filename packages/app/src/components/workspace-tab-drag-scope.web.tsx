import { useCallback, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { WorkspaceTabDragContext } from "./workspace-tab-drag-context";
import { WorkspaceTabDragGhost } from "./workspace-tab-drag-ghost";
import {
  useWorkspaceTabDragSession,
  type WorkspaceTabDragContextInput,
  type WorkspaceTabDropRects,
} from "./workspace-tab-drag-session";
import type { WorkspaceRef } from "@/workspace/ref";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import { getOverlayRoot } from "@/lib/overlay-root";

function resolveDragMoveRects(
  event: Pick<DragMoveEvent, "active" | "over"> | Pick<DragOverEvent, "active" | "over">,
): WorkspaceTabDropRects | null {
  const activeRect = event.active.rect.current.translated;
  const overRect = event.over?.rect;
  return activeRect && overRect ? { activeRect, overRect } : null;
}

const dropCollisionDetection: CollisionDetection = (args) => {
  const pointerHits = pointerWithin(args);
  const tabHits = pointerHits.filter(
    (entry) => entry.data?.droppableContainer.data.current?.kind === "workspace-tab",
  );
  if (tabHits.length > 0) {
    return tabHits;
  }

  const paneHits = pointerHits.filter(
    (entry) => entry.data?.droppableContainer.data.current?.kind === "split-pane-drop",
  );
  if (paneHits.length > 0) {
    return paneHits;
  }

  return closestCenter(args);
};

// The overlay root ignores the pointer; the dragged tab keeps it so nothing under it hovers.
const DRAG_OVERLAY_STYLE = { pointerEvents: "auto" } as const;

interface WorkspaceTabDragScopeProps extends WorkspaceTabDragContextInput {
  children: ReactNode;
  workspace: WorkspaceRef;
}
export function WorkspaceTabDragScope({ children, ...input }: WorkspaceTabDragScopeProps) {
  const { context, start, hover, drop, cancel } = useWorkspaceTabDragSession(input);
  const { workspace, uiTabs } = input;
  const { activeDragTabId } = context;
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const isDraggingTab = activeDragTabId !== null;
  useEffect(() => {
    if (!isDraggingTab) return undefined;
    return suspendBrowserSurfacePointerEvents();
  }, [isDraggingTab]);

  const handleDragStart = useCallback(
    (event: DragStartEvent) => start(event.active.data.current),
    [start],
  );
  const handleDragMove = useCallback(
    (event: Pick<DragMoveEvent, "active" | "over"> | Pick<DragOverEvent, "active" | "over">) => {
      hover(event.active.data.current, event.over?.data.current, resolveDragMoveRects(event));
    },
    [hover],
  );
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => drop(event.active.data.current, event.over?.data.current),
    [drop],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={dropCollisionDetection}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragOver={handleDragMove}
      onDragCancel={cancel}
      onDragEnd={handleDragEnd}
    >
      <WorkspaceTabDragContext value={context}>{children}</WorkspaceTabDragContext>
      {/* Keep pointer moves and release in the document that owns the drag. */}
      {isDraggingTab && <style>{"iframe { pointer-events: none !important; }"}</style>}
      {createPortal(
        <DragOverlay dropAnimation={null} style={DRAG_OVERLAY_STYLE}>
          {activeDragTabId ? (
            <WorkspaceTabDragGhost tabId={activeDragTabId} uiTabs={uiTabs} workspace={workspace} />
          ) : null}
        </DragOverlay>,
        getOverlayRoot(),
      )}
    </DndContext>
  );
}
