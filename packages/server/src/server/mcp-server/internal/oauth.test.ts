import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import { OAuthServer, oauthUrlsForBase, redirectMatches, type OAuthClient } from "./oauth.js";
import { knownOrigins, resolveRequestOrigin } from "./origins.js";

const URLS = oauthUrlsForBase("http://127.0.0.1:6767");
const REDIRECT = "https://app.example/callback";

function server(nowMs = Date.parse("2026-01-01T00:00:00.000Z")) {
  return new OAuthServer(Buffer.alloc(32, 7), () => new Date(nowMs));
}

function register(oauth: OAuthServer, redirectUris = [REDIRECT]): OAuthClient {
  const result = oauth.register({ client_name: "App", redirect_uris: redirectUris });
  if (!result.ok) throw new Error(result.description);
  return result.client;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeParams(
  client: OAuthClient,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    ...extra,
  });
}

describe("OAuthServer", () => {
  test("registration accepts only https and loopback redirects", () => {
    const oauth = server();
    expect(oauth.register({ redirect_uris: ["http://app.example/cb"] }).ok).toBe(false);
    expect(oauth.register({ redirect_uris: ["https://app.example/cb#frag"] }).ok).toBe(false);
    expect(oauth.register({ redirect_uris: ["https://user:pw@app.example/cb"] }).ok).toBe(false);
    expect(oauth.register({ redirect_uris: [] }).ok).toBe(false);
    expect(oauth.register({ redirect_uris: ["http://localhost:1234/cb"] }).ok).toBe(true);
  });

  test("a client ID signed by another key is unknown", () => {
    const client = register(server());
    const other = new OAuthServer(Buffer.alloc(32, 8), () => new Date());
    expect(other.checkAuthorization(authorizeParams(client, pkce().challenge), URLS).kind).toBe(
      "page_error",
    );
  });

  test("errors before a verified redirect show a page; later ones go back to the app", () => {
    const oauth = server();
    const client = register(oauth);
    const challenge = pkce().challenge;
    expect(
      oauth.checkAuthorization(
        authorizeParams(client, challenge, { redirect_uri: "https://evil.example/cb" }),
        URLS,
      ).kind,
    ).toBe("page_error");
    const duplicated = authorizeParams(client, challenge);
    duplicated.append("redirect_uri", REDIRECT);
    expect(oauth.checkAuthorization(duplicated, URLS).kind).toBe("page_error");

    const plain = oauth.checkAuthorization(
      authorizeParams(client, challenge, { code_challenge_method: "plain" }),
      URLS,
    );
    expect(plain.kind).toBe("redirect_error");
    if (plain.kind === "redirect_error") {
      const url = new URL(plain.redirectTo);
      expect(url.searchParams.get("error")).toBe("invalid_request");
      expect(url.searchParams.get("state")).toBe("st");
      expect(url.searchParams.get("iss")).toBe(URLS.issuer);
    }
    const wrongResource = oauth.checkAuthorization(
      authorizeParams(client, challenge, { resource: "https://other.example/mcp" }),
      URLS,
    );
    expect(wrongResource.kind).toBe("redirect_error");
  });

  test("a code exchanges once, only with its verifier, client, redirect and issuer", () => {
    const oauth = server();
    const client = register(oauth);
    const { verifier, challenge } = pkce();
    const approve = () => {
      const check = oauth.checkAuthorization(authorizeParams(client, challenge), URLS);
      if (check.kind !== "valid") throw new Error(check.kind);
      return new URL(oauth.approve(check.request, ["daemon.read"])).searchParams.get("code")!;
    };
    const form = (code: string, overrides: Record<string, string> = {}) =>
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: client.clientId,
        code_verifier: verifier,
        ...overrides,
      });

    const code = approve();
    expect(oauth.exchange(form(code), URLS)).toEqual({
      ok: true,
      grant: { clientName: "App", redirectUri: REDIRECT, permissions: ["daemon.read"] },
    });
    expect(oauth.exchange(form(code), URLS)).toMatchObject({ ok: false, error: "invalid_grant" });

    const other = register(oauth, ["https://other.example/cb"]);
    for (const overrides of [
      { code_verifier: pkce().verifier },
      { client_id: other.clientId },
      { redirect_uri: "https://app.example/other" },
    ]) {
      const spent = approve();
      expect(oauth.exchange(form(spent, overrides), URLS)).toMatchObject({ ok: false });
      expect(oauth.exchange(form(spent), URLS)).toMatchObject({
        ok: false,
        error: "invalid_grant",
      });
    }
    const viaTunnel = approve();
    expect(
      oauth.exchange(form(viaTunnel), oauthUrlsForBase("https://tunnel.example")),
    ).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  test("codes expire after a minute", () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const oauth = new OAuthServer(Buffer.alloc(32, 7), () => new Date(nowMs));
    const client = register(oauth);
    const { verifier, challenge } = pkce();
    const check = oauth.checkAuthorization(authorizeParams(client, challenge), URLS);
    if (check.kind !== "valid") throw new Error(check.kind);
    const code = new URL(oauth.approve(check.request, ["daemon.read"])).searchParams.get("code")!;
    nowMs += 60_000;
    const result = oauth.exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: client.clientId,
        code_verifier: verifier,
      }),
      URLS,
    );
    expect(result).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  test("loopback redirects ignore the port; https redirects match exactly", () => {
    expect(redirectMatches("http://127.0.0.1/cb", "http://127.0.0.1:4567/cb")).toBe(true);
    expect(redirectMatches("http://127.0.0.1/cb", "http://localhost:4567/cb")).toBe(false);
    expect(redirectMatches(REDIRECT, `${REDIRECT}?x=1`)).toBe(false);
    expect(redirectMatches(REDIRECT, "https://app.example:8443/callback")).toBe(false);
  });
});

describe("request origins", () => {
  const origins = knownOrigins({
    daemon: { host: "127.0.0.1", port: 6767 },
    publicUrl: "https://mcp.example.com",
  });

  test("lists public origins before the daemon's own", () => {
    expect(origins).toEqual([
      "https://mcp.example.com",
      "http://127.0.0.1:6767",
      "http://localhost:6767",
      "http://[::1]:6767",
    ]);
  });

  test("resolves only hosts the owner set up", () => {
    expect(
      resolveRequestOrigin(origins, { host: "127.0.0.1:6767", forwardedHost: undefined }),
    ).toBe("http://127.0.0.1:6767");
    expect(
      resolveRequestOrigin(origins, {
        host: "127.0.0.1:6767",
        forwardedHost: "mcp.example.com",
      }),
    ).toBe("https://mcp.example.com");
    expect(
      resolveRequestOrigin(origins, { host: "127.0.0.1:6767", forwardedHost: "evil.example" }),
    ).toBe("http://127.0.0.1:6767");
    expect(resolveRequestOrigin(origins, { host: "evil.example", forwardedHost: undefined })).toBe(
      null,
    );
  });

  test("a wildcard daemon address answers on loopback", () => {
    const wildcard = knownOrigins({
      daemon: { host: "0.0.0.0", port: 6767 },
      publicUrl: null,
    });
    expect(wildcard).toContain("http://127.0.0.1:6767");
    expect(wildcard).toContain("http://localhost:6767");
  });

  test("a daemon on a Unix socket answers sign-ins only at its public URL", () => {
    expect(knownOrigins({ daemon: null, publicUrl: "https://mcp.example.com" })).toEqual([
      "https://mcp.example.com",
    ]);
    expect(knownOrigins({ daemon: null, publicUrl: null })).toEqual([]);
  });
});
