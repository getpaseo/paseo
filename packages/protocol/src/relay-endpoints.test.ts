import { describe, expect, test } from "vitest";
import { parseRelayEndpointInput, resolveRelayEndpoints } from "./relay-endpoints.js";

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
