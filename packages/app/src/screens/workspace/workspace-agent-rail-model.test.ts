import { describe, expect, it } from "vitest";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  mergePaneTabOrder,
  partitionPaneTabsForLayout,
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
