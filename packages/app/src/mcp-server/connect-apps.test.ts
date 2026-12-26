import { describe, expect, it } from "vitest";
import {
  CONNECT_APPS,
  connectGuide,
  shellWord,
  snippetText,
  type ConnectAppId,
  type ConnectGuideMode,
} from "./connect-apps";
import { credentialAccess, localMcpUrl, mcpUrlKind } from "./presentation";
import { fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

function app(id: ConnectAppId) {
  const found = CONNECT_APPS.find((entry) => entry.id === id);
  if (!found) throw new Error(`No app ${id}`);
  return found;
}

const SIGN_IN_ON = { bearerTokens: true, oauth: true, defaultPermissions: [] };

describe("connectGuide", () => {
  it("gives a local app the local daemon URL unless the owner set a public URL", () => {
    expect(connectGuide(fakeStatus(), app("claude-code"), true)).toEqual({
      kind: "ready",
      url: "http://127.0.0.1:6767/mcp",
      mode: "token",
    });
    // An ephemeral tunnel URL changes on restart, so saved apps would break.
    expect(
      connectGuide(
        fakeTunnelStatus("https://abc.tunnel.example", "ephemeral"),
        app("cursor"),
        true,
      ),
    ).toMatchObject({ url: "http://127.0.0.1:6767/mcp" });
    const withPublic = fakeStatus({
      publicUrl: "https://mcp.example.com",
      mcpUrls: ["https://mcp.example.com/mcp", "http://127.0.0.1:6767/mcp"],
    });
    expect(connectGuide(withPublic, app("codex"), true)).toMatchObject({
      url: "https://mcp.example.com/mcp",
    });
  });

  it("has a local app send a token while tokens are on, else sign in, else nothing", () => {
    const mode = (auth: { bearerTokens: boolean; oauth: boolean }) =>
      connectGuide(fakeStatus({ auth: { ...auth, defaultPermissions: [] } }), app("codex"), true);
    expect(mode({ bearerTokens: true, oauth: true })).toMatchObject({ mode: "token" });
    expect(mode({ bearerTokens: false, oauth: true })).toMatchObject({ mode: "signIn" });
    expect(mode({ bearerTokens: false, oauth: false })).toMatchObject({ mode: "none" });
  });

  it("gives a cloud app the public URL, else the tunnel, and never this computer", () => {
    const tunnel = { ...fakeTunnelStatus("https://abc.tunnel.example"), auth: SIGN_IN_ON };
    expect(connectGuide(tunnel, app("claude"), true)).toEqual({
      kind: "ready",
      url: "https://abc.tunnel.example/mcp",
      mode: "signIn",
    });
    const both = {
      ...tunnel,
      publicUrl: "https://mcp.example.com",
      mcpUrls: ["https://mcp.example.com/mcp", ...tunnel.mcpUrls],
    };
    expect(connectGuide(both, app("chatgpt"), true)).toMatchObject({
      url: "https://mcp.example.com/mcp",
    });
    expect(connectGuide(fakeStatus({ auth: SIGN_IN_ON }), app("poke"), true)).toEqual({
      kind: "needs-public",
    });
    // A loopback public URL is allowed for testing a proxy, but a cloud app cannot reach it.
    const loopback = fakeStatus({
      auth: SIGN_IN_ON,
      publicUrl: "http://localhost:8080",
      mcpUrls: ["http://localhost:8080/mcp", "http://127.0.0.1:6767/mcp"],
    });
    expect(connectGuide(loopback, app("grok"), true)).toEqual({ kind: "needs-public" });
    const httpsLoopback = fakeStatus({
      auth: SIGN_IN_ON,
      publicUrl: "https://localhost:8443",
      mcpUrls: ["https://localhost:8443/mcp", "http://127.0.0.1:6767/mcp"],
    });
    expect(connectGuide(httpsLoopback, app("claude"), true)).toEqual({ kind: "needs-public" });
    const httpsLoopbackWithTunnel = {
      ...tunnel,
      publicUrl: "https://localhost:8443",
      mcpUrls: ["https://localhost:8443/mcp", ...tunnel.mcpUrls],
    };
    expect(connectGuide(httpsLoopbackWithTunnel, app("claude"), true)).toEqual({
      kind: "ready",
      url: "https://abc.tunnel.example/mcp",
      mode: "signIn",
    });
  });

  it("tells the owner what a cloud app is missing before its steps", () => {
    const tunnel = fakeTunnelStatus("https://abc.tunnel.example");
    expect(connectGuide(tunnel, app("claude"), true)).toEqual({ kind: "needs-sign-in" });
    expect(connectGuide(tunnel, app("claude"), false)).toEqual({ kind: "needs-host-update" });
    expect(connectGuide(fakeStatus({ mcpUrls: [] }), app("claude"), true)).toEqual({
      kind: "no-url",
    });
  });
});

describe("setup snippets", () => {
  const url = "http://127.0.0.1:6767/mcp";
  const tokensOn: ConnectGuideMode = "token";
  const tokensOff: ConnectGuideMode = "none";
  const signIn: ConnectGuideMode = "signIn";

  it("sends a token only while tokens are on, with a placeholder until one is created", () => {
    const claudeCode = app("claude-code");
    expect(snippetText(claudeCode, { url, mode: tokensOn, token: null })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer <token>'",
    );
    expect(snippetText(claudeCode, { url, mode: tokensOn, token: "pmcp_x" })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer pmcp_x'",
    );
    expect(snippetText(claudeCode, { url, mode: tokensOff, token: "pmcp_x" })).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6767/mcp",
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
        "codex mcp add paseo --url http://127.0.0.1:6767/mcp --bearer-token-env-var PASEO_MCP_TOKEN",
      ].join("\n"),
    );
    expect(snippetText(app("codex"), { url, mode: tokensOff, token: null })).toBe(
      "codex mcp add paseo --url http://127.0.0.1:6767/mcp",
    );
    expect(snippetText(app("codex"), { url, mode: signIn, token: null })).toBe(
      ["codex mcp add paseo --url http://127.0.0.1:6767/mcp", "codex mcp login paseo"].join("\n"),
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
    expect(snippetText(openclaw, { url, mode: signIn, token: null })).toContain(
      `openclaw mcp add paseo --url ${url} --transport streamable-http --auth oauth`,
    );
  });

  it("writes an mcp_servers entry for Hermes Agent's config.yaml", () => {
    const hermes = app("hermes");
    expect(snippetText(hermes, { url, mode: tokensOn, token: "pmcp_x" })).toBe(
      [
        "mcp_servers:",
        "  paseo:",
        `    url: "${url}"`,
        "    headers:",
        '      Authorization: "Bearer pmcp_x"',
      ].join("\n"),
    );
    expect(snippetText(hermes, { url, mode: tokensOff, token: null })).toBe(
      ["mcp_servers:", "  paseo:", `    url: "${url}"`].join("\n"),
    );
    expect(snippetText(hermes, { url, mode: signIn, token: null })).toBe(
      ["mcp_servers:", "  paseo:", `    url: "${url}"`, "    auth: oauth"].join("\n"),
    );
    // A YAML comment marker or quote in the URL stays inside the value.
    expect(
      snippetText(hermes, { url: 'https://x.example/a#b"c', mode: tokensOff, token: null }),
    ).toContain('    url: "https://x.example/a#b\\"c"');
  });

  it("gives every named app an HTTPS docs link, and Other none", () => {
    const named = CONNECT_APPS.filter((entry) => entry.id !== "other");
    expect(named.map((entry) => new URL(entry.docsUrl ?? "").protocol)).toEqual(
      named.map(() => "https:"),
    );
    expect(app("other").docsUrl).toBeUndefined();
  });

  it("opens Claude and Poke with Paseo filled in, and gives Grok a message to send", () => {
    const tunnelUrl = "https://abc.tunnel.example/mcp";
    expect(app("claude").open?.(tunnelUrl)).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Paseo&connectorUrl=https%3A%2F%2Fabc.tunnel.example%2Fmcp",
    );
    expect(app("poke").open?.(tunnelUrl)).toBe(
      "https://poke.com/integrations/new?name=Paseo&url=https%3A%2F%2Fabc.tunnel.example%2Fmcp",
    );
    expect(snippetText(app("grok"), { url: tunnelUrl, mode: signIn, token: null })).toBe(
      `Add the MCP server ${tunnelUrl} and connect it.`,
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
        "http://192.168.1.20:6767/mcp",
        "http://127.0.0.1:6767/mcp",
      ],
    });
    expect(localMcpUrl(status)).toBe("http://127.0.0.1:6767/mcp");
    expect(status.mcpUrls.map((url) => mcpUrlKind(status, url))).toEqual([
      "public",
      "tunnel",
      "network",
      "local",
    ]);
  });

  it("names a credential's access by its preset when it matches one", () => {
    expect(credentialAccess(fakeCredential())).toEqual({ kind: "preset", preset: "read" });
    expect(credentialAccess(fakeCredential({ permissions: ["workspace.read"] }))).toEqual({
      kind: "custom",
      permissions: "workspace.read",
    });
  });
});
