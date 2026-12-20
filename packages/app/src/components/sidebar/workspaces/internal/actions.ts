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

/**
 * A drag reports the visible rows in the dropped order, the moved key, and the visible order the
 * drag started from. The pre-gesture visible order is what a shared record has to reproduce: a row
 * the store never persisted still has a slot on screen, and publishing from the stored order alone
 * drops the move that crossed it.
 */
export function persistRowReorder(
  order: RowOrder,
  reorderedVisibleKeys: string[],
  movedKey: string,
  beforeVisibleKeys: string[],
): boolean {
  const orderStore = useSidebarOrderStore.getState();
  if (order.kind === "pins") {
    const currentOrder = orderStore.getPinnedWorkspaceOrder();
    if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
    orderStore.setPinnedWorkspaceOrder({
      keys: mergeWithRemainder({ currentOrder, reorderedVisibleKeys }),
      gesture: { userInitiated: true, movedKey, beforeVisibleKeys },
    });
    return true;
  }
  const currentOrder = orderStore.getWorkspaceOrder(order.viewKey);
  if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
  orderStore.setWorkspaceOrder(
    order.viewKey,
    mergeWithRemainder({ currentOrder, reorderedVisibleKeys }),
    { userInitiated: true, movedKey, beforeVisibleKeys },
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
