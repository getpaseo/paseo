import { expect, test } from "vitest";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { selectVisibleAgentIds } from "./visible-agent-ids";

test("selects only the active agent tab in every visible pane", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "left",
    root: {
      kind: "group",
      group: {
        id: "root",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          { kind: "pane", pane: { id: "left", tabIds: ["a", "hidden"], focusedTabId: "a" } },
          { kind: "pane", pane: { id: "right", tabIds: ["b"], focusedTabId: "b" } },
        ],
      },
    },
  };
  const tabs: WorkspaceTab[] = [
    { tabId: "a", target: { kind: "agent", agentId: "agent-a" }, createdAt: 1 },
    { tabId: "hidden", target: { kind: "agent", agentId: "agent-hidden" }, createdAt: 2 },
    { tabId: "b", target: { kind: "agent", agentId: "agent-b" }, createdAt: 3 },
  ];

  expect(
    selectVisibleAgentIds({ layout, tabs, routeFocused: true, focusedPaneOnly: false }),
  ).toEqual(["agent-a", "agent-b"]);
});

test("route blur publishes no viewed agents", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "main",
    root: { kind: "pane", pane: { id: "main", tabIds: ["a"], focusedTabId: "a" } },
  };
  const tabs: WorkspaceTab[] = [
    { tabId: "a", target: { kind: "agent", agentId: "agent-a" }, createdAt: 1 },
  ];

  expect(
    selectVisibleAgentIds({ layout, tabs, routeFocused: false, focusedPaneOnly: false }),
  ).toEqual([]);
});

test("compact and focus modes contribute only the focused pane", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "right",
    root: {
      kind: "group",
      group: {
        id: "root",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          { kind: "pane", pane: { id: "left", tabIds: ["a"], focusedTabId: "a" } },
          { kind: "pane", pane: { id: "right", tabIds: ["b"], focusedTabId: "b" } },
        ],
      },
    },
  };
  const tabs: WorkspaceTab[] = [
    { tabId: "a", target: { kind: "agent", agentId: "agent-a" }, createdAt: 1 },
    { tabId: "b", target: { kind: "agent", agentId: "agent-b" }, createdAt: 2 },
  ];

  expect(
    selectVisibleAgentIds({ layout, tabs, routeFocused: true, focusedPaneOnly: true }),
  ).toEqual(["agent-b"]);
});

test("pane retargeting replaces the viewed agent and duplicate panes collapse to one ID", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "left",
    root: {
      kind: "group",
      group: {
        id: "root",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          { kind: "pane", pane: { id: "left", tabIds: ["active"], focusedTabId: "active" } },
          { kind: "pane", pane: { id: "right", tabIds: ["duplicate"], focusedTabId: "duplicate" } },
        ],
      },
    },
  };
  const duplicateTabs: WorkspaceTab[] = [
    { tabId: "active", target: { kind: "agent", agentId: "agent-a" }, createdAt: 1 },
    { tabId: "duplicate", target: { kind: "agent", agentId: "agent-a" }, createdAt: 2 },
  ];
  const retargetedTabs: WorkspaceTab[] = [
    { tabId: "active", target: { kind: "agent", agentId: "agent-b" }, createdAt: 1 },
    { tabId: "duplicate", target: { kind: "agent", agentId: "agent-a" }, createdAt: 2 },
  ];

  expect({
    duplicate: selectVisibleAgentIds({
      layout,
      tabs: duplicateTabs,
      routeFocused: true,
      focusedPaneOnly: false,
    }),
    retargeted: selectVisibleAgentIds({
      layout,
      tabs: retargetedTabs,
      routeFocused: true,
      focusedPaneOnly: false,
    }),
  }).toEqual({ duplicate: ["agent-a"], retargeted: ["agent-a", "agent-b"] });
});

test("single-pane tablet includes its visible Explorer agent without including other splits", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "main",
    root: {
      kind: "group",
      group: {
        id: "root",
        direction: "horizontal",
        sizes: [0.5, 0.25, 0.25],
        children: [
          { kind: "pane", pane: { id: "main", tabIds: ["a"], focusedTabId: "a" } },
          { kind: "pane", pane: { id: "explorer", tabIds: ["b"], focusedTabId: "b" } },
          { kind: "pane", pane: { id: "other", tabIds: ["c"], focusedTabId: "c" } },
        ],
      },
    },
  };
  const tabs: WorkspaceTab[] = ["a", "b", "c"].map((id) => ({
    tabId: id,
    createdAt: 1,
    target: { kind: "agent", agentId: id },
  }));
  expect(
    selectVisibleAgentIds({
      layout,
      tabs,
      routeFocused: true,
      focusedPaneOnly: true,
      explorerPaneId: "explorer",
    }),
  ).toEqual(["a", "b"]);
});

// A phone's Explorer is an overlay; its pane stays hidden in the layout while it is open.
test("the shown Explorer contributes its chat even while its pane is hidden", () => {
  const layout: WorkspaceLayout = {
    focusedPaneId: "main",
    root: {
      kind: "group",
      group: {
        id: "root",
        direction: "horizontal",
        sizes: [0.78, 0.22],
        children: [
          { kind: "pane", pane: { id: "main", tabIds: ["a"], focusedTabId: "a" } },
          {
            kind: "pane",
            pane: { id: "explorer", tabIds: ["b"], focusedTabId: "b", hidden: true },
          },
        ],
      },
    },
  };
  const tabs: WorkspaceTab[] = [
    { tabId: "a", target: { kind: "agent", agentId: "agent-a" }, createdAt: 1 },
    { tabId: "b", target: { kind: "agent", agentId: "agent-b" }, createdAt: 2 },
  ];
  const compact = {
    layout,
    tabs,
    routeFocused: true,
    focusedPaneOnly: true,
    explorerPaneId: "explorer",
  };

  expect(selectVisibleAgentIds({ ...compact, explorerVisible: true })).toEqual([
    "agent-a",
    "agent-b",
  ]);
  expect(selectVisibleAgentIds({ ...compact, explorerVisible: false })).toEqual(["agent-a"]);
});
