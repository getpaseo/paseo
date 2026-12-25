import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  navigateToLastWorkspace,
  navigateToWorkspace,
  type NavigateToLastWorkspaceDeps,
  type NavigateToWorkspaceDeps,
} from "./navigation";
import type { WorkspaceDescriptor } from "@/stores/session-store";

interface RecordedTab {
  workspaceKey: string;
  target: WorkspaceTabTarget;
  pin: boolean;
}

function createFakeDeps(overrides: Partial<NavigateToWorkspaceDeps> = {}) {
  const navigations: string[] = [];
  const openedTabs: RecordedTab[] = [];
  const deferredTabs: unknown[] = [];
  const revealed: Array<string | null> = [];
  const deps: NavigateToWorkspaceDeps = {
    revealTab: (_key, tabId) => {
      revealed.push(tabId);
    },
    revealWorkspace: () => {
      revealed.push(null);
    },
    openFirstVisitTabs: () => {},
    deferOpenTab: (input) => {
      deferredTabs.push(input);
      return null;
    },
    getSessionWorkspaces: () => null,
    isWorkspaceLayoutHydrated: () => true,
    openTab: ({ workspaceKey, target, pin = false }) => {
      openedTabs.push({ workspaceKey, target, pin });
      return target.kind === "agent" ? target.agentId : null;
    },
    navigateToRoute: (route) => navigations.push(route),
    ...overrides,
  };
  return { deps, navigations, openedTabs, deferredTabs, revealed };
}

function createLastSelectionDeps(
  initial: ActiveWorkspaceSelection | null,
  overrides: Partial<NavigateToWorkspaceDeps> = {},
): {
  deps: NavigateToLastWorkspaceDeps;
  navigations: string[];
  rememberSelection: (selection: ActiveWorkspaceSelection) => void;
} {
  let lastSelection = initial;
  const base = createFakeDeps(overrides);
  return {
    deps: { ...base.deps, getLastWorkspaceSelection: () => lastSelection },
    navigations: base.navigations,
    rememberSelection: (selection) => {
      lastSelection = selection;
    },
  };
}

describe("workspace navigation", () => {
  it("reveals even a current workspace without agents", () => {
    const { deps, revealed } = createFakeDeps();
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace" }, deps);
    expect(revealed).toEqual([null]);
  });

  it("returns to the sidebar without revealing workspace content first", () => {
    const surfaces: (string | undefined)[] = [];
    let clearedSidebarReturn = 0;
    const { deps, navigations } = createFakeDeps({
      revealWorkspace: (_workspaceKey, surface) => surfaces.push(surface),
      clearSettingsSidebarReturn: () => {
        clearedSidebarReturn += 1;
      },
    });
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace", surface: "sidebar" }, deps);
    expect(surfaces).toEqual(["sidebar"]);
    expect(clearedSidebarReturn).toBe(0);
    expect(navigations).toEqual(["/h/server/workspace/workspace"]);
  });

  it("clears any pending Settings sidebar return on explicit workspace navigation", () => {
    const workspace = { id: "workspace" } as WorkspaceDescriptor;
    let clearedSidebarReturn = 0;
    const { deps } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
      clearSettingsSidebarReturn: () => {
        clearedSidebarReturn += 1;
      },
    });
    navigateToWorkspace(
      { serverId: "server", workspaceId: "workspace", target: { kind: "agent", agentId: "root" } },
      deps,
    );
    expect(clearedSidebarReturn).toBe(1);
  });

  it("reveals an explicit target after opening instead of forcing center", () => {
    const workspace = { id: "workspace" } as WorkspaceDescriptor;
    const { deps, revealed } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });
    navigateToWorkspace(
      { serverId: "server", workspaceId: "workspace", target: { kind: "agent", agentId: "root" } },
      deps,
    );
    expect(revealed).toEqual(["root"]);
  });

  it("reports when no last workspace is known", () => {
    const { deps } = createLastSelectionDeps(null);

    expect(navigateToLastWorkspace(deps)).toBe(false);
  });

  it("navigates to a workspace route without persisting pre-commit", () => {
    const { deps, navigations } = createFakeDeps();

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
  });

  it("reveals the workspace without choosing a different tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(openedTabs).toEqual([]);
  });

  describe("first visit tabs", () => {
    const workspace = { id: "workspace-a" } as WorkspaceDescriptor;
    const input = { serverId: "server-1", workspaceId: workspace.id };

    /** What each navigation did to the workspace's tabs and the route, in order. */
    function recordSteps(overrides: Partial<NavigateToWorkspaceDeps> = {}) {
      const steps: string[] = [];
      const { deps } = createFakeDeps({
        getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
        openFirstVisitTabs: (ref) => steps.push(`open ${ref.key}`),
        revealWorkspace: () => steps.push("reveal"),
        navigateToRoute: () => steps.push("route"),
        ...overrides,
      });
      return { deps, steps };
    }

    it("opens before the route mounts the workspace's screen", () => {
      const { deps, steps } = recordSteps();
      navigateToWorkspace(input, deps);
      expect(steps).toEqual(["reveal", "open server-1:workspace-a", "route"]);
    });

    it("leaves them to the screen while saved tabs are still loading", () => {
      const { deps, steps } = recordSteps({ isWorkspaceLayoutHydrated: () => false });
      navigateToWorkspace(input, deps);
      expect(steps).toEqual(["reveal", "route"]);
    });

    it("leaves them to the screen for a workspace the host has not listed", () => {
      const { deps, steps } = recordSteps({ getSessionWorkspaces: () => new Map() });
      navigateToWorkspace(input, deps);
      expect(steps).toEqual(["reveal", "route"]);
    });

    it("opens only the tab a navigation asks for", () => {
      const { deps, steps } = recordSteps();
      navigateToWorkspace({ ...input, target: { kind: "agent", agentId: "root" } }, deps);
      expect(steps).toEqual(["route"]);
    });
  });

  it("opens an explicitly requested tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
        pin: false,
      },
    ]);
  });

  it("carries a request for a tab through a deferred open", () => {
    const { deps, deferredTabs } = createFakeDeps({ getSessionWorkspaces: () => new Map() });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
        asTab: true,
      },
      deps,
    );

    expect(deferredTabs[0]).toMatchObject({ asTab: true });
  });

  it("defers an agent tab until a missing workspace is recovered", () => {
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map(),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("defers an agent tab until persisted workspace layout has hydrated", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
      isWorkspaceLayoutHydrated: () => false,
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
        pin: true,
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("navigates to the last workspace once a selection has been remembered", () => {
    const { deps, navigations, rememberSelection } = createLastSelectionDeps(null);

    rememberSelection({ serverId: "server-1", workspaceId: "workspace-a" });

    expect(navigateToLastWorkspace(deps)).toBe(true);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
  });

  it("invokes beforeNavigate synchronously at entry before touching settings return, layout, or route", () => {
    const order: string[] = [];
    const { deps } = createLastSelectionDeps(null);
    const instrumentedDeps = {
      ...deps,
      beforeNavigate: () => order.push("beforeNavigate"),
      clearSettingsSidebarReturn: () => order.push("clearSettingsSidebarReturn"),
      revealWorkspace: () => order.push("revealWorkspace"),
      navigateToRoute: () => order.push("navigateToRoute"),
    };

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, instrumentedDeps);

    expect(order).toEqual([
      "beforeNavigate",
      "clearSettingsSidebarReturn",
      "revealWorkspace",
      "navigateToRoute",
    ]);
  });
});
