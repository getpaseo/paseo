import { describe, expect, it } from "vitest";
import {
  CONNECT_APPS,
  connectUrl,
  guideMode,
  shellWord,
  snippetText,
  type ConnectAppId,
} from "./connect-apps";
import { credentialAccess, mcpUrlKind, parsePort } from "./presentation";
import { fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

function app(id: ConnectAppId) {
  const found = CONNECT_APPS.find((entry) => entry.id === id);
  if (!found) throw new Error(`No app ${id}`);
  return found;
}

describe("connectUrl", () => {
  it("gives the listener's own URL unless the owner set a public URL", () => {
    expect(connectUrl(fakeStatus())).toBe("http://127.0.0.1:6770/mcp");
    // An ephemeral tunnel URL changes on restart, so saved apps would break.
    expect(connectUrl(fakeTunnelStatus("https://abc.tunnel.example", "ephemeral"))).toBe(
      "http://127.0.0.1:6770/mcp",
    );
    const withPublic = fakeStatus({
      publicUrl: "https://mcp.example.com",
      mcpUrls: ["https://mcp.example.com/mcp", "http://127.0.0.1:6770/mcp"],
    });
    expect(connectUrl(withPublic)).toBe("https://mcp.example.com/mcp");
  });

  it("gives nothing while no URL is up", () => {
    const stopped = fakeStatus({
      enabled: false,
      listener: { host: "127.0.0.1", port: 6770, state: "stopped", url: null, error: null },
      mcpUrls: [],
    });
    expect(connectUrl(stopped)).toBeNull();
  });
});

describe("setup snippets", () => {
  const url = "http://127.0.0.1:6770/mcp";
  const tokensOn = guideMode(fakeStatus());
  const tokensOff = guideMode(
    fakeStatus({ auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] } }),
  );

  it("sends a token only while tokens are on, with a placeholder until one is created", () => {
    expect(tokensOn).toBe("token");
    expect(tokensOff).toBe("none");
    const claudeCode = app("claude-code");
    expect(snippetText(claudeCode, { url, mode: tokensOn, token: null })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6770/mcp --header 'Authorization: Bearer <token>'",
    );
    expect(snippetText(claudeCode, { url, mode: tokensOn, token: "pmcp_x" })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6770/mcp --header 'Authorization: Bearer pmcp_x'",
    );
    expect(snippetText(claudeCode, { url, mode: tokensOff, token: "pmcp_x" })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6770/mcp",
    );
  });

  it("keeps the Codex token in an environment variable, out of its config", () => {
    // Quoted, so a pasted placeholder is not read as a shell redirect.
    expect(snippetText(app("codex"), { url, mode: tokensOn, token: null })).toContain(
      "export PASEO_MCP_TOKEN='<token>'",
    );
    expect(snippetText(app("codex"), { url, mode: tokensOn, token: "pmcp_x" })).toBe(
      [
        "export PASEO_MCP_TOKEN=pmcp_x",
        "codex mcp add paseo --url http://127.0.0.1:6770/mcp --bearer-token-env-var PASEO_MCP_TOKEN",
      ].join("\n"),
    );
    expect(snippetText(app("codex"), { url, mode: tokensOff, token: null })).toBe(
      "codex mcp add paseo --url http://127.0.0.1:6770/mcp",
    );
  });

  it("writes an mcpServers entry for Cursor", () => {
    const cursor = app("cursor");
    expect(JSON.parse(snippetText(cursor, { url, mode: tokensOff, token: null }) ?? "")).toEqual({
      mcpServers: { paseo: { url } },
    });
    expect(JSON.parse(snippetText(cursor, { url, mode: tokensOn, token: "pmcp_x" }) ?? "")).toEqual(
      { mcpServers: { paseo: { url, headers: { Authorization: "Bearer pmcp_x" } } } },
    );
  });

  it("saves OpenClaw's entry as one quoted shell word", () => {
    const openclaw = app("openclaw");
    expect(snippetText(openclaw, { url, mode: tokensOn, token: "pmcp_x" })).toBe(
      `openclaw mcp set paseo '{"url":"${url}","transport":"streamable-http","headers":{"Authorization":"Bearer pmcp_x"}}'`,
    );
    expect(snippetText(openclaw, { url, mode: tokensOff, token: null })).toBe(
      `openclaw mcp set paseo '{"url":"${url}","transport":"streamable-http"}'`,
    );
  });

  it("has no snippet for other apps", () => {
    expect(snippetText(app("other"), { url, mode: tokensOn, token: "pmcp_x" })).toBeNull();
  });

  it("quotes a URL a shell would otherwise run", () => {
    expect(shellWord("https://mcp.example.com/mcp")).toBe("https://mcp.example.com/mcp");
    expect(shellWord("https://x.example/$(rm -rf ~)")).toBe("'https://x.example/$(rm -rf ~)'");
    expect(shellWord("https://x.example/it's")).toBe("'https://x.example/it'\\''s'");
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
