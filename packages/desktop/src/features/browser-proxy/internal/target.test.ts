import { describe, expect, test } from "vitest";
import type { HostTransportSpec } from "@getpaseo/protocol/host-target";
import { isWorkspaceForwardTarget, parseBrowserProxyTarget, targetsEqual } from "./target.js";

const relay =
  "relay://relay.example.test:443/srv-relay?key=cHVibGljLWtleQ&ssl=true&security=protected";
const routedViaLocal = { via: "unix:///tmp/paseo.sock", serverId: "srv-dev" } as const;

describe("parseBrowserProxyTarget", () => {
  test.each<[string, unknown, HostTransportSpec | null]>([
    ["direct TCP", " tcp://10.0.0.5:6767?ssl=true ", "tcp://10.0.0.5:6767?ssl=true"],
    ["remote SSH", "ssh://me@box:2222?daemonPort=7000", "ssh://me@box:2222?daemonPort=7000"],
    ["relay", relay, relay],
    ["an empty connection", "", null],
    ["an invalid connection", "tcp://10.0.0.5", null],
    ["routed via a local socket origin", routedViaLocal, routedViaLocal],
    [
      "routed via a password-protected remote TCP origin",
      { via: "tcp://a.example.test:6767", serverId: "srv-b", originPassword: "pw", extra: 1 },
      { via: "tcp://a.example.test:6767", serverId: "srv-b", originPassword: "pw" },
    ],
    [
      "routed via a named pipe origin",
      { via: "pipe://\\\\.\\pipe\\paseo", serverId: "srv-b" },
      { via: "pipe://\\\\.\\pipe\\paseo", serverId: "srv-b" },
    ],
    ["routed without an origin", { serverId: "srv-b" }, null],
    ["routed without a destination", { via: "tcp://a.example.test:6767", serverId: " " }, null],
    ["routed via an invalid origin", { via: "not a host", serverId: "srv-b" }, null],
    ["routed through another routed origin", { via: routedViaLocal, serverId: "srv-c" }, null],
    ["a number", 6767, null],
  ])("%s", (_name, raw, expected) => {
    expect(parseBrowserProxyTarget(raw)).toEqual(expected);
  });

  test("keeps an origin password's surrounding whitespace verbatim", () => {
    expect(
      parseBrowserProxyTarget({
        via: "tcp://a.example.test:6767",
        serverId: "srv-b",
        originPassword: "  pw with spaces ",
      }),
    ).toMatchObject({ originPassword: "  pw with spaces " });
  });
});

test("workspace forwards require the routed or relay destination to match the ticket host", () => {
  expect(isWorkspaceForwardTarget("srv-dev", routedViaLocal)).toBe(true);
  expect(isWorkspaceForwardTarget("srv-other", routedViaLocal)).toBe(false);
  expect(isWorkspaceForwardTarget("srv-relay", relay)).toBe(true);
  expect(isWorkspaceForwardTarget("srv-other", relay)).toBe(false);
  expect(isWorkspaceForwardTarget("srv-dev", routedViaLocal.via)).toBe(false);
});

describe("targetsEqual", () => {
  test.each<[string, HostTransportSpec, HostTransportSpec, boolean]>([
    ["identical connections", "tcp://10.0.0.5:6767", "tcp://10.0.0.5:6767", true],
    ["a different TLS mode", "tcp://10.0.0.5:6767", "tcp://10.0.0.5:6767?ssl=true", false],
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
      { ...routedViaLocal, via: "tcp://127.0.0.1:6767" },
      false,
    ],
    [
      "routed with a changed origin password",
      { ...routedViaLocal, originPassword: "a" },
      { ...routedViaLocal, originPassword: "b" },
      false,
    ],
    ["routed versus direct to the origin", routedViaLocal, routedViaLocal.via, false],
  ])("%s", (_name, left, right, expected) => {
    expect(targetsEqual(left, right)).toBe(expected);
    expect(targetsEqual(right, left)).toBe(expected);
  });
});
