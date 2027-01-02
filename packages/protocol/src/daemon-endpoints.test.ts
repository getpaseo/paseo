import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
  CURRENT_RELAY_PROTOCOL_VERSION,
  extractHostPortFromWebSocketUrl,
  normalizeRelayProtocolVersion,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  serializeConnectionUri,
  serializeConnectionUriForStorage,
  shouldUseTlsForDefaultHostedRelay,
} from "./daemon-endpoints.js";

describe("connection URI parsing", () => {
  test("round-trips a tcp host and port", () => {
    const parsed = parseConnectionUri("tcp://localhost:6767");

    expect(parsed).toEqual({
      host: "localhost",
      port: 6767,
      isIpv6: false,
      useTls: false,
    });
    expect(serializeConnectionUri(parsed)).toBe("tcp://localhost:6767");
  });

  test("round-trips an SSL-enabled tcp host and port", () => {
    const parsed = parseConnectionUri("tcp://example.com:443?ssl=true");

    expect(parsed).toEqual({
      host: "example.com",
      port: 443,
      isIpv6: false,
      useTls: true,
    });
    expect(serializeConnectionUri(parsed)).toBe("tcp://example.com:443?ssl=true");
  });

  test("round-trips an IPv6 host", () => {
    const parsed = parseConnectionUri("tcp://[::1]:6767?ssl=true");

    expect(parsed).toEqual({
      host: "::1",
      port: 6767,
      isIpv6: true,
      useTls: true,
    });
    expect(serializeConnectionUri(parsed)).toBe("tcp://[::1]:6767?ssl=true");
  });

  test("rejects a missing port", () => {
    expect(() => parseConnectionUri("tcp://localhost")).toThrow("Connection URI port is required");
  });

  test("rejects an invalid scheme", () => {
    expect(() => parseConnectionUri("http://localhost:6767")).toThrow(
      "Connection URI protocol must be tcp:",
    );
  });

  test("parses password without including it in the public serializer", () => {
    const parsed = parseConnectionUri("tcp://localhost:6767?ssl=true&password=secret");

    expect(parsed).toEqual({
      host: "localhost",
      port: 6767,
      isIpv6: false,
      useTls: true,
      password: "secret",
    });
    expect(serializeConnectionUri(parsed)).toBe("tcp://localhost:6767?ssl=true");
    expect(serializeConnectionUriForStorage(parsed)).toBe(
      "tcp://localhost:6767?ssl=true&password=secret",
    );
  });

  test("rejects userinfo passwords", () => {
    expect(() => parseConnectionUri("tcp://:secret@localhost:6767?ssl=true")).toThrow(
      "Connection URI userinfo is not supported",
    );
  });

  test("round-trips invite parameter without exposing it in public serializeConnectionUri", () => {
    const parsed = parseConnectionUri("tcp://localhost:6767?ssl=true&invite=inv_tok_123");

    expect(parsed).toEqual({
      host: "localhost",
      port: 6767,
      isIpv6: false,
      useTls: true,
      invite: "inv_tok_123",
    });
    expect(serializeConnectionUri(parsed)).toBe("tcp://localhost:6767?ssl=true");
    expect(serializeConnectionUriForStorage(parsed)).toBe(
      "tcp://localhost:6767?ssl=true&invite=inv_tok_123",
    );
  });
});

describe("connection URI parsing with legacy non-special-scheme URL parsing", () => {
  // Mirrors browsers such as HuaweiBrowser (ArkWeb) that parse `tcp:` URLs as opaque paths.
  class OpaqueTcpUrl extends URL {
    constructor(input: string | URL, base?: string | URL) {
      super(input, base);
      if (this.protocol === "tcp:") {
        Object.defineProperty(this, "hostname", { value: "" });
        Object.defineProperty(this, "port", { value: "" });
      }
    }
  }

  beforeEach(() => {
    vi.stubGlobal("URL", OpaqueTcpUrl);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("parses a host, port, and password", () => {
    expect(parseConnectionUri("tcp://100.66.69.36:6767?password=secret")).toEqual({
      host: "100.66.69.36",
      port: 6767,
      isIpv6: false,
      useTls: false,
      password: "secret",
    });
  });

  test("parses an IPv6 host with SSL", () => {
    expect(parseConnectionUri("tcp://[::1]:6767?ssl=true")).toEqual({
      host: "::1",
      port: 6767,
      isIpv6: true,
      useTls: true,
    });
  });

  test("keeps an explicit port 80", () => {
    expect(parseConnectionUri("tcp://localhost:80")).toEqual({
      host: "localhost",
      port: 80,
      isIpv6: false,
      useTls: false,
    });
  });

  test("rejects a missing port", () => {
    expect(() => parseConnectionUri("tcp://localhost")).toThrow("Connection URI port is required");
  });

  test("rejects userinfo passwords", () => {
    expect(() => parseConnectionUri("tcp://:secret@localhost:6767")).toThrow(
      "Connection URI userinfo is not supported",
    );
  });
});

describe("daemon websocket URLs", () => {
  test("uses ws for port 443 when TLS is disabled", () => {
    expect(buildDaemonWebSocketUrl("example.com:443", { useTls: false })).toBe(
      "ws://example.com:443/ws",
    );
  });

  test("uses wss for non-443 ports when TLS is enabled", () => {
    expect(buildDaemonWebSocketUrl("example.com:6767", { useTls: true })).toBe(
      "wss://example.com:6767/ws",
    );
  });
});

describe("relay websocket URL versioning", () => {
  test("defaults relay URLs to v2", () => {
    const url = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: true,
        serverId: "srv_test",
        role: "client",
      }),
    );

    expect(url.searchParams.get("v")).toBe(CURRENT_RELAY_PROTOCOL_VERSION);
    expect(url.searchParams.has("connectionId")).toBe(false);
  });

  test("includes connectionId when provided (server data sockets)", () => {
    const url = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: true,
        serverId: "srv_test",
        role: "server",
        connectionId: "conn_abc123",
      }),
    );

    expect(url.searchParams.get("connectionId")).toBe("conn_abc123");
  });

  test("uses routeId in ?serverId= when provided and falls back to serverId", () => {
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const withRoute = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: true,
        serverId: "srv_test",
        routeId,
        role: "client",
      }),
    );
    expect(withRoute.searchParams.get("serverId")).toBe(routeId);

    const withoutRoute = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: true,
        serverId: "srv_test",
        role: "client",
      }),
    );
    expect(withoutRoute.searchParams.get("serverId")).toBe("srv_test");
  });

  test("allows explicitly requesting v1 relay URLs", () => {
    const url = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: true,
        serverId: "srv_test",
        role: "server",
        version: "1",
      }),
    );

    expect(url.searchParams.get("v")).toBe("1");
  });

  test("normalizes numeric relay versions", () => {
    expect(normalizeRelayProtocolVersion(2)).toBe("2");
    expect(normalizeRelayProtocolVersion(1)).toBe("1");
  });

  test("rejects unsupported relay versions", () => {
    expect(() => normalizeRelayProtocolVersion("3")).toThrow('Relay version must be "1" or "2"');
  });
});

describe("relay websocket URLs", () => {
  test("uses ws for port 443 when TLS is disabled", () => {
    const url = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:443",
        useTls: false,
        serverId: "srv_test",
        role: "client",
      }),
    );

    expect(url.protocol).toBe("ws:");
  });

  test("uses wss for non-443 ports when TLS is enabled", () => {
    const url = new URL(
      buildRelayWebSocketUrl({
        endpoint: "relay.paseo.sh:6767",
        useTls: true,
        serverId: "srv_test",
        role: "client",
      }),
    );

    expect(url.protocol).toBe("wss:");
  });

  test("round-trips IPv6 relay endpoints with TLS enabled", () => {
    const wsUrl = buildRelayWebSocketUrl({
      endpoint: "[::1]:443",
      useTls: true,
      serverId: "srv_test",
      role: "client",
    });
    const url = new URL(wsUrl);

    expect(url.protocol).toBe("wss:");
    expect(extractHostPortFromWebSocketUrl(wsUrl)).toBe("[::1]:443");
  });
});

describe("shouldUseTlsForDefaultHostedRelay", () => {
  test("returns true for the hosted Paseo relay on port 443", () => {
    expect(shouldUseTlsForDefaultHostedRelay("relay.paseo.sh:443")).toBe(true);
  });

  test("returns true for any self-hosted relay on port 443", () => {
    expect(shouldUseTlsForDefaultHostedRelay("relay.example.com:443")).toBe(true);
  });

  test("returns true for an IPv6 relay on port 443", () => {
    expect(shouldUseTlsForDefaultHostedRelay("[::1]:443")).toBe(true);
  });

  test("returns false for a relay on a non-443 port", () => {
    expect(shouldUseTlsForDefaultHostedRelay("relay.example.com:8080")).toBe(false);
  });

  test("returns false for malformed endpoints", () => {
    expect(shouldUseTlsForDefaultHostedRelay("not-an-endpoint")).toBe(false);
  });
});

describe("relay connection URI", () => {
  test("round-trips the offer and password through a direct URI and connect wrapper", () => {
    const parts = {
      offer: {
        v: 2 as const,
        serverId: "srv_test",
        daemonPublicKeyB64: "abc+/=",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      },
      password: "two words",
    };
    const uri = serializeRelayConnectionUri(parts);
    expect(parseRelayConnectionUri(uri)).toEqual(parts);
    expect(
      parseRelayConnectionUri(`https://app.paseo.sh/#connect=${encodeURIComponent(uri)}`),
    ).toEqual(parts);
  });
});

describe("relay connection URI security mode", () => {
  test("round-trips a protected minimum security mode", () => {
    const uri = serializeRelayConnectionUri({
      offer: {
        v: 2,
        serverId: "srv_test",
        daemonPublicKeyB64: "key",
        relay: { endpoint: "relay.example.com:443", useTls: true },
        minimumSecurityMode: "protected",
      },
    });

    expect(new URL(uri).searchParams.get("security")).toBe("protected");
    expect(parseRelayConnectionUri(uri).offer.minimumSecurityMode).toBe("protected");
  });

  test("omits the security parameter when the offer has no minimum", () => {
    const uri = serializeRelayConnectionUri({
      offer: {
        v: 2,
        serverId: "srv_test",
        daemonPublicKeyB64: "key",
        relay: { endpoint: "relay.example.com:443", useTls: true },
      },
    });

    expect(new URL(uri).searchParams.has("security")).toBe(false);
    expect(parseRelayConnectionUri(uri).offer).not.toHaveProperty("minimumSecurityMode");
  });

  test("rejects an unknown security mode instead of silently downgrading", () => {
    expect(() =>
      parseRelayConnectionUri("relay://relay.example.com:443/srv_test?key=k&security=legacy"),
    ).toThrow("unsupported security mode");
  });

  test("round-trips v: 3 route= query parameter through relay:// and #connect= URIs", () => {
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const parts = {
      offer: {
        v: 3 as const,
        serverId: "srv_test",
        daemonPublicKeyB64: "abc+/=",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
        minimumSecurityMode: "protected" as const,
      },
      password: "two words",
    };

    const uri = serializeRelayConnectionUri(parts);
    const parsedUrl = new URL(uri);
    expect(parsedUrl.pathname).toBe("/srv_test");
    expect(parsedUrl.searchParams.get("route")).toBe(routeId);
    expect(parseRelayConnectionUri(uri)).toEqual(parts);
    expect(
      parseRelayConnectionUri(`https://app.paseo.sh/#connect=${encodeURIComponent(uri)}`),
    ).toEqual(parts);
  });

  test("applies port-443 TLS default when serializing v3 offers that omit useTls while preserving explicit false", () => {
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const omittedTlsUri = serializeRelayConnectionUri({
      offer: {
        v: 3,
        serverId: "srv_test",
        daemonPublicKeyB64: "abc",
        relay: { endpoint: "relay.paseo.sh:443", routeId },
      },
    });
    expect(new URL(omittedTlsUri).searchParams.get("ssl")).toBe("true");
    expect(parseRelayConnectionUri(omittedTlsUri).offer.relay.useTls).toBe(true);

    const explicitFalseUri = serializeRelayConnectionUri({
      offer: {
        v: 3,
        serverId: "srv_test",
        daemonPublicKeyB64: "abc",
        relay: { endpoint: "relay.paseo.sh:443", useTls: false, routeId },
      },
    });
    expect(new URL(explicitFalseUri).searchParams.has("ssl")).toBe(false);
    expect(parseRelayConnectionUri(explicitFalseUri).offer.relay.useTls).toBe(false);
  });

  test.each([
    "relay://relay.example.com:443/srv_test?key=k&route=",
    "relay://relay.example.com:443/srv_test?key=k&route=srv_other",
    "relay://relay.example.com:443/srv_test?key=k&route=rt-bad",
    "relay://relay.example.com:443/srv_test?key=k&route=rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq&route=rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq",
  ])("rejects invalid route parameter in %s", (badUri) => {
    expect(() => parseRelayConnectionUri(badUri)).toThrow();
  });

  test("round-trips invite query parameter on relay:// URIs", () => {
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const parts = {
      offer: {
        v: 3 as const,
        serverId: "srv_test",
        daemonPublicKeyB64: "abc+/=",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
        minimumSecurityMode: "protected" as const,
        invite: "inv_relay_123",
      },
    };

    const uri = serializeRelayConnectionUri(parts);
    expect(new URL(uri).searchParams.get("invite")).toBe("inv_relay_123");
    expect(parseRelayConnectionUri(uri)).toEqual(parts);
  });

  test("serializes the relay invitation from the offer only", () => {
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const offer = {
      v: 3 as const,
      serverId: "srv_test",
      daemonPublicKeyB64: "abc+/=",
      relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
    };
    const staleTopLevelInvite = { offer, invite: "inv_stale" } as unknown as Parameters<
      typeof serializeRelayConnectionUri
    >[0];

    const uri = serializeRelayConnectionUri(staleTopLevelInvite);

    expect(new URL(uri).searchParams.has("invite")).toBe(false);
    expect(parseRelayConnectionUri(uri)).toEqual({ offer });
  });
});
