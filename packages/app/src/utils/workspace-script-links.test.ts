import { describe, expect, it } from "vitest";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { ActiveConnection } from "@/runtime/host-runtime";
import { resolveWorkspaceScriptLink, stripUrlProtocol } from "./workspace-script-links";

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

  it("offers the daemon address externally and a loopback URL for a learned route's proxy", () => {
    expect(
      resolveLink({
        type: "directTcp",
        endpoint: "100.100.1.5:6767",
        display: "100.100.1.5:6767",
        learnedFromConnectionId: "relay:relay.paseo.sh:443",
      }),
    ).toEqual({
      label: "100.100.1.5:3000",
      url: "http://100.100.1.5:3000",
      proxiedUrl: "http://localhost:3000",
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
