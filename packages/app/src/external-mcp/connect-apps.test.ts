import { describe, expect, it } from "vitest";
import { CONNECT_APPS, connectUrl, type ConnectAppId } from "./connect-apps";
import { credentialAccess, mcpUrlKind, parsePort } from "./presentation";
import { fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

function app(id: ConnectAppId) {
  const found = CONNECT_APPS.find((entry) => entry.id === id);
  if (!found) throw new Error(`No app ${id}`);
  return found;
}

describe("connectUrl", () => {
  it("gives a cloud app nothing until a tunnel or public URL is up", () => {
    expect(connectUrl(fakeStatus(), app("claude"))).toBeNull();
    expect(
      connectUrl(fakeTunnelStatus("https://abc.tunnel.example", "ephemeral"), app("claude")),
    ).toBe("https://abc.tunnel.example/mcp");
  });

  it("gives a local app the listener unless the owner set a public URL", () => {
    const tunneled = fakeTunnelStatus("https://abc.tunnel.example", "ephemeral");
    expect(connectUrl(tunneled, app("claude-code"))).toBe("http://127.0.0.1:6770/mcp");
    const withPublic = fakeStatus({
      publicUrl: "https://mcp.example.com",
      mcpUrls: ["https://mcp.example.com/mcp", "http://127.0.0.1:6770/mcp"],
    });
    expect(connectUrl(withPublic, app("cursor"))).toBe("https://mcp.example.com/mcp");
  });
});

describe("app setup snippets", () => {
  const url = "http://127.0.0.1:6770/mcp";

  it("adds Paseo to Claude Code with OAuth, or with a token header", () => {
    const claudeCode = app("claude-code");
    expect(claudeCode.snippet?.({ url, token: null })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6770/mcp",
    );
    expect(claudeCode.snippet?.({ url, token: "pmcp_x" })).toBe(
      'claude mcp add --transport http paseo http://127.0.0.1:6770/mcp --header "Authorization: Bearer pmcp_x"',
    );
  });

  it("writes an mcpServers entry for config-file apps", () => {
    expect(JSON.parse(app("cursor").snippet?.({ url, token: null }) ?? "")).toEqual({
      mcpServers: { paseo: { url } },
    });
    expect(JSON.parse(app("openclaw").snippet?.({ url, token: "pmcp_x" }) ?? "")).toEqual({
      mcpServers: { paseo: { url, headers: { Authorization: "Bearer pmcp_x" } } },
    });
  });
});

describe("settings presentation", () => {
  it("labels each MCP URL by the address it uses", () => {
    const status = fakeStatus({
      publicUrl: "https://mcp.example.com",
      tunnel: {
        providerId: "fake",
        state: "ready",
        url: "https://abc.tunnel.example",
        stability: "stable",
        detail: null,
        error: null,
      },
      mcpUrls: [
        "https://mcp.example.com/mcp",
        "https://abc.tunnel.example/mcp",
        "http://192.168.1.20:6770/mcp",
        "http://127.0.0.1:6770/mcp",
      ],
    });
    expect(status.mcpUrls.map((url) => mcpUrlKind(status, url))).toEqual([
      "public",
      "tunnel",
      "network",
      "local",
    ]);
  });

  it("accepts only real TCP ports", () => {
    expect(parsePort(" 6770 ")).toBe(6770);
    for (const text of ["0", "65536", "-1", "67.7", "", "abc"]) expect(parsePort(text)).toBeNull();
  });

  it("names a credential's access by its preset when it matches one", () => {
    expect(credentialAccess(fakeCredential())).toEqual({ kind: "preset", preset: "read" });
    expect(credentialAccess(fakeCredential({ permissions: ["workspace.read"] }))).toEqual({
      kind: "custom",
      permissions: "workspace.read",
    });
  });
});
