import { describe, expect, test } from "vitest";
import { knownOrigins, resolveRequestOrigin } from "./origins.js";

describe("request origins", () => {
  const origins = knownOrigins({
    listenHost: "127.0.0.1",
    port: 6770,
    tunnelUrl: "https://abc.trycloudflare.com/",
    publicUrl: "https://mcp.example.com",
  });

  test("lists public origins before the listener's own", () => {
    expect(origins).toEqual([
      "https://mcp.example.com",
      "https://abc.trycloudflare.com",
      "http://127.0.0.1:6770",
      "http://localhost:6770",
      "http://[::1]:6770",
    ]);
  });

  test("resolves only hosts the owner set up", () => {
    expect(
      resolveRequestOrigin(origins, { host: "127.0.0.1:6770", forwardedHost: undefined }),
    ).toBe("http://127.0.0.1:6770");
    expect(
      resolveRequestOrigin(origins, {
        host: "127.0.0.1:6770",
        forwardedHost: "abc.trycloudflare.com",
      }),
    ).toBe("https://abc.trycloudflare.com");
    expect(
      resolveRequestOrigin(origins, { host: "127.0.0.1:6770", forwardedHost: "evil.example" }),
    ).toBe("http://127.0.0.1:6770");
    expect(resolveRequestOrigin(origins, { host: "evil.example", forwardedHost: undefined })).toBe(
      null,
    );
  });

  test("resolves cloudflared quick tunnel with X-Forwarded-Host absent", () => {
    const cloudflaredOrigins = knownOrigins({
      listenHost: "127.0.0.1",
      port: 6770,
      tunnelUrl: "https://quiet-river-1234.trycloudflare.com",
      publicUrl: null,
    });
    // Cloudflared forwards the tunnel Host directly without X-Forwarded-Host.
    expect(
      resolveRequestOrigin(cloudflaredOrigins, {
        host: "quiet-river-1234.trycloudflare.com",
        forwardedHost: undefined,
      }),
    ).toBe("https://quiet-river-1234.trycloudflare.com");
    // A host-rewriting proxy that rewrites Host to loopback and sends X-Forwarded-Proto: https
    // without X-Forwarded-Host still resolves to the tunnel's HTTPS origin.
    expect(
      resolveRequestOrigin(cloudflaredOrigins, {
        host: "127.0.0.1:6770",
        forwardedHost: undefined,
        forwardedProto: "https",
      }),
    ).toBe("https://quiet-river-1234.trycloudflare.com");
    // Spoofed Host with X-Forwarded-Proto: https is still rejected.
    expect(
      resolveRequestOrigin(cloudflaredOrigins, {
        host: "evil.example",
        forwardedHost: undefined,
        forwardedProto: "https",
      }),
    ).toBeNull();
  });

  test("resolves tailscale-funnel with X-Forwarded-Host on 443 and non-default ports", () => {
    const funnel443 = knownOrigins({
      listenHost: "127.0.0.1",
      port: 6770,
      tunnelUrl: "https://my-mac.tailnet.ts.net",
      publicUrl: null,
    });
    expect(
      resolveRequestOrigin(funnel443, {
        host: "127.0.0.1:6770",
        forwardedHost: "my-mac.tailnet.ts.net",
      }),
    ).toBe("https://my-mac.tailnet.ts.net");
    expect(
      resolveRequestOrigin(funnel443, {
        host: "127.0.0.1:6770",
        forwardedHost: "my-mac.tailnet.ts.net:443",
      }),
    ).toBe("https://my-mac.tailnet.ts.net");

    const funnel8443 = knownOrigins({
      listenHost: "127.0.0.1",
      port: 6770,
      tunnelUrl: "https://my-mac.tailnet.ts.net:8443",
      publicUrl: null,
    });
    expect(
      resolveRequestOrigin(funnel8443, {
        host: "127.0.0.1:6770",
        forwardedHost: "my-mac.tailnet.ts.net:8443",
      }),
    ).toBe("https://my-mac.tailnet.ts.net:8443");
    expect(
      resolveRequestOrigin(funnel8443, {
        host: "127.0.0.1:6770",
        forwardedHost: "my-mac.tailnet.ts.net",
      }),
    ).toBe("http://127.0.0.1:6770");
  });

  test("a wildcard listener answers on loopback", () => {
    const wildcard = knownOrigins({
      listenHost: "0.0.0.0",
      port: 6770,
      tunnelUrl: null,
      publicUrl: null,
    });
    expect(wildcard).toContain("http://127.0.0.1:6770");
    expect(wildcard).toContain("http://localhost:6770");
  });
});
