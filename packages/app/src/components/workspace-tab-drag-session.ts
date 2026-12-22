import { useCallback, useMemo, useRef, useState } from "react";
import { arrayMove } from "@dnd-kit/sortable";
import { useStableEvent } from "@/hooks/use-stable-event";
import { panelTargetSupportsHost } from "@/plugins/workspace-panels/locations";
import { getWorkspacePaneDescriptors } from "@/screens/workspace/workspace-pane-state";
import {
  collectAllPanes,
  createWorkspaceLayoutWithExplorerSidebar,
  type SplitPane,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { resolveSplitDropPosition, type SplitDropZoneHover } from "./split-drop-position";
import { computeTabDropPreview, type TabDropPreview } from "./split-layout-tab-drop-preview";
import { acceptsWorkspaceTabDrop } from "./workspace-tab-drag-policy";

interface WorkspaceTabDragData {
  kind: "workspace-tab";
  paneId: string;
  tabId: string;
}

interface SplitPaneDropData {
  kind: "split-pane-drop";
  paneId: string;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The dragged item and the view under it, in one coordinate space. */
export interface WorkspaceTabDropRects {
  activeRect: Rect;
  overRect: Rect;
}

/** Where the tab being dragged would land. */
export interface WorkspaceTabDropPreview {
  pane: SplitDropZoneHover | null;
  tab: TabDropPreview | null;
}

export interface WorkspaceTabDragContextInput {
  layout: WorkspaceLayout | null;
  explorerSidebarPaneId: string | null;
  allowCrossPane: boolean;
  workspace: Pick<WorkspaceRef, "serverId">;
  uiTabs: WorkspaceTab[];
  onMoveTabToPane: (tabId: string, paneId: string) => void;
  onReorderTabsInPane: (paneId: string, tabIds: string[]) => void;
  onSplitPane: (input: {
    tabId: string;
    targetPaneId: string;
    position: "left" | "right" | "top" | "bottom";
  }) => void;
}

const NO_PREVIEW: WorkspaceTabDropPreview = { pane: null, tab: null };
const EMPTY_LAYOUT = createWorkspaceLayoutWithExplorerSidebar();

function isWorkspaceTabDragData(data: unknown): data is WorkspaceTabDragData {
  return typeof data === "object" && data !== null && Reflect.get(data, "kind") === "workspace-tab";
}

function isSplitPaneDropData(data: unknown): data is SplitPaneDropData {
  return (
    typeof data === "object" && data !== null && Reflect.get(data, "kind") === "split-pane-drop"
  );
}

function asWorkspaceTabDragData(data: unknown): WorkspaceTabDragData | undefined {
  return isWorkspaceTabDragData(data) ? data : undefined;
}

function asDragOverData(data: unknown): WorkspaceTabDragData | SplitPaneDropData | undefined {
  if (isWorkspaceTabDragData(data)) return data;
  if (isSplitPaneDropData(data)) return data;
  return undefined;
}

function findPanes(layout: WorkspaceLayout | null): Map<string, SplitPane> {
  return new Map(collectAllPanes((layout ?? EMPTY_LAYOUT).root).map((pane) => [pane.id, pane]));
}

function computeTabOverDropPreview(input: {
  activeData: WorkspaceTabDragData;
  overData: WorkspaceTabDragData;
  rects: WorkspaceTabDropRects;
  context: WorkspaceTabDragContextInput;
}): TabDropPreview | null {
  const { activeData, overData, rects, context } = input;
  const targetPane = findPanes(context.layout).get(overData.paneId) ?? null;
  if (!targetPane) {
    return null;
  }
  const targetTabs = getWorkspacePaneDescriptors({ pane: targetPane, tabs: context.uiTabs });
  return computeTabDropPreview({
    activePaneId: activeData.paneId,
    activeTabId: activeData.tabId,
    overPaneId: overData.paneId,
    overTabId: overData.tabId,
    targetTabs,
    activeRect: rects.activeRect,
    overRect: rects.overRect,
  });
}

function computePaneOverDropPreview(input: {
  overData: SplitPaneDropData;
  rects: WorkspaceTabDropRects;
}): SplitDropZoneHover | null {
  const { overData, rects } = input;
  const centerX = rects.activeRect.left + rects.activeRect.width / 2;
  const centerY = rects.activeRect.top + rects.activeRect.height / 2;
  const relativeX = centerX - rects.overRect.left;
  const relativeY = centerY - rects.overRect.top;
  if (
    Number.isNaN(relativeX) ||
    Number.isNaN(relativeY) ||
    relativeX < 0 ||
    relativeX > rects.overRect.width ||
    relativeY < 0 ||
    relativeY > rects.overRect.height
  ) {
    return null;
  }
  return {
    paneId: overData.paneId,
    position: resolveSplitDropPosition({
      width: rects.overRect.width,
      height: rects.overRect.height,
      x: relativeX,
      y: relativeY,
    }),
  };
}

export function previewWorkspaceTabDrop(
  context: WorkspaceTabDragContextInput,
  drag: { active: unknown; over: unknown; rects: WorkspaceTabDropRects },
): WorkspaceTabDropPreview {
  const activeData = asWorkspaceTabDragData(drag.active);
  const overData = asDragOverData(drag.over);
  const { rects } = drag;
  if (
    !activeData ||
    !overData ||
    !acceptsWorkspaceTabDrop(context.allowCrossPane, activeData.paneId, overData) ||
    rects.overRect.width <= 0 ||
    rects.overRect.height <= 0
  ) {
    return NO_PREVIEW;
  }

  const activeTab = context.uiTabs.find((tab) => tab.tabId === activeData.tabId) ?? null;
  const destinationHost = overData.paneId === context.explorerSidebarPaneId ? "explorer" : "main";
  if (
    !activeTab ||
    !panelTargetSupportsHost(context.workspace.serverId, activeTab.target, destinationHost)
  ) {
    return NO_PREVIEW;
  }

  if (overData.kind === "workspace-tab") {
    return { pane: null, tab: computeTabOverDropPreview({ activeData, overData, rects, context }) };
  }
  return { pane: computePaneOverDropPreview({ overData, rects }), tab: null };
}

function applyTabDrop(
  context: WorkspaceTabDragContextInput,
  input: {
    activeData: WorkspaceTabDragData;
    overData: WorkspaceTabDragData;
    preview: TabDropPreview | null;
  },
): void {
  const { activeData, overData, preview } = input;
  const panesById = findPanes(context.layout);
  const sourcePane = panesById.get(activeData.paneId) ?? null;
  const targetPane = panesById.get(overData.paneId) ?? null;
  if (!sourcePane || !targetPane) {
    return;
  }

  const sourceTabs = getWorkspacePaneDescriptors({ pane: sourcePane, tabs: context.uiTabs });
  const targetTabs = getWorkspacePaneDescriptors({ pane: targetPane, tabs: context.uiTabs });
  const sourceIndex = sourceTabs.findIndex((tab) => tab.tabId === activeData.tabId);
  if (sourceIndex < 0 || preview?.paneId !== overData.paneId) {
    return;
  }

  if (activeData.paneId === overData.paneId) {
    if (sourceIndex !== preview.insertionIndex) {
      const nextTabs = arrayMove(sourceTabs, sourceIndex, preview.insertionIndex);
      context.onReorderTabsInPane(
        activeData.paneId,
        nextTabs.map((tab) => tab.tabId),
      );
    }
    return;
  }

  const nextTargetTabIds = targetTabs.map((tab) => tab.tabId);
  nextTargetTabIds.splice(preview.insertionIndex, 0, activeData.tabId);
  context.onMoveTabToPane(activeData.tabId, overData.paneId);
  context.onReorderTabsInPane(overData.paneId, nextTargetTabIds);
}

function applyPaneDrop(
  context: WorkspaceTabDragContextInput,
  input: {
    activeData: WorkspaceTabDragData;
    overData: SplitPaneDropData;
    preview: SplitDropZoneHover | null;
  },
): void {
  const { activeData, overData, preview } = input;
  if (preview?.paneId !== overData.paneId) {
    return;
  }
  if (preview.position === "center") {
    if (activeData.paneId !== overData.paneId) {
      context.onMoveTabToPane(activeData.tabId, overData.paneId);
    }
    return;
  }
  context.onSplitPane({
    tabId: activeData.tabId,
    targetPaneId: overData.paneId,
    position: preview.position,
  });
}

/** Reorders, moves or splits according to the preview shown when the tab was released. */
export function applyWorkspaceTabDrop(
  context: WorkspaceTabDragContextInput,
  drop: { active: unknown; over: unknown; preview: WorkspaceTabDropPreview },
): void {
  const activeData = asWorkspaceTabDragData(drop.active);
  const overData = asDragOverData(drop.over);
  if (
    !activeData ||
    !overData ||
    !acceptsWorkspaceTabDrop(context.allowCrossPane, activeData.paneId, overData)
  ) {
    return;
  }
  if (overData.kind === "workspace-tab") {
    applyTabDrop(context, { activeData, overData, preview: drop.preview.tab });
  } else {
    applyPaneDrop(context, { activeData, overData, preview: drop.preview.pane });
  }
}

/** One tab drag, for a platform's drag and drop to report into. */
export function useWorkspaceTabDragSession(input: WorkspaceTabDragContextInput) {
  const [activeDragTabId, setActiveDragTabId] = useState<string | null>(null);
  const [preview, setPreview] = useState(NO_PREVIEW);
  // A release can follow a move before React renders, so the drop reads the preview from here.
  const previewRef = useRef(NO_PREVIEW);

  const showPreview = useCallback((next: WorkspaceTabDropPreview) => {
    previewRef.current = next;
    setPreview(next);
  }, []);

  const start = useCallback(
    (active: unknown) => {
      setActiveDragTabId(asWorkspaceTabDragData(active)?.tabId ?? null);
      showPreview(NO_PREVIEW);
    },
    [showPreview],
  );
  const cancel = useCallback(() => {
    setActiveDragTabId(null);
    showPreview(NO_PREVIEW);
  }, [showPreview]);
  const hover = useStableEvent(
    (active: unknown, over: unknown, rects: WorkspaceTabDropRects | null) => {
      showPreview(rects ? previewWorkspaceTabDrop(input, { active, over, rects }) : NO_PREVIEW);
    },
  );
  const drop = useStableEvent((active: unknown, over: unknown) => {
    applyWorkspaceTabDrop(input, { active, over, preview: previewRef.current });
    cancel();
  });

  const context = useMemo(
    () => ({
      activeDragTabId,
      dropPreview: preview.pane,
      tabDropPreview: preview.tab,
      externalDndContext: true,
    }),
    [activeDragTabId, preview],
  );

  return { context, start, hover, drop, cancel };
}
