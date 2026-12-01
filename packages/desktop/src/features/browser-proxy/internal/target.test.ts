import { describe, expect, test } from "vitest";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import {
  hostConnectionOf,
  parseBrowserProxyTarget,
  targetsEqual,
  type BrowserProxyTarget,
} from "./target.js";

const relay = {
  type: "relay",
  serverId: "srv-relay",
  relayEndpoint: "relay.example.test:443",
  useTls: true,
  daemonPublicKeyB64: "cHVibGljLWtleQ",
  minimumSecurityMode: "protected",
} as const;

const routedViaLocal = {
  type: "routed",
  serverId: "srv-dev",
  originServerId: "srv-mac",
  origin: { type: "directSocket", path: "/tmp/paseo.sock" },
} as const;

describe("parseBrowserProxyTarget", () => {
  test.each<[string, unknown, BrowserProxyTarget | null]>([
    [
      "direct TCP",
      { type: "directTcp", endpoint: " 10.0.0.5:6767 ", useTls: true, extra: 1 },
      { type: "directTcp", endpoint: "10.0.0.5:6767", useTls: true },
    ],
    [
      "remote SSH",
      { type: "remoteSsh", host: "me@box", sshPort: 2222, daemonPort: 7000 },
      { type: "remoteSsh", host: "me@box", sshPort: 2222, daemonPort: 7000 },
    ],
    ["relay", { ...relay }, relay],
    ["relay without a key", { ...relay, daemonPublicKeyB64: "" }, null],
    ["routed via a local socket origin", routedViaLocal, routedViaLocal],
    [
      "routed via a password-protected remote TCP origin",
      {
        type: "routed",
        serverId: "srv-b",
        originServerId: "srv-a",
        origin: { type: "directTcp", endpoint: "a.example.test:6767", password: "pw" },
      },
      {
        type: "routed",
        serverId: "srv-b",
        originServerId: "srv-a",
        origin: { type: "directTcp", endpoint: "a.example.test:6767", password: "pw" },
      },
    ],
    [
      "routed via a relay origin",
      { type: "routed", serverId: "srv-b", originServerId: "srv-relay", origin: relay },
      { type: "routed", serverId: "srv-b", originServerId: "srv-relay", origin: relay },
    ],
    [
      "routed via a named pipe origin",
      {
        type: "routed",
        serverId: "srv-b",
        originServerId: "srv-a",
        origin: { type: "directPipe", path: "\\\\.\\pipe\\paseo" },
      },
      {
        type: "routed",
        serverId: "srv-b",
        originServerId: "srv-a",
        origin: { type: "directPipe", path: "\\\\.\\pipe\\paseo" },
      },
    ],
    ["routed without an origin", { type: "routed", serverId: "b", originServerId: "a" }, null],
    [
      "routed through another routed origin",
      { type: "routed", serverId: "c", originServerId: "b", origin: routedViaLocal },
      null,
    ],
    ["directSocket as a top-level target", { type: "directSocket", path: "/tmp/p.sock" }, null],
    ["unknown type", { type: "carrier-pigeon" }, null],
    ["non-object", "directTcp", null],
  ])("%s", (_name, raw, expected) => {
    expect(parseBrowserProxyTarget(raw)).toEqual(expected);
  });
});

describe("targetsEqual", () => {
  test.each<[string, BrowserProxyTarget, BrowserProxyTarget, boolean]>([
    [
      "direct TCP with default TLS",
      { type: "directTcp", endpoint: "10.0.0.5:6767" },
      { type: "directTcp", endpoint: "10.0.0.5:6767", useTls: false },
      true,
    ],
    [
      "direct TCP with a different TLS mode",
      { type: "directTcp", endpoint: "10.0.0.5:6767" },
      { type: "directTcp", endpoint: "10.0.0.5:6767", useTls: true },
      false,
    ],
    [
      "remote SSH with a different SSH port",
      { type: "remoteSsh", host: "box", sshPort: 22 },
      { type: "remoteSsh", host: "box", sshPort: 2222 },
      false,
    ],
    ["identical relay", relay, { ...relay }, true],
    ["relay with a different key", relay, { ...relay, daemonPublicKeyB64: "b3RoZXI" }, false],
    ["identical routed", routedViaLocal, structuredClone(routedViaLocal), true],
    [
      "routed to a different destination",
      routedViaLocal,
      { ...routedViaLocal, serverId: "srv-other" },
      false,
    ],
    [
      "routed through a different origin connection",
      routedViaLocal,
      { ...routedViaLocal, origin: { type: "directTcp", endpoint: "127.0.0.1:6767" } },
      false,
    ],
    [
      "routed with a changed origin password",
      { ...routedViaLocal, origin: { ...routedViaLocal.origin, password: "a" } },
      { ...routedViaLocal, origin: { ...routedViaLocal.origin, password: "b" } },
      false,
    ],
    [
      "routed versus direct to the same server",
      routedViaLocal,
      { type: "directTcp", endpoint: "10.0.0.5:6767" },
      false,
    ],
  ])("%s", (_name, left, right, expected) => {
    expect(targetsEqual(left, right)).toBe(expected);
    expect(targetsEqual(right, left)).toBe(expected);
  });
});

test("keeps an origin password's surrounding whitespace verbatim", () => {
  expect(
    parseBrowserProxyTarget({
      type: "routed",
      serverId: "srv-b",
      originServerId: "srv-a",
      origin: { type: "directTcp", endpoint: "a.example.test:6767", password: "  pw with spaces " },
    }),
  ).toMatchObject({ origin: { password: "  pw with spaces " } });
});

describe("hostConnectionOf for SSH hosts", () => {
  test.each([
    [{ host: "::1", sshPort: 2222 }, "ssh://[::1]:2222"],
    [{ host: "[::1]", sshPort: 2222 }, "ssh://[::1]:2222"],
    [{ host: "me@[::1]", daemonPort: 7000 }, "ssh://me@[::1]?daemonPort=7000"],
    [{ host: "me@box" }, "ssh://me@box"],
  ])("%o dials %s", (target, expected) => {
    const connection = hostConnectionOf({ type: "remoteSsh", ...target });
    expect(connection).toBe(expected);
    expect(parseHostTarget(connection).kind).toBe("ssh");
  });
});
