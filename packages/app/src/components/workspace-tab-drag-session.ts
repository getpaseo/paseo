import { useMemo, useState, useSyncExternalStore } from "react";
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

export interface WorkspaceTabDragData {
  kind: "workspace-tab";
  paneId: string;
  tabId: string;
}

export interface SplitPaneDropData {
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

interface DropPreview {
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

const NO_PREVIEW: DropPreview = { pane: null, tab: null };
const EMPTY_LAYOUT = createWorkspaceLayoutWithExplorerSidebar();

/** Drag data arrives untyped from each platform's drag and drop. */
function isDragData(data: unknown, kind: string, ids: string[]): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    Reflect.get(data, "kind") === kind &&
    ids.every((id) => typeof Reflect.get(data, id) === "string")
  );
}

function isWorkspaceTabDragData(data: unknown): data is WorkspaceTabDragData {
  return isDragData(data, "workspace-tab", ["paneId", "tabId"]);
}

function isSplitPaneDropData(data: unknown): data is SplitPaneDropData {
  return isDragData(data, "split-pane-drop", ["paneId"]);
}

function asWorkspaceTabDragData(data: unknown): WorkspaceTabDragData | undefined {
  return isWorkspaceTabDragData(data) ? data : undefined;
}

function asDragOverData(data: unknown): WorkspaceTabDragData | SplitPaneDropData | undefined {
  if (isWorkspaceTabDragData(data)) return data;
  if (isSplitPaneDropData(data)) return data;
  return undefined;
}

type PaneIndex = Map<string, SplitPane>;

function indexPanes(layout: WorkspaceLayout | null): PaneIndex {
  return new Map(collectAllPanes((layout ?? EMPTY_LAYOUT).root).map((pane) => [pane.id, pane]));
}

function computeTabOverDropPreview(input: {
  activeData: WorkspaceTabDragData;
  overData: WorkspaceTabDragData;
  rects: WorkspaceTabDropRects;
  context: WorkspaceTabDragContextInput;
  panes: PaneIndex;
}): TabDropPreview | null {
  const { activeData, overData, rects, context, panes } = input;
  const targetPane = panes.get(overData.paneId) ?? null;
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

function previewDrop(input: {
  context: WorkspaceTabDragContextInput;
  panes: PaneIndex;
  activeData: WorkspaceTabDragData;
  over: unknown;
  rects: WorkspaceTabDropRects;
}): DropPreview {
  const { context, panes, activeData, rects } = input;
  const overData = asDragOverData(input.over);
  if (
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
    return {
      pane: null,
      tab: computeTabOverDropPreview({ activeData, overData, rects, context, panes }),
    };
  }
  return { pane: computePaneOverDropPreview({ overData, rects }), tab: null };
}

function applyTabDrop(
  context: WorkspaceTabDragContextInput,
  input: {
    panes: PaneIndex;
    activeData: WorkspaceTabDragData;
    overData: WorkspaceTabDragData;
    preview: TabDropPreview | null;
  },
): void {
  const { panes, activeData, overData, preview } = input;
  const sourcePane = panes.get(activeData.paneId) ?? null;
  const targetPane = panes.get(overData.paneId) ?? null;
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

/** Reorders, moves or splits according to the preview. */
function applyDrop(input: {
  context: WorkspaceTabDragContextInput;
  panes: PaneIndex;
  activeData: WorkspaceTabDragData;
  over: unknown;
  preview: DropPreview;
}): void {
  const { context, panes, activeData, preview } = input;
  const overData = asDragOverData(input.over);
  if (!overData || !acceptsWorkspaceTabDrop(context.allowCrossPane, activeData.paneId, overData)) {
    return;
  }
  if (overData.kind === "workspace-tab") {
    applyTabDrop(context, { panes, activeData, overData, preview: preview.tab });
  } else {
    applyPaneDrop(context, { activeData, overData, preview: preview.pane });
  }
}

/** What a drag shows: the tab being dragged and where it would land. */
export interface WorkspaceTabDragSnapshot {
  activeDragTabId: string | null;
  dropPreview: SplitDropZoneHover | null;
  tabDropPreview: TabDropPreview | null;
}

const IDLE: WorkspaceTabDragSnapshot = {
  activeDragTabId: null,
  dropPreview: null,
  tabDropPreview: null,
};

/**
 * One tab drag at a time, for a platform's drag and drop to report into. `release` reorders, moves
 * or splits. Pass it `rects` when the release knows its own geometry; without them it takes the
 * last position hovered.
 */
export function createWorkspaceTabDragSession(readInput: () => WorkspaceTabDragContextInput) {
  let carried: WorkspaceTabDragData | undefined;
  let snapshot = IDLE;
  let index: { layout: WorkspaceLayout | null; panes: PaneIndex } | undefined;
  const listeners = new Set<() => void>();

  function panesOf(layout: WorkspaceLayout | null): PaneIndex {
    if (!index || index.layout !== layout) {
      index = { layout, panes: indexPanes(layout) };
    }
    return index.panes;
  }

  function publish(next: WorkspaceTabDragSnapshot) {
    if (
      next.activeDragTabId === snapshot.activeDragTabId &&
      next.dropPreview === snapshot.dropPreview &&
      next.tabDropPreview === snapshot.tabDropPreview
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function previewAt(over: unknown, rects: WorkspaceTabDropRects): DropPreview {
    if (!carried) return NO_PREVIEW;
    const context = readInput();
    const panes = panesOf(context.layout);
    return previewDrop({ context, panes, activeData: carried, over, rects });
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    start(active: unknown): void {
      carried = asWorkspaceTabDragData(active);
      publish({ ...IDLE, activeDragTabId: carried?.tabId ?? null });
    },
    hover(over: unknown, rects: WorkspaceTabDropRects | null): void {
      const preview = rects ? previewAt(over, rects) : NO_PREVIEW;
      publish({ ...snapshot, dropPreview: preview.pane, tabDropPreview: preview.tab });
    },
    release(over: unknown, rects?: WorkspaceTabDropRects): void {
      const activeData = carried;
      const preview = rects
        ? previewAt(over, rects)
        : { pane: snapshot.dropPreview, tab: snapshot.tabDropPreview };
      carried = undefined;
      publish(IDLE);
      if (!activeData) return;
      const context = readInput();
      const panes = panesOf(context.layout);
      applyDrop({ context, panes, activeData, over, preview });
    },
    cancel(): void {
      carried = undefined;
      publish(IDLE);
    },
  };
}

export type WorkspaceTabDragSession = ReturnType<typeof createWorkspaceTabDragSession>;

export function useWorkspaceTabDragSession(input: WorkspaceTabDragContextInput) {
  const readInput = useStableEvent(() => input);
  const [session] = useState(() => createWorkspaceTabDragSession(readInput));
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const context = useMemo(() => ({ ...snapshot, externalDndContext: true }), [snapshot]);
  return { context, session };
}
