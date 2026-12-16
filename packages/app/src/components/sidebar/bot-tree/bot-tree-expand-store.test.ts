import { beforeEach, describe, expect, it } from "vitest";
import {
  agentExpandKey,
  projectExpandKey,
  resetBotTreeExpandStore,
  useBotTreeExpandStore,
} from "./bot-tree-expand-store";

const ancestor = { botId: "docs", projectKey: "proj", agentKey: "agent" };

describe("useBotTreeExpandStore.expandAncestors", () => {
  beforeEach(() => {
    resetBotTreeExpandStore();
  });

  it("expands every ancestor key", () => {
    useBotTreeExpandStore.getState().expandAncestors([ancestor]);
    const state = useBotTreeExpandStore.getState();
    expect(state.expandedBotIds.has("docs")).toBe(true);
    expect(state.expandedProjectKeys.has(projectExpandKey("docs", "proj"))).toBe(true);
    expect(state.expandedAgentKeys.has(agentExpandKey("docs", "proj", "agent"))).toBe(true);
  });

  it("keeps existing expansions when adding new ones", () => {
    useBotTreeExpandStore.getState().expandAncestors([ancestor]);
    const before = useBotTreeExpandStore.getState();
    useBotTreeExpandStore
      .getState()
      .expandAncestors([{ botId: "other", projectKey: "p2", agentKey: "a2" }]);
    const after = useBotTreeExpandStore.getState();
    expect(after.expandedAgentKeys.has(agentExpandKey("docs", "proj", "agent"))).toBe(true);
    expect(after.expandedAgentKeys.has(agentExpandKey("other", "p2", "a2"))).toBe(true);
    expect(after.expandedBotIds.has("docs")).toBe(true);
    expect(after.expandedBotIds).not.toBe(before.expandedBotIds);
  });

  it("returns the same state reference when nothing changes", () => {
    useBotTreeExpandStore.getState().expandAncestors([ancestor]);
    const first = useBotTreeExpandStore.getState();
    useBotTreeExpandStore.getState().expandAncestors([ancestor]);
    const second = useBotTreeExpandStore.getState();
    expect(Object.is(second, first)).toBe(true);
    expect(Object.is(second.expandedBotIds, first.expandedBotIds)).toBe(true);
    expect(Object.is(second.expandedProjectKeys, first.expandedProjectKeys)).toBe(true);
    expect(Object.is(second.expandedAgentKeys, first.expandedAgentKeys)).toBe(true);
  });

  it("leaves state untouched for empty input", () => {
    const before = useBotTreeExpandStore.getState();
    useBotTreeExpandStore.getState().expandAncestors([]);
    expect(Object.is(useBotTreeExpandStore.getState(), before)).toBe(true);
  });
});
