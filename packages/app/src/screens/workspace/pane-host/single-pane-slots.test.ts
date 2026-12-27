import { describe, expect, it } from "vitest";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { allocateSinglePaneSlots, type SinglePaneSlotAllocation } from "./single-pane-slots";

function agentTab(tabId: string): WorkspaceTabDescriptor {
  return tab(tabId, { kind: "agent", agentId: `agent-of-${tabId}` });
}

function draftTab(tabId: string): WorkspaceTabDescriptor {
  return tab(tabId, { kind: "draft", draftId: `draft-of-${tabId}` });
}

function terminalTab(tabId: string): WorkspaceTabDescriptor {
  return tab(tabId, { kind: "terminal", terminalId: `terminal-of-${tabId}` });
}

function tab(tabId: string, target: WorkspaceTabDescriptor["target"]): WorkspaceTabDescriptor {
  return { key: tabId, tabId, kind: target.kind, target, state: undefined };
}

interface Step {
  workspaceKey: string;
  tabs: WorkspaceTabDescriptor[];
  activeTabId: string;
}

/** Renders one pane host through `steps`, returning what it mounted after each. */
function present(...steps: Step[]): SinglePaneSlotAllocation[] {
  const allocations: SinglePaneSlotAllocation[] = [];
  let previous: SinglePaneSlotAllocation | null = null;
  for (const step of steps) {
    previous = allocateSinglePaneSlots(previous, step);
    allocations.push(previous);
  }
  return allocations;
}

function slotOf(allocation: SinglePaneSlotAllocation | undefined, tabId: string): string {
  const slot = allocation?.slots.find((candidate) => candidate.tab.tabId === tabId);
  if (!slot) throw new Error(`Tab ${tabId} is not mounted`);
  return slot.slotKey;
}

function slotKeys(allocation: SinglePaneSlotAllocation): string[] {
  return allocation.slots.map((slot) => slot.slotKey);
}

describe("allocateSinglePaneSlots", () => {
  it("keeps each retained tab in its own slot while switching tabs inside a workspace", () => {
    const tabs = [agentTab("a1"), terminalTab("a2"), agentTab("a3")];
    const [first, second, third] = present(
      { workspaceKey: "A", tabs: [tabs[0]!], activeTabId: "a1" },
      { workspaceKey: "A", tabs: [tabs[0]!, tabs[1]!], activeTabId: "a2" },
      { workspaceKey: "A", tabs, activeTabId: "a3" },
    );

    expect(slotOf(second, "a1")).toBe(slotOf(first, "a1"));
    expect(slotOf(third, "a1")).toBe(slotOf(first, "a1"));
    expect(slotOf(third, "a2")).toBe(slotOf(second, "a2"));
    expect(new Set(slotKeys(third!)).size).toBe(3);
  });

  it("hands the presented conversation's slot to the next workspace's conversation", () => {
    const [a, b] = present(
      { workspaceKey: "A", tabs: [agentTab("a1")], activeTabId: "a1" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
    );

    expect(slotOf(b, "b1")).toBe(slotOf(a, "a1"));
  });

  it("hands over the slot on screen, not one a hidden tab of the last workspace holds", () => {
    const tabs = [agentTab("a1"), agentTab("a2")];
    const [, a, b] = present(
      { workspaceKey: "A", tabs: [tabs[0]!], activeTabId: "a1" },
      { workspaceKey: "A", tabs, activeTabId: "a2" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
    );

    expect(slotOf(b, "b1")).toBe(slotOf(a, "a2"));
  });

  it("drops the last workspace's other tabs and gives the new ones their own slots", () => {
    const [a, b] = present(
      { workspaceKey: "A", tabs: [agentTab("a1"), terminalTab("a2")], activeTabId: "a1" },
      { workspaceKey: "B", tabs: [terminalTab("b0"), agentTab("b1")], activeTabId: "b1" },
    );

    expect(b!.slots.map((slot) => slot.tab.tabId)).toEqual(["b0", "b1"]);
    expect(slotOf(b, "b1")).toBe(slotOf(a, "a1"));
    expect(slotKeys(a!)).not.toContain(slotOf(b, "b0"));
  });

  it("treats drafts and agents as the same conversation slot", () => {
    const [a, b, c] = present(
      { workspaceKey: "A", tabs: [draftTab("a1")], activeTabId: "a1" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
      { workspaceKey: "C", tabs: [draftTab("c1")], activeTabId: "c1" },
    );

    expect(slotOf(b, "b1")).toBe(slotOf(a, "a1"));
    expect(slotOf(c, "c1")).toBe(slotOf(a, "a1"));
  });

  it("starts fresh when either side of the switch is not a conversation", () => {
    const [a, terminal, b] = present(
      { workspaceKey: "A", tabs: [agentTab("a1")], activeTabId: "a1" },
      { workspaceKey: "T", tabs: [terminalTab("t1")], activeTabId: "t1" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
    );

    expect(slotOf(terminal, "t1")).not.toBe(slotOf(a, "a1"));
    expect(slotOf(b, "b1")).not.toBe(slotOf(terminal, "t1"));
  });

  it("carries one slot through rapid switches across three workspaces and back", () => {
    const [a, b, c, back] = present(
      { workspaceKey: "A", tabs: [agentTab("a1")], activeTabId: "a1" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
      { workspaceKey: "C", tabs: [agentTab("c1")], activeTabId: "c1" },
      { workspaceKey: "A", tabs: [agentTab("a1")], activeTabId: "a1" },
    );

    const held = slotOf(a, "a1");
    expect([slotOf(b, "b1"), slotOf(c, "c1"), slotOf(back, "a1")]).toEqual([held, held, held]);
  });

  it("never gives two mounted tabs one slot, even when two workspaces share a tab id", () => {
    const shared = terminalTab("file");
    const [, , c] = present(
      { workspaceKey: "A", tabs: [agentTab("x")], activeTabId: "x" },
      { workspaceKey: "B", tabs: [agentTab("b1")], activeTabId: "b1" },
      { workspaceKey: "B", tabs: [agentTab("b1"), shared, agentTab("x")], activeTabId: "x" },
    );

    expect(new Set(slotKeys(c!)).size).toBe(3);
  });

  it("answers a repeated render with the same slots", () => {
    const step = { workspaceKey: "A", tabs: [agentTab("a1")], activeTabId: "a1" };
    const [first, second] = present(step, step);

    expect(slotKeys(second!)).toEqual(slotKeys(first!));
  });
});
