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

describe("app setup", () => {
  const url = "https://abc.tunnel.example/mcp";

  it("signs every named app in with OAuth and offers a token only for other apps", () => {
    expect(CONNECT_APPS.filter((entry) => entry.offersToken).map((entry) => entry.id)).toEqual([
      "other",
    ]);
  });

  it("opens Claude and Poke with Paseo filled in", () => {
    const claude = new URL(app("claude").open!(url));
    expect(claude.origin).toBe("https://claude.ai");
    expect(claude.searchParams.get("connectorName")).toBe("Paseo");
    expect(claude.searchParams.get("connectorUrl")).toBe(url);
    const poke = new URL(app("poke").open!(url));
    expect(poke.origin).toBe("https://poke.com");
    expect(poke.searchParams.get("url")).toBe(url);
  });

  it("gives Grok Bot a message that asks it to connect the URL", () => {
    expect(app("grok").snippet).toMatchObject({ kind: "message" });
    expect(app("grok").snippet!.text(url)).toContain(url);
  });

  it("adds Paseo to OpenClaw with OAuth while its Gateway is stopped", () => {
    expect(app("openclaw").snippet!.text(url).split("\n")).toEqual([
      "openclaw gateway stop",
      `openclaw mcp add paseo --url ${url} --transport streamable-http --auth oauth`,
      "openclaw mcp login paseo",
      "openclaw gateway start",
    ]);
  });

  it("quotes a URL the shell would otherwise run or split", () => {
    const quoted = {
      "https://app$(id).example.com/mcp": "'https://app$(id).example.com/mcp'",
      "https://app`id`.example.com/mcp": "'https://app`id`.example.com/mcp'",
      "https://it's.example.com/mcp": "'https://it'\\''s.example.com/mcp'",
    };
    for (const [hostile, safe] of Object.entries(quoted)) {
      expect(app("claude-code").snippet!.text(hostile)).toBe(
        `claude mcp add --transport http paseo ${safe}`,
      );
      expect(app("openclaw").snippet!.text(hostile).split("\n")[1]).toBe(
        `openclaw mcp add paseo --url ${safe} --transport streamable-http --auth oauth`,
      );
    }
  });

  it("adds Paseo to Claude Code and Cursor without a token", () => {
    expect(app("claude-code").snippet!.text(url)).toBe(
      `claude mcp add --transport http paseo ${url}`,
    );
    expect(JSON.parse(app("cursor").snippet!.text(url))).toEqual({
      mcpServers: { paseo: { url } },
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
