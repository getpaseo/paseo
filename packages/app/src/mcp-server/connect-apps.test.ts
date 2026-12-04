import { describe, expect, it } from "vitest";
import { CONNECT_APPS, connectUrl, resolveGuideMode, type ConnectAppId } from "./connect-apps";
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
    expect(connectUrl(fakeStatus(), app("poke"))).toBeNull();
    expect(connectUrl(fakeStatus(), app("grok"))).toBeNull();
    expect(
      connectUrl(fakeTunnelStatus("https://abc.tunnel.example", "ephemeral"), app("poke")),
    ).toBe("https://abc.tunnel.example/mcp");
  });

  it("gives a local app the listener unless the owner set a public URL", () => {
    const tunneled = fakeTunnelStatus("https://abc.tunnel.example", "ephemeral");
    expect(connectUrl(tunneled, app("claude-code"))).toBe("http://127.0.0.1:6770/mcp");
    expect(connectUrl(tunneled, app("openclaw"))).toBe("http://127.0.0.1:6770/mcp");
    const withPublic = fakeStatus({
      publicUrl: "https://mcp.example.com",
      mcpUrls: ["https://mcp.example.com/mcp", "http://127.0.0.1:6770/mcp"],
    });
    expect(connectUrl(withPublic, app("cursor"))).toBe("https://mcp.example.com/mcp");
  });
});

describe("app setup modes and snippets", () => {
  const url = "http://127.0.0.1:6770/mcp";

  it("uses OAuth 2.1 by default for Claude, ChatGPT, Poke, Grok Bot, OpenClaw, Claude Code, and Cursor", () => {
    const oauthStatus = fakeStatus({
      auth: { oauth: true, bearerTokens: true, defaultPermissions: [] },
    });
    for (const id of [
      "claude",
      "chatgpt",
      "poke",
      "grok",
      "openclaw",
      "claude-code",
      "cursor",
    ] as const) {
      expect(resolveGuideMode(oauthStatus.auth, app(id))).toBe("oauth");
    }
    expect(resolveGuideMode(oauthStatus.auth, app("other"))).toBe("oauth");
  });

  it("switches supported apps to Bearer token mode when OAuth is off and Bearer tokens are on", () => {
    const bearerOnly = { oauth: false, bearerTokens: true, defaultPermissions: [] };
    expect(resolveGuideMode(bearerOnly, app("claude"))).toBe("oauth-required");
    expect(resolveGuideMode(bearerOnly, app("chatgpt"))).toBe("oauth-required");
    expect(resolveGuideMode(bearerOnly, app("poke"))).toBe("token");
    expect(resolveGuideMode(bearerOnly, app("grok"))).toBe("token");
    expect(resolveGuideMode(bearerOnly, app("openclaw"))).toBe("token");
    expect(resolveGuideMode(bearerOnly, app("claude-code"))).toBe("token");
    expect(resolveGuideMode(bearerOnly, app("cursor"))).toBe("token");
    expect(resolveGuideMode(bearerOnly, app("other"))).toBe("token");
  });

  it("uses unauthenticated mode when both OAuth and Bearer tokens are off", () => {
    const noAuth = {
      oauth: false,
      bearerTokens: false,
      defaultPermissions: ["daemon.read" as const],
    };
    expect(resolveGuideMode(noAuth, app("claude"))).toBe("none");
    expect(resolveGuideMode(noAuth, app("openclaw"))).toBe("none");
  });

  it("formats OpenClaw CLI setup for OAuth, Bearer token, and unauthenticated modes", () => {
    const openclaw = app("openclaw");
    expect(openclaw.snippet?.({ url, token: null, mode: "oauth" })).toBe(
      `openclaw mcp set paseo '{"url":"${url}","transport":"streamable-http","auth":"oauth"}'`,
    );
    expect(openclaw.snippet?.({ url, token: "pmcp_x", mode: "token" })).toBe(
      `openclaw mcp set paseo '{"url":"${url}","transport":"streamable-http","headers":{"Authorization":"Bearer pmcp_x"}}'`,
    );
    expect(openclaw.snippet?.({ url, token: null, mode: "none" })).toBe(
      `openclaw mcp set paseo '{"url":"${url}","transport":"streamable-http"}'`,
    );
  });

  it("adds Paseo to Claude Code with OAuth, or with a token header", () => {
    const claudeCode = app("claude-code");
    expect(claudeCode.snippet?.({ url, token: null, mode: "oauth" })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6770/mcp",
    );
    expect(claudeCode.snippet?.({ url, token: "pmcp_x", mode: "token" })).toBe(
      'claude mcp add --transport http paseo http://127.0.0.1:6770/mcp --header "Authorization: Bearer pmcp_x"',
    );
  });

  it("writes an mcpServers entry for Cursor", () => {
    expect(JSON.parse(app("cursor").snippet?.({ url, token: null, mode: "oauth" }) ?? "")).toEqual({
      mcpServers: { paseo: { url } },
    });
    expect(
      JSON.parse(app("cursor").snippet?.({ url, token: "pmcp_x", mode: "token" }) ?? ""),
    ).toEqual({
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
