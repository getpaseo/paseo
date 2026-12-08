import { describe, expect, it, vi } from "vitest";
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
    expect(deps.openAgent).toHaveBeenCalledWith({ serverId: "srv-1", agentId: "agent-2" });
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

  it("navigates static top-level routes directly", () => {
    const deps = createDeps();
    openInternalLink({ kind: "route", route: "/settings/general" }, deps);
    expect(deps.navigateRoute).toHaveBeenCalledWith("/settings/general");
  });
});
