import type { WebSocketFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import { expect, test } from "vitest";
import { withIpv6HandshakeHeaders } from "./websocket-factory.ios";

function captureHandshake() {
  const requests: Parameters<WebSocketFactory>[] = [];
  const nativeFactory: WebSocketFactory = (url, options) => {
    requests.push([url, options]);
    return { readyState: 0, send() {}, close() {} };
  };
  nativeFactory.supportsDrain = false;
  return { factory: withIpv6HandshakeHeaders(nativeFactory), requests };
}

test.each([
  ["ws://[fd00::1]:6767/ws", "[fd00::1]:6767", "http://[fd00::1]:6767"],
  ["wss://[fd00::1]:8443/ws", "[fd00::1]:8443", "https://[fd00::1]:8443"],
  ["ws://[fd00::1]/ws", "[fd00::1]", "http://[fd00::1]"],
  ["wss://[fd00::1]/ws", "[fd00::1]", "https://[fd00::1]"],
  ["ws://[fd00::1]:80/ws", "[fd00::1]", "http://[fd00::1]"],
  ["wss://[fd00::1]:443/ws", "[fd00::1]", "https://[fd00::1]"],
])("sends bracketed IPv6 Host and Origin for %s", (url, host, origin) => {
  const { factory, requests } = captureHandshake();
  const protocols = ["paseo"];
  const headers = { Authorization: "Bearer credential" };

  factory(url, { headers, protocols });

  expect(requests).toEqual([
    [url, { headers: { ...headers, Host: host, Origin: origin }, protocols }],
  ]);
  expect(headers).toEqual({ Authorization: "Bearer credential" });
  expect(factory.supportsDrain).toBe(false);
});

test.each([
  [{ hOsT: "example.test:6767" }, { Origin: "http://[fd00::1]:6767" }],
  [{ oRiGiN: "https://example.test" }, { Host: "[fd00::1]:6767" }],
] satisfies [Record<string, string>, Record<string, string>][])(
  "preserves explicit handshake headers regardless of case",
  (headers, defaults) => {
    const { factory, requests } = captureHandshake();
    const url = "ws://[fd00::1]:6767/ws";

    factory(url, { headers });

    expect(requests).toEqual([[url, { headers: { ...headers, ...defaults } }]]);
  },
);

test.each(["ws://127.0.0.1:6767/ws", "wss://relay.example.test/ws?target=[fd00::1]"])(
  "leaves headers to the native factory for %s",
  (url) => {
    const { factory, requests } = captureHandshake();
    const options = { headers: { Authorization: "Bearer credential" } };

    factory(url, options);

    expect(requests).toEqual([[url, options]]);
  },
);
