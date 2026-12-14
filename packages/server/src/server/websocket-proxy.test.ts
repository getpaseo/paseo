import { once } from "node:events";
import pino from "pino";
import { expect, test } from "vitest";
import { WebSocket } from "ws";

import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

test.each([
  {
    name: "trusted loopback proxy",
    trustedProxies: undefined,
    forwardedFor: "100.64.0.7",
    address: "100.64.0.7",
    peer: "external",
  },
  {
    name: "proxy trust disabled",
    trustedProxies: [],
    forwardedFor: "100.64.0.7",
    address: "127.0.0.1",
    peer: "loopback",
  },
  {
    name: "untrusted intermediary",
    trustedProxies: undefined,
    forwardedFor: "192.0.2.9, 100.64.0.7",
    address: "100.64.0.7",
    peer: "external",
  },
  {
    name: "direct loopback",
    trustedProxies: undefined,
    forwardedFor: undefined,
    address: "127.0.0.1",
    peer: "loopback",
  },
])(
  "attributes a WebSocket connection with $name",
  async ({ trustedProxies, forwardedFor, address, peer }) => {
    const logs: string[] = [];
    const daemon = await createTestPaseoDaemon({
      trustedProxies,
      logger: pino({ level: "info" }, { write: (line) => logs.push(line) }),
    });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`, {
      headers: forwardedFor
        ? { "X-Forwarded-For": forwardedFor, "X-Forwarded-Proto": "https" }
        : {},
    });
    try {
      await once(socket, "open");
      const entry = logs
        .map((line) => JSON.parse(line))
        .find((line) => line.msg === "Client connected; awaiting hello");
      expect(entry).toMatchObject({ remoteAddress: address, peer });
    } finally {
      socket.terminate();
      await daemon.close();
    }
  },
);
