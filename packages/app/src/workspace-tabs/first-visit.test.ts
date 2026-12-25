import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  markWorkspaceArchiveUndoPending,
  settleWorkspaceArchiveIntent,
} from "@/contexts/session-workspace-upserts";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  collectAllTabs,
  DEFAULT_PANE_ID,
  findPaneById,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";
import {
  buildWorkspaceTabSnapshot,
  createWorkspaceAgentVisibilitySelector,
} from "./agent-visibility";
import { openFirstVisitTabs } from "./first-visit";
import { makeWorkspaceTabAgent } from "./testing";

const WORKSPACE = workspaceRef("srv-first-visit", "ws-1");

function agent(id: string, createdMinute: number, overrides: Partial<Agent> = {}): Agent {
  return makeWorkspaceTabAgent({
    id,
    serverId: WORKSPACE.serverId,
    workspaceId: WORKSPACE.workspaceId,
    createdAt: new Date(Date.UTC(2026, 2, 4, 0, createdMinute)),
    ...overrides,
  });
}

const AGENTS = [
  agent("second", 2),
  agent("first", 1),
  agent("child", 3, { parentAgentId: "first" }),
  agent("background", 4, { background: true }),
  agent("archived", 0, { archivedAt: new Date(Date.UTC(2026, 2, 5)) }),
  agent("elsewhere", 0, { workspaceId: "ws-2" }),
];

/** What the screen does after its first commit, with the terminals the host has listed by then. */
function reconcileAsScreen(terminalIds: string[] | null): void {
  useWorkspaceLayoutStore.getState().reconcileTabs(
    WORKSPACE.key,
    buildWorkspaceTabSnapshot({
      agentVisibility: createWorkspaceAgentVisibilitySelector(WORKSPACE)(
        useSessionStore.getState(),
      ),
      agentsHydrated: true,
      terminalsHydrated: terminalIds !== null,
      terminalsSettled: terminalIds !== null,
      knownTerminalIds: terminalIds ?? [],
      standaloneTerminalIds: terminalIds ?? [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
}

function openTabs() {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key];
  if (!layout) return null;
  return {
    tabIds: collectAllTabs(layout.root).map((tab) => tab.tabId),
    focusedPaneId: layout.focusedPaneId,
    focusedTabId: findPaneById(layout.root, DEFAULT_PANE_ID)?.focusedTabId,
  };
}

function forgetTabs(): void {
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    pendingOpenByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
  });
}

function seedAgents(agents: Agent[]): void {
  const sessions = useSessionStore.getState();
  sessions.initializeSession(WORKSPACE.serverId, null);
  sessions.setAgents(WORKSPACE.serverId, new Map(agents.map((entry) => [entry.id, entry])));
  sessions.setHasHydratedAgents(WORKSPACE.serverId, true);
}

describe("openFirstVisitTabs", () => {
  beforeEach(() => {
    forgetTabs();
    seedAgents(AGENTS);
  });

  afterEach(() => {
    forgetTabs();
    useSessionStore.getState().clearSession(WORKSPACE.serverId);
  });

  it("opens the workspace's agents with the first one showing", () => {
    openFirstVisitTabs(WORKSPACE);
    const tabs = openTabs();
    expect(tabs?.tabIds.slice(0, 2)).toEqual(["agent_first", "agent_second"]);
    expect(tabs?.focusedPaneId).toBe(DEFAULT_PANE_ID);
    expect(tabs?.focusedTabId).toBe("agent_first");
  });

  it.each([
    { name: "terminals still loading", terminalIds: null },
    { name: "no terminals", terminalIds: [] },
    { name: "terminals listed", terminalIds: ["t-2", "t-1"] },
  ])("ends with the tabs the screen alone would open: $name", ({ terminalIds }) => {
    reconcileAsScreen(terminalIds);
    const screenAlone = openTabs();
    forgetTabs();

    openFirstVisitTabs(WORKSPACE);
    reconcileAsScreen(terminalIds);
    expect(openTabs()).toEqual(screenAlone);
  });

  it("leaves a workspace without agents to the screen", () => {
    seedAgents([]);
    openFirstVisitTabs(WORKSPACE);
    expect(openTabs()).toBeNull();
  });

  it("waits for an archive undo to settle before opening agents", () => {
    const undo = markWorkspaceArchiveUndoPending(WORKSPACE);
    openFirstVisitTabs(WORKSPACE);
    const duringUndo = openTabs();
    settleWorkspaceArchiveIntent(undo);
    expect(duringUndo).toBeNull();

    openFirstVisitTabs(WORKSPACE);
    expect(openTabs()?.focusedTabId).toBe("agent_first");
  });

  it("leaves saved tabs alone", () => {
    const store = useWorkspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: WORKSPACE.key,
      target: { kind: "file", path: "README.md" },
      intent: "new",
      placement: FOCUSED_PANE_PLACEMENT,
    });
    const saved = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key];
    openFirstVisitTabs(WORKSPACE);
    expect(useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key]).toBe(saved);
  });

  it("lets a tab that is waiting to open go in first", () => {
    useWorkspaceLayoutStore.getState().deferOpenTab({
      workspaceKey: WORKSPACE.key,
      target: { kind: "agent", agentId: "second" },
      intent: "reveal",
      placement: FOCUSED_PANE_PLACEMENT,
    });
    openFirstVisitTabs(WORKSPACE);
    expect(openTabs()).toBeNull();
  });
});
