import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

export interface SinglePaneSlot {
  /** The React key of the mounted panel. */
  slotKey: string;
  tab: WorkspaceTabDescriptor;
}

export interface SinglePaneSlotAllocation {
  workspaceKey: string;
  slots: readonly SinglePaneSlot[];
  /** The slot of the conversation on screen, which the next workspace's conversation takes over. */
  conversationSlotKey: string | null;
  createdSlots: number;
}

export function isConversationTab(tab: WorkspaceTabDescriptor): boolean {
  return tab.target.kind === "agent" || tab.target.kind === "draft";
}

/**
 * Gives every mounted tab of a pane host the slot it renders in.
 *
 * Inside one workspace a tab keeps its slot, so a retained panel stays mounted. A host that takes
 * another workspace in place hands the on-screen conversation's slot to the next conversation, so
 * the composer around it stays mounted. Every other panel mounts fresh.
 */
export function allocateSinglePaneSlots(
  previous: SinglePaneSlotAllocation | null,
  input: {
    workspaceKey: string;
    tabs: readonly WorkspaceTabDescriptor[];
    activeTabId: string | null;
  },
): SinglePaneSlotAllocation {
  const { workspaceKey, tabs, activeTabId } = input;
  const heldSlotKeys = new Map<string, string>();
  if (previous?.workspaceKey === workspaceKey) {
    for (const slot of previous.slots) heldSlotKeys.set(slot.tab.tabId, slot.slotKey);
  } else if (previous?.conversationSlotKey) {
    const next = tabs.find((tab) => tab.tabId === activeTabId);
    if (next && isConversationTab(next)) {
      heldSlotKeys.set(next.tabId, previous.conversationSlotKey);
    }
  }

  let createdSlots = previous?.createdSlots ?? 0;
  const slots = tabs.map((tab) => ({
    slotKey: heldSlotKeys.get(tab.tabId) ?? `pane-slot-${createdSlots++}`,
    tab,
  }));
  const active = slots.find((slot) => slot.tab.tabId === activeTabId);

  return {
    workspaceKey,
    slots,
    conversationSlotKey: active && isConversationTab(active.tab) ? active.slotKey : null,
    createdSlots,
  };
}
