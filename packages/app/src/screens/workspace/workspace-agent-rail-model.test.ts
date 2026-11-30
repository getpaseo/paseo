import { describe, expect, it } from "vitest";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  mergePaneTabOrder,
  partitionPaneTabsForLayout,
  sortAgentTabsByRecency,
} from "@/screens/workspace/workspace-agent-rail-model";

function tab(tabId: string, kind: WorkspaceTabDescriptor["kind"]): WorkspaceTabDescriptor {
  return {
    key: `${kind}:${tabId}`,
    tabId,
    kind,
    target: { kind } as WorkspaceTabDescriptor["target"],
  };
}

const agentA = tab("agent-a", "agent");
const agentB = tab("agent-b", "agent");
const fileA = tab("file-a", "file");
const terminalA = tab("terminal-a", "terminal");

describe("partitionPaneTabsForLayout", () => {
  it("keeps every tab in the strip for the horizontal layout", () => {
    const result = partitionPaneTabsForLayout([fileA, agentA, terminalA], "horizontal");

    expect(result.railTabs).toEqual([]);
    expect(result.stripTabs).toEqual([fileA, agentA, terminalA]);
  });

  it("moves only agent tabs into the rail and preserves order", () => {
    const result = partitionPaneTabsForLayout([fileA, agentA, terminalA, agentB], "vertical");

    expect(result.railTabs).toEqual([agentA, agentB]);
    expect(result.stripTabs).toEqual([fileA, terminalA]);
  });

  it("returns an empty rail when the pane has no agent tabs", () => {
    const result = partitionPaneTabsForLayout([fileA, terminalA], "vertical");

    expect(result.railTabs).toEqual([]);
    expect(result.stripTabs).toEqual([fileA, terminalA]);
  });
});

describe("mergePaneTabOrder", () => {
  it("reorders the subset without moving the other tabs", () => {
    expect(
      mergePaneTabOrder(["file-a", "agent-a", "terminal-a", "agent-b"], ["agent-b", "agent-a"]),
    ).toEqual(["file-a", "agent-b", "terminal-a", "agent-a"]);
  });

  it("is a no-op when the subset keeps its order", () => {
    expect(mergePaneTabOrder(["agent-a", "file-a", "agent-b"], ["agent-a", "agent-b"])).toEqual([
      "agent-a",
      "file-a",
      "agent-b",
    ]);
  });

  it("keeps the original id when the subset is short", () => {
    expect(mergePaneTabOrder(["agent-a", "file-a", "agent-b"], ["agent-b"])).toEqual([
      "agent-a",
      "file-a",
      "agent-b",
    ]);
  });
});

describe("sortAgentTabsByRecency", () => {
  function agentTab(agentId: string): WorkspaceTabDescriptor {
    return {
      key: `agent:${agentId}`,
      tabId: agentId,
      kind: "agent",
      target: { kind: "agent", agentId },
    };
  }

  it("puts the most recently active agent first", () => {
    const tabs = [agentTab("a"), agentTab("b"), agentTab("c")];
    const result = sortAgentTabsByRecency(
      tabs,
      new Map([
        ["a", 100],
        ["b", 300],
        ["c", 200],
      ]),
    );
    expect(result.map((entry) => entry.tabId)).toEqual(["b", "c", "a"]);
  });

  it("keeps the original order for agents without activity", () => {
    const tabs = [agentTab("a"), agentTab("b"), agentTab("c")];
    const result = sortAgentTabsByRecency(tabs, new Map([["c", 50]]));
    expect(result.map((entry) => entry.tabId)).toEqual(["c", "a", "b"]);
  });
});
