import { beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  MAX_NAVIGATION_HISTORY_ENTRIES,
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
});
