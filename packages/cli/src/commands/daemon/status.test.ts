import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { runStatusCommand, daemonStatusCommand } from "./status.js";

async function startFakeStatusServer(delayMs: number): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;

  wss.on("connection", (ws) => {
    ws.send(
      JSON.stringify({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_test_timeout",
          hostname: "127.0.0.1",
          version: "0.18.2",
        },
      }),
    );

    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        type: string;
        payload?: { type?: string; requestId?: string };
      };
      if (msg.type === "session" && msg.payload?.type === "daemon.status.request") {
        const requestId = msg.payload.requestId;
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: "session",
                payload: {
                  type: "daemon.status.response",
                  payload: { requestId, status: "ok", pid: 12345 },
                },
              }),
            );
          }
        }, delayMs);
      }
    });
  });

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

describe("daemon status --timeout", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  test("exposes --timeout option with default 5 seconds", () => {
    const command = daemonStatusCommand();
    const timeoutOption = command.options.find((opt) => opt.long === "--timeout");
    expect(timeoutOption).toBeDefined();
    expect(timeoutOption?.description).toContain("5");
  });

  test("times out slow daemon status response when --timeout is shorter than response delay", async () => {
    const server = await startFakeStatusServer(400);
    closers.push(server.close);

    const result = await runStatusCommand(
      {
        daemonTarget: { kind: "endpoint", host: `127.0.0.1:${server.port}` },
        timeout: "0.1",
      },
      new Command("status"),
    );

    expect(result.data).toMatchObject({
      connectedDaemon: "reachable",
      serverId: "srv_test_timeout",
    });
    expect(String(result.data.note)).toContain("DAEMON_REQUEST_TIMEOUT");
  });

  test("succeeds with default 5s timeout when daemon responds within 5s", async () => {
    const server = await startFakeStatusServer(50);
    closers.push(server.close);

    const result = await runStatusCommand(
      {
        daemonTarget: { kind: "endpoint", host: `127.0.0.1:${server.port}` },
      },
      new Command("status"),
    );

    expect(result.data).toMatchObject({
      connectedDaemon: "reachable",
      serverId: "srv_test_timeout",
      daemonVersion: "0.18.2",
    });
    expect(result.data.note).toBeUndefined();
  });
});
