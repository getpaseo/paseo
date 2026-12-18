import { parseInternalLink } from "@getpaseo/protocol/internal-link";
import { describe, expect, it, vi } from "vitest";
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

  it("delegates workspace targets to navigateToWorkspace without double-decoding b64_ workspace IDs", () => {
    const deps = createDeps();
    openInternalLink({ kind: "workspace", serverId: "srv-1", workspaceId: "ws-42" }, deps);
    expect(deps.openWorkspace).toHaveBeenCalledWith({ serverId: "srv-1", workspaceId: "ws-42" });

    // `parseInternalLink` decodes URL-encoded `b64_` segments once; `openInternalLink` forwards it.
    const parsedEncoded = parseInternalLink("paseo://h/srv-1/workspace/b64_L3RtcC9yZXBv");
    expect(parsedEncoded).toEqual({
      kind: "workspace",
      serverId: "srv-1",
      workspaceId: "/tmp/repo",
    });
    if (parsedEncoded) openInternalLink(parsedEncoded, deps);
    expect(deps.openWorkspace).toHaveBeenLastCalledWith({
      serverId: "srv-1",
      workspaceId: "/tmp/repo",
    });

    // An already-decoded workspace ID that literally starts with `b64_` must not be double-decoded.
    openInternalLink(
      { kind: "workspace", serverId: "srv-1", workspaceId: "b64_L3RtcC9yZXBv" },
      deps,
    );
    expect(deps.openWorkspace).toHaveBeenLastCalledWith({
      serverId: "srv-1",
      workspaceId: "b64_L3RtcC9yZXBv",
    });
  });

  it("navigates static top-level routes directly", () => {
    const deps = createDeps();
    openInternalLink({ kind: "route", route: "/settings/general" }, deps);
    expect(deps.navigateRoute).toHaveBeenCalledWith("/settings/general");
  });

  it("delegates workspace-tab deep links with their tab target", () => {
    const deps = createDeps();
    openInternalLink(
      { kind: "terminal", serverId: "srv-1", workspaceId: "ws-42", terminalId: "trm-9" },
      deps,
    );
    expect(deps.openWorkspace).toHaveBeenCalledWith({
      serverId: "srv-1",
      workspaceId: "ws-42",
      target: { kind: "terminal", terminalId: "trm-9" },
    });

    openInternalLink(
      {
        kind: "file",
        serverId: "srv-1",
        workspaceId: "ws-42",
        path: "src/app.ts",
        lineStart: 12,
        lineEnd: 20,
      },
      deps,
    );
    expect(deps.openWorkspace).toHaveBeenLastCalledWith({
      serverId: "srv-1",
      workspaceId: "ws-42",
      target: { kind: "file", path: "src/app.ts", lineStart: 12, lineEnd: 20 },
    });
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
