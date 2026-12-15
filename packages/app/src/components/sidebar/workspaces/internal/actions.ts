import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";
import type { Fold, RowOrder, SectionOrder } from "./types";

export function toggleSidebarFold(fold: Fold): void {
  const collapsed = useSidebarCollapsedSectionsStore.getState();
  switch (fold.kind) {
    case "pinned":
      collapsed.togglePinnedCollapsed();
      break;
    case "workspaces":
      collapsed.toggleWorkspacesCollapsed();
      break;
    case "project":
      collapsed.toggleProjectCollapsed(fold.viewKey);
      break;
    case "group":
      collapsed.toggleWorkspaceGroupCollapsed(fold.key);
      break;
  }
}

export function expandSidebarFold(fold: Fold): boolean {
  const sections = useSidebarCollapsedSectionsStore.getState();
  let collapsed: boolean;
  switch (fold.kind) {
    case "pinned":
      collapsed = sections.collapsedPinned;
      break;
    case "workspaces":
      collapsed = sections.collapsedWorkspaces;
      break;
    case "project":
      collapsed = sections.collapsedProjectKeys.has(fold.viewKey);
      break;
    case "group":
      collapsed = sections.collapsedWorkspaceGroupKeys.has(fold.key);
      break;
  }
  if (collapsed) toggleSidebarFold(fold);
  return collapsed;
}

export function persistRowReorder(order: RowOrder, reorderedVisibleKeys: string[]): boolean {
  const orderStore = useSidebarOrderStore.getState();
  if (order.kind === "pins") {
    const currentOrder = orderStore.getPinnedWorkspaceOrder();
    if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
    orderStore.setPinnedWorkspaceOrder(mergeWithRemainder({ currentOrder, reorderedVisibleKeys }));
    return true;
  }
  const currentOrder = orderStore.getWorkspaceOrder(order.viewKey);
  if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
  orderStore.setWorkspaceOrder(
    order.viewKey,
    mergeWithRemainder({ currentOrder, reorderedVisibleKeys }),
  );
  return true;
}

export function persistSectionReorder(
  order: SectionOrder,
  reorderedVisibleKeys: string[],
): boolean {
  if (order.kind !== "projects") return false;
  const orderStore = useSidebarOrderStore.getState();
  const currentOrder = orderStore.getProjectOrder();
  if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
  orderStore.setProjectOrder(mergeWithRemainder({ currentOrder, reorderedVisibleKeys }));
  return true;
}
