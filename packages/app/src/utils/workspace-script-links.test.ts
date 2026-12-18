import { describe, expect, it } from "vitest";
import type {
  WorkspaceLaunchEndpointPayload,
  WorkspaceScriptPayload,
} from "@getpaseo/protocol/messages";
import type { ActiveConnection } from "@/runtime/host-runtime";
import {
  stripUrlProtocol,
  resolveWorkspaceLaunchEndpointLink,
  resolveWorkspaceScriptLink,
} from "./workspace-script-links";

const runningService: WorkspaceScriptPayload = {
  scriptName: "web",
  type: "service",
  hostname: "web",
  port: 3000,
  localProxyUrl: null,
  publicProxyUrl: null,
  proxyUrl: null,
  tunnel: null,
  lifecycle: "running",
  health: "healthy",
  exitCode: null,
  terminalId: null,
};

const runningLaunchEndpoint: WorkspaceLaunchEndpointPayload = {
  id: "dev:p0",
  port: 4100,
  hostname: "launch-dev-p0--feature--paseo.localhost",
  localProxyUrl: "http://launch-dev-p0--feature--paseo.localhost:6767",
  publicProxyUrl: null,
  proxyUrl: "http://launch-dev-p0--feature--paseo.localhost:6767",
  health: "healthy",
};

function resolveLink(
  activeConnection: ActiveConnection | null,
  script: WorkspaceScriptPayload = runningService,
) {
  return resolveWorkspaceScriptLink({ script, activeConnection });
}

describe("resolveWorkspaceScriptLink", () => {
  it("resolves running services to localhost:<port> for local, socket, and relay connections", () => {
    expect(
      resolveLink({ type: "directTcp", endpoint: "localhost:6767", display: "localhost:6767" }),
    ).toEqual({
      label: "localhost:3000",
      url: "http://localhost:3000",
    });

    expect(
      resolveLink({ type: "directSocket", endpoint: "/tmp/paseo.sock", display: "socket" }),
    ).toEqual({
      label: "localhost:3000",
      url: "http://localhost:3000",
    });

    expect(
      resolveLink({ type: "relay", endpoint: "relay.paseo.sh:443", display: "relay" }),
    ).toEqual({
      label: "localhost:3000",
      url: "http://localhost:3000",
    });
  });

  it("uses the daemon host and service port over a direct non-loopback TCP connection", () => {
    expect(
      resolveLink({
        type: "directTcp",
        endpoint: "mac-mini.tail123.ts.net:6767",
        display: "mac-mini.tail123.ts.net:6767",
      }),
    ).toEqual({
      label: "mac-mini.tail123.ts.net:3000",
      url: "http://mac-mini.tail123.ts.net:3000",
    });

    expect(
      resolveLink({
        type: "directTcp",
        endpoint: "[fd7a:115c:a1e0::1]:6767",
        display: "[fd7a:115c:a1e0::1]:6767",
      }),
    ).toEqual({
      label: "[fd7a:115c:a1e0::1]:3000",
      url: "http://[fd7a:115c:a1e0::1]:3000",
    });
  });

  it("ignores legacy *.localhost proxy URLs and returns localhost:<port>", () => {
    expect(
      resolveLink(null, {
        ...runningService,
        localProxyUrl: "http://web--feature--paseo.localhost:6767",
        proxyUrl: "http://web--feature--paseo.localhost:6767",
      }),
    ).toEqual({
      label: "localhost:3000",
      url: "http://localhost:3000",
    });
  });

  it("returns null for stopped services, plain scripts, or services without a port", () => {
    expect(resolveLink(null, { ...runningService, lifecycle: "stopped" })).toBeNull();
    expect(resolveLink(null, { ...runningService, type: "script" })).toBeNull();
    expect(resolveLink(null, { ...runningService, port: null })).toBeNull();
  });

  it("strips http and https protocols for display labels", () => {
    expect(stripUrlProtocol("http://localhost:3000")).toBe("localhost:3000");
    expect(stripUrlProtocol("https://demo.trycloudflare.com")).toBe("demo.trycloudflare.com");
  });
});

describe("resolveWorkspaceLaunchEndpointLink", () => {
  it.each<ActiveConnection>([
    { type: "relay", endpoint: "relay.paseo.sh:443", display: "relay" },
    { type: "remoteSsh", endpoint: "user@remote-host", display: "SSH" },
    { type: "directTcp", endpoint: "remote-host:6767", display: "direct" },
  ])("offers a host-loopback HTTP preview over $type without forwarding", (activeConnection) => {
    const preview = { kind: "direct", label: "localhost:4100", url: "http://localhost:4100" };
    expect(
      resolveWorkspaceLaunchEndpointLink({
        endpoint: runningLaunchEndpoint,
        activeConnection,
        inAppRemotePreview: true,
      }),
    ).toEqual({ primary: preview, targets: [preview] });
  });

  it("uses the remote daemon host instead of a .localhost proxy", () => {
    expect(
      resolveWorkspaceLaunchEndpointLink({
        endpoint: runningLaunchEndpoint,
        activeConnection: {
          type: "directTcp",
          endpoint: "mac-mini.tail123.ts.net:6767",
          display: "remote",
        },
      }),
    ).toEqual({
      primary: {
        kind: "direct",
        label: "mac-mini.tail123.ts.net:4100",
        url: "http://mac-mini.tail123.ts.net:4100",
      },
      targets: [
        {
          kind: "direct",
          label: "mac-mini.tail123.ts.net:4100",
          url: "http://mac-mini.tail123.ts.net:4100",
        },
      ],
    });
  });

  it.each<ActiveConnection>([
    { type: "relay", endpoint: "relay.paseo.sh:443", display: "relay" },
    { type: "remoteSsh", endpoint: "user@remote-host", display: "SSH" },
  ])("offers only public launch routes over $type", (activeConnection) => {
    expect(
      resolveWorkspaceLaunchEndpointLink({ endpoint: runningLaunchEndpoint, activeConnection }),
    ).toEqual({ primary: null, targets: [] });
    const publicProxyUrl = "https://dev.services.example.com";
    const publicTarget = { kind: "public", label: "dev.services.example.com", url: publicProxyUrl };
    expect(
      resolveWorkspaceLaunchEndpointLink({
        endpoint: { ...runningLaunchEndpoint, publicProxyUrl },
        activeConnection,
      }),
    ).toEqual({ primary: publicTarget, targets: [publicTarget] });
    expect(
      resolveWorkspaceLaunchEndpointLink({
        endpoint: { ...runningLaunchEndpoint, publicProxyUrl: "http://dev.localhost:6767" },
        activeConnection,
      }),
    ).toEqual({ primary: null, targets: [] });
  });

  it("does not offer browser routes for TCP listeners", () => {
    expect(
      resolveWorkspaceLaunchEndpointLink({
        endpoint: { ...runningLaunchEndpoint, protocol: "tcp" },
        inAppRemotePreview: true,
        activeConnection: {
          type: "directTcp",
          endpoint: "mac-mini.tail123.ts.net:6767",
          display: "remote",
        },
      }),
    ).toEqual({ primary: null, targets: [] });
  });
});
