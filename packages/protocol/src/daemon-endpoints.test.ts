import { describe, expect, test } from "vitest";

import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
  CURRENT_RELAY_PROTOCOL_VERSION,
  extractHostPortFromWebSocketUrl,
  normalizeRelayProtocolVersion,
  parseConnectionUri,
  parseRelayConnectionUri,
  parseRelayEndpointInput,
  resolveRelayEndpoints,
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

describe("relay endpoint input", () => {
  test.each([
    ["wss://relay.example.com", "relay.example.com:443", true],
    ["https://relay.example.com", "relay.example.com:443", true],
    ["wss://relay.example.com:8443", "relay.example.com:8443", true],
    ["ws://relay.example.com", "relay.example.com:80", false],
    ["http://relay.example.com", "relay.example.com:80", false],
    ["http://relay.example.com:443", "relay.example.com:443", false],
    ["WSS://Relay.Example.COM/ws", "relay.example.com:443", true],
    ["relay.example.com", "relay.example.com:443", true],
    ["relay.example.com:443", "relay.example.com:443", true],
    ["relay.example.com:8787", "relay.example.com:8787", false],
    ["  relay.example.com:8787/  ", "relay.example.com:8787", false],
    ["relay.example.com:8787/ws", "relay.example.com:8787", false],
    ["relay.example.com/ws/", "relay.example.com:443", true],
    ["relay_1:8787", "relay_1:8787", false],
    ["[2001:DB8::1]:443", "[2001:db8::1]:443", true],
    ["[::1]:8787/ws", "[::1]:8787", false],
    ["[::1]", "[::1]:443", true],
    ["wss://[::1]", "[::1]:443", true],
    ["localhost:8787", "localhost:8787", false],
    ["127.0.0.1:8787", "127.0.0.1:8787", false],
    ["10.0.0.5", "10.0.0.5:443", true],
    ["relay.example.com:1", "relay.example.com:1", false],
    ["relay.example.com:65535", "relay.example.com:65535", false],
  ])("reads %j as %s with useTls=%s", (raw, endpoint, useTls) => {
    expect(parseRelayEndpointInput(raw)).toEqual({ ok: true, endpoint, useTls });
  });

  test.each([
    ["relay.example.com:8787", true],
    ["relay.example.com:443", false],
    ["ws://relay.example.com:8787", true],
    ["wss://relay.example.com", false],
  ])("lets an explicit useTls decide for %j", (raw, useTls) => {
    expect(parseRelayEndpointInput(raw, useTls)).toMatchObject({ ok: true, useTls });
  });

  test.each([
    ["", "Enter a relay address"],
    ["   ", "Enter a relay address"],
    ["relay.example.com:0", "Port must be between 1 and 65535"],
    ["relay.example.com:65536", "Port must be between 1 and 65535"],
    ["relay.example.com:port", "Port must be between 1 and 65535"],
    ["relay.example.com:", "Port must be between 1 and 65535"],
    ["[::1]:0", "Port must be between 1 and 65535"],
    ["wss://user:pass@relay.example.com", "Remove the username and password"],
    ["user@relay.example.com:443", "Remove the username and password"],
    ["wss://relay.example.com/ws?token=1", "Remove everything after ? or #"],
    ["relay.example.com#top", "Remove everything after ? or #"],
    ["ftp://relay.example.com", "Use wss://, https://, ws://, or http://"],
    ["relay://relay.example.com:443", "Use wss://, https://, ws://, or http://"],
    ["wss://relay.example.com/relay", "Remove the path — use host:port or wss://host"],
    ["relay.example.com/ws/v2", "Remove the path — use host:port or wss://host"],
    ["wss://", "Enter a valid host, like relay.example.com"],
    [":443", "Enter a valid host, like relay.example.com"],
    ["relay example.com:443", "Enter a valid host, like relay.example.com"],
    ["999.1.1.1:443", "Enter a valid host, like relay.example.com"],
    ["[::1", "Enter a valid host, like relay.example.com"],
    ["[:::1]:443", "Enter a valid host, like relay.example.com"],
    ["[relay]:443", "Enter a valid host, like relay.example.com"],
    ["::1", "Put brackets around the IPv6 address, like [::1]:443"],
    ["2001:db8::1:443", "Put brackets around the IPv6 address, like [::1]:443"],
  ])("rejects %j", (raw, error) => {
    expect(parseRelayEndpointInput(raw)).toEqual({ ok: false, error });
  });
});

describe("relay endpoint settings", () => {
  const hosted = { endpoint: "relay.paseo.sh:443", useTls: true };

  test("default to the hosted relay on both sides", () => {
    expect(resolveRelayEndpoints({})).toEqual({
      ok: true,
      ...hosted,
      publicEndpoint: hosted.endpoint,
      publicUseTls: true,
    });
  });

  test.each([
    // Only the daemon side is set, so other devices use the same address.
    [{ endpoint: "10.0.0.5:8787" }, "10.0.0.5:8787", false],
    [{ endpoint: "10.0.0.5:8787", publicUseTls: true }, "10.0.0.5:8787", true],
    // A plaintext container address behind a TLS reverse proxy.
    [
      { endpoint: "relay:8787", publicEndpoint: "relay.example.com:443" },
      "relay.example.com:443",
      true,
    ],
    [
      { endpoint: "wss://relay.internal", publicEndpoint: "http://localhost" },
      "localhost:80",
      false,
    ],
    // A bare port says nothing about TLS, so it follows the daemon side as it always has.
    [
      { endpoint: "relay.internal:443", publicEndpoint: "relay.example.com:8443" },
      "relay.example.com:8443",
      true,
    ],
    [
      { endpoint: "relay:8787", publicEndpoint: "relay.example.com:9000" },
      "relay.example.com:9000",
      false,
    ],
    [
      { endpoint: "relay:8787", publicEndpoint: "relay.example.com:443", publicUseTls: false },
      "relay.example.com:443",
      false,
    ],
  ])("resolve %j for other devices", (input, publicEndpoint, publicUseTls) => {
    expect(resolveRelayEndpoints(input)).toMatchObject({ ok: true, publicEndpoint, publicUseTls });
  });

  test("name the setting that is invalid", () => {
    expect(resolveRelayEndpoints({ endpoint: "" })).toEqual({
      ok: false,
      field: "endpoint",
      error: "Enter a relay address",
    });
    expect(resolveRelayEndpoints({ publicEndpoint: "relay.example.com:0" })).toEqual({
      ok: false,
      field: "publicEndpoint",
      error: "Port must be between 1 and 65535",
    });
  });
});
