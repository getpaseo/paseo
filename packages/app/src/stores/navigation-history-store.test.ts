import { beforeEach, describe, expect, it } from "vitest";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  MAX_NAVIGATION_HISTORY_ENTRIES,
  isNavigationHistoryEntryAvailable,
  useNavigationHistoryStore,
  type NavigationHistoryEntry,
} from "./navigation-history-store";

function entry(
  index: number,
  target: WorkspaceTabTarget = { kind: "agent", agentId: `agent-${index}` },
): NavigationHistoryEntry {
  return {
    serverId: "srv",
    workspaceId: "ws-1",
    tabId: target.kind === "agent" ? `agent_${target.agentId}` : `tab-${index}`,
    target,
  };
}

function readEntries(): NavigationHistoryEntry[] {
  return useNavigationHistoryStore.getState().entries;
}

function recordAll(entries: readonly NavigationHistoryEntry[]): void {
  const store = useNavigationHistoryStore.getState();
  for (const item of entries) store.record(item);
}

describe("navigation history store", () => {
  beforeEach(() => {
    useNavigationHistoryStore.getState().clear();
  });

  it("records visits in order", () => {
    recordAll([entry(1), entry(2), entry(3)]);

    expect(readEntries().map((item) => item.tabId)).toEqual([
      "agent_agent-1",
      "agent_agent-2",
      "agent_agent-3",
    ]);
    expect(useNavigationHistoryStore.getState().index).toBe(2);
  });

  it("drops consecutive duplicates but keeps a revisited tab as a new visit", () => {
    const first = entry(1);
    recordAll([first, first, entry(2), first]);

    expect(readEntries().map((item) => item.tabId)).toEqual([
      "agent_agent-1",
      "agent_agent-2",
      "agent_agent-1",
    ]);
    expect(useNavigationHistoryStore.getState().index).toBe(2);
  });

  it("moves back and forward and does not record the replayed destination", () => {
    recordAll([entry(1), entry(2), entry(3)]);
    const store = useNavigationHistoryStore.getState();

    expect(store.back()?.tabId).toBe("agent_agent-2");
    store.record(entry(2));
    expect(readEntries()).toHaveLength(3);
    expect(useNavigationHistoryStore.getState().index).toBe(1);

    expect(store.back()?.tabId).toBe("agent_agent-1");
    expect(store.back()).toBeNull();

    expect(store.forward()?.tabId).toBe("agent_agent-2");
    expect(useNavigationHistoryStore.getState().index).toBe(1);
  });

  it("truncates the forward stack when a new tab is visited after going back", () => {
    recordAll([entry(1), entry(2), entry(3)]);
    const store = useNavigationHistoryStore.getState();

    store.back();

    store.record(entry(4));

    expect(readEntries().map((item) => item.tabId)).toEqual([
      "agent_agent-1",
      "agent_agent-2",
      "agent_agent-4",
    ]);
    expect(store.forward()).toBeNull();
  });

  it("updates the current entry when its tab is retargeted", () => {
    const store = useNavigationHistoryStore.getState();
    store.record(entry(1));

    store.record({
      ...entry(1),
      target: { kind: "file", path: "/repo/src/app.ts" },
    });

    expect(readEntries()).toHaveLength(1);
    expect(readEntries()[0]?.target).toEqual({ kind: "file", path: "/repo/src/app.ts" });
  });

  it("drops the oldest visits past the limit", () => {
    recordAll(
      Array.from({ length: MAX_NAVIGATION_HISTORY_ENTRIES + 5 }, (_, index) => entry(index)),
    );

    const entries = readEntries();
    expect(entries).toHaveLength(MAX_NAVIGATION_HISTORY_ENTRIES);
    expect(entries[0]?.tabId).toBe("agent_agent-5");
    expect(entries.at(-1)?.tabId).toBe(`agent_agent-${MAX_NAVIGATION_HISTORY_ENTRIES + 4}`);
    expect(useNavigationHistoryStore.getState().index).toBe(MAX_NAVIGATION_HISTORY_ENTRIES - 1);
  });

  it("prunes closed tabs before navigating without losing the current entry", () => {
    recordAll([entry(1), entry(2), entry(3)]);
    const store = useNavigationHistoryStore.getState();

    store.prune((item) => item.tabId !== "agent_agent-2");

    expect(readEntries().map((item) => item.tabId)).toEqual(["agent_agent-1", "agent_agent-3"]);
    expect(useNavigationHistoryStore.getState().index).toBe(1);
    expect(store.back()?.tabId).toBe("agent_agent-1");
  });

  it("points at the nearest forward entry when the current tab was pruned", () => {
    recordAll([entry(1), entry(2), entry(3)]);
    const store = useNavigationHistoryStore.getState();
    store.back();
    expect(useNavigationHistoryStore.getState().index).toBe(1);

    store.prune((item) => item.tabId !== "agent_agent-2");

    expect(readEntries().map((item) => item.tabId)).toEqual(["agent_agent-1", "agent_agent-3"]);
    expect(useNavigationHistoryStore.getState().index).toBe(1);
  });

  it("ignores the new-tab launcher but records drafts", () => {
    const store = useNavigationHistoryStore.getState();
    store.record({ ...entry(1), target: { kind: "new_tab" } });
    store.record({
      ...entry(2),
      target: { kind: "draft", draftId: "draft-1" },
      tabId: "draft-1",
    });

    expect(readEntries().map((item) => item.tabId)).toEqual(["draft-1"]);
  });

  it("clears a pending replay when the user visits a different tab first", () => {
    recordAll([entry(1), entry(2)]);
    const store = useNavigationHistoryStore.getState();

    store.back();
    store.record(entry(3));

    expect(readEntries().map((item) => item.tabId)).toEqual(["agent_agent-1", "agent_agent-3"]);
    expect(useNavigationHistoryStore.getState().pendingReplayKey).toBeNull();
  });

  it("merges entries that become adjacent when the tab between them closes", () => {
    recordAll([entry(1), entry(2), entry(1)]);
    const store = useNavigationHistoryStore.getState();

    store.prune((item) => item.tabId !== "agent_agent-2");

    expect(readEntries().map((item) => item.tabId)).toEqual(["agent_agent-1"]);
    expect(useNavigationHistoryStore.getState().index).toBe(0);
    expect(store.back()).toBeNull();
  });

  it("ignores a superseded replay destination after a quick second back", () => {
    recordAll([entry(1), entry(2), entry(3), entry(4)]);
    const store = useNavigationHistoryStore.getState();

    store.back();
    store.back();

    store.record(entry(3));

    expect(readEntries()).toHaveLength(4);
    expect(useNavigationHistoryStore.getState().index).toBe(1);
    expect(useNavigationHistoryStore.getState().pendingReplayKey).toBe(
      "srv\u0000ws-1\u0000agent_agent-2",
    );

    store.record(entry(2));

    expect(readEntries()).toHaveLength(4);
    expect(useNavigationHistoryStore.getState().pendingReplayKey).toBeNull();
  });

  it("treats a tab whose target was replaced in place as unavailable", () => {
    const workspaceKey = "srv:ws-availability";
    const layout = useWorkspaceLayoutStore.getState();
    const tabId = layout.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/a.md" },
      intent: "reveal",
    });
    expect(tabId).toBeTruthy();
    const tab = layout
      .getWorkspaceTabs(workspaceKey)
      .find((candidate) => candidate.tabId === tabId);
    expect(tab).toBeTruthy();

    const historyEntry: NavigationHistoryEntry = {
      serverId: "srv",
      workspaceId: "ws-availability",
      tabId: tabId!,
      target: tab!.target,
    };
    expect(isNavigationHistoryEntryAvailable(historyEntry)).toBe(true);

    layout.replaceTab(workspaceKey, tabId!, { kind: "file", path: "/repo/b.md" });

    expect(isNavigationHistoryEntryAvailable(historyEntry)).toBe(false);
  });

  it("prunes immediately when the layout drops a tab", () => {
    const workspaceKey = "srv:ws-prune";
    const layout = useWorkspaceLayoutStore.getState();
    const firstTabId = layout.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/first.md" },
      intent: "reveal",
    });
    const secondTabId = layout.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/second.md" },
      intent: "reveal",
    });
    expect(firstTabId).toBeTruthy();
    expect(secondTabId).toBeTruthy();

    const readEntry = (tabId: string): NavigationHistoryEntry => {
      const tab = layout
        .getWorkspaceTabs(workspaceKey)
        .find((candidate) => candidate.tabId === tabId);
      if (!tab) throw new Error(`missing tab ${tabId}`);
      return {
        serverId: "srv",
        workspaceId: "ws-prune",
        tabId,
        target: tab.target,
      };
    };

    recordAll([readEntry(firstTabId!), readEntry(secondTabId!)]);
    expect(useNavigationHistoryStore.getState().index).toBe(1);

    layout.closeTab(workspaceKey, firstTabId!);

    expect(readEntries().map((item) => item.tabId)).toEqual([secondTabId]);
    expect(useNavigationHistoryStore.getState().index).toBe(0);
  });
});
