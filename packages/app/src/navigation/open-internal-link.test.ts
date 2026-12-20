import { describe, expect, it, vi } from "vitest";
import { getPreferredPluginContributionHost } from "@/plugins/contribution-host";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { installTestPlugins } from "@/plugins/testing";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store/navigation";
import { resolveNavigateToAgent } from "@/utils/navigate-to-agent/resolve";
import { openInternalLink, type InternalLinkNavigatorDeps } from "./open-internal-link";

function createDeps(): InternalLinkNavigatorDeps {
  return {
    openAgent: vi.fn(),
    openWorkspace: vi.fn(),
    navigateRoute: vi.fn(),
  };
}

describe("openInternalLink", () => {
  it("delegates agent targets to navigateToAgent", () => {
    const deps = createDeps();
    openInternalLink({ kind: "agent", serverId: "srv-1", agentId: "agent-2" }, deps);
    expect(deps.openAgent).toHaveBeenCalledWith({
      serverId: "srv-1",
      agentId: "agent-2",
      pin: true,
    });
    expect(deps.openWorkspace).not.toHaveBeenCalled();
    expect(deps.navigateRoute).not.toHaveBeenCalled();
  });

  it("delegates workspace targets to navigateToWorkspace and decodes b64 workspace IDs", () => {
    const deps = createDeps();
    openInternalLink({ kind: "workspace", serverId: "srv-1", workspaceId: "ws-42" }, deps);
    expect(deps.openWorkspace).toHaveBeenCalledWith({ serverId: "srv-1", workspaceId: "ws-42" });

    openInternalLink(
      { kind: "workspace", serverId: "srv-1", workspaceId: "b64_L3RtcC9yZXBv" },
      deps,
    );
    expect(deps.openWorkspace).toHaveBeenLastCalledWith({
      serverId: "srv-1",
      workspaceId: "/tmp/repo",
    });
  });

  it("opens only contributions registered by the plugin on the requested host", () => {
    const deps = createDeps();
    const target = {
      kind: "plugin-surface",
      serverId: "srv",
      pluginId: "bots",
      surfaceKind: "surface",
      surfaceId: "bot",
      params: { botId: "bot 2" },
    } as const;
    const clientBundle = `(function() {
      return { default(plugin) {
        plugin.addSurface("bot", () => null);
        plugin.addSidebarItem({ id: "inbox", title: "Bots", icon: "Blocks", surface: "bot" });
        return () => {};
      } };
    })`;
    const installed = installTestPlugins([{ id: "bots", clientBundle }], "srv");
    try {
      openInternalLink({ ...target, serverId: "other" }, deps);
      openInternalLink({ ...target, pluginId: "other" }, deps);
      openInternalLink({ ...target, surfaceId: "inbox" }, deps);
      openInternalLink({ ...target, surfaceKind: "sidebar" }, deps);
      expect(deps.navigateRoute).not.toHaveBeenCalled();
      expect(getPreferredPluginContributionHost("bots/screens")).toBeNull();

      openInternalLink(target, deps);
      expect(deps.navigateRoute).toHaveBeenCalledWith(
        "/h/srv/plugin/bots/surface/bot?param.botId=bot%202",
      );
      expect(getPreferredPluginContributionHost("bots/screens")).toBe("srv");

      openInternalLink({ ...target, surfaceKind: "sidebar", surfaceId: "inbox" }, deps);
      expect(deps.navigateRoute).toHaveBeenLastCalledWith(
        "/h/srv/plugin/bots/sidebar/inbox?param.botId=bot%202",
      );
      expect(getPreferredPluginContributionHost("bots/sidebar/inbox")).toBe("srv");

      pluginExecutionApprovals.setDecision("srv", "bots", "declined");
      pluginRegistry.pruneDisallowed("srv");
      openInternalLink(target, deps);
      expect(deps.navigateRoute).toHaveBeenCalledTimes(2);
    } finally {
      installed.clear();
    }
    openInternalLink(target, deps);
    expect(deps.navigateRoute).toHaveBeenCalledTimes(2);
  });

  it("navigates static top-level routes directly", () => {
    const deps = createDeps();
    openInternalLink({ kind: "route", route: "/settings/general" }, deps);
    expect(deps.navigateRoute).toHaveBeenCalledWith("/settings/general");
  });

  it("keeps the tab of an archived agent open after the layout reconciles", () => {
    const layoutStore = createWorkspaceLayoutStore(undefined, {
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    });
    const workspaceKey = "srv-1:ws-1";
    const openAgentThroughRealNavigation: InternalLinkNavigatorDeps["openAgent"] = (input) => {
      resolveNavigateToAgent(input, {
        readAgentNavTarget: () => ({ agentWorkspaceId: "ws-1" }),
        navigateToHostAgent: () => {},
        navigateToWorkspace: (workspaceInput) =>
          navigateToWorkspace(workspaceInput, {
            getSessionWorkspaces: () => new Map([["ws-1", {} as never]]),
            isWorkspaceLayoutHydrated: () => true,
            deferOpenTab: () => null,
            openTab: (request) => layoutStore.getState().openTab(request),
            revealTab: () => {},
            revealWorkspace: () => {},
            rememberLastWorkspace: () => {},
            navigateToRoute: () => {},
          }),
      });
    };

    openInternalLink(
      { kind: "agent", serverId: "srv-1", agentId: "archived-agent" },
      { ...createDeps(), openAgent: openAgentThroughRealNavigation },
    );
    layoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    const agentTabs = layoutStore
      .getState()
      .getWorkspaceTabs(workspaceKey)
      .filter((tab) => tab.target.kind === "agent");
    expect(agentTabs.map((tab) => tab.target)).toEqual([
      { kind: "agent", agentId: "archived-agent" },
    ]);
  });
});
