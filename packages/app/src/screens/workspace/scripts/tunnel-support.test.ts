import { describe, expect, it } from "vitest";
import { resolveTunnelProvidersLoad, supportsWorkspaceScriptTunnels } from "./tunnel-support";

describe("supportsWorkspaceScriptTunnels", () => {
  it("needs the script tunnels feature, not just tunnel providers", () => {
    expect(
      supportsWorkspaceScriptTunnels({
        serverInfo: { features: { workspaceScriptTunnels: true } },
      }),
    ).toBe(true);
    expect(
      supportsWorkspaceScriptTunnels({
        serverInfo: { features: { tunnelProviders: true } },
      } as Parameters<typeof supportsWorkspaceScriptTunnels>[0]),
    ).toBe(false);
    expect(supportsWorkspaceScriptTunnels({ serverInfo: null })).toBe(false);
    expect(supportsWorkspaceScriptTunnels(undefined)).toBe(false);
  });
});

describe("resolveTunnelProvidersLoad", () => {
  const ready = {
    supportsTunnels: true,
    hasClient: true,
    requested: false,
    isFetching: false,
    needsRefresh: false,
  };

  it("makes no provider request on a daemon without script tunnels or without a client", () => {
    expect(resolveTunnelProvidersLoad({ ...ready, supportsTunnels: false })).toBe("none");
    expect(resolveTunnelProvidersLoad({ ...ready, hasClient: false })).toBe("none");
  });

  it("requests the list once, then refetches only a stale or failed list that is not loading", () => {
    expect(resolveTunnelProvidersLoad(ready)).toBe("request");
    expect(resolveTunnelProvidersLoad({ ...ready, requested: true })).toBe("none");
    expect(resolveTunnelProvidersLoad({ ...ready, requested: true, needsRefresh: true })).toBe(
      "refetch",
    );
    expect(
      resolveTunnelProvidersLoad({
        ...ready,
        requested: true,
        needsRefresh: true,
        isFetching: true,
      }),
    ).toBe("none");
  });
});
