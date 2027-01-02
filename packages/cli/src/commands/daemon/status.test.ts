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
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_test_timeout",
            hostname: "127.0.0.1",
            version: "0.18.2",
            features: { daemonStatusRpc: true },
          },
        },
      }),
    );

    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        type: string;
        message?: { type?: string; requestId?: string };
      };
      if (msg.type === "session" && msg.message?.type === "daemon.get_status.request") {
        const requestId = msg.message.requestId;
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "daemon.get_status.response",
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

  test("exposes --timeout option that overrides the adaptive default", () => {
    const command = daemonStatusCommand();
    const timeoutOption = command.options.find((opt) => opt.long === "--timeout");
    expect(timeoutOption).toBeDefined();
    expect(timeoutOption?.description).toContain("adaptive");
  });

  test("times out slow daemon status response when --timeout is shorter than response delay", async () => {
    const server = await startFakeStatusServer(400);
    closers.push(server.close);

    await expect(
      runStatusCommand(
        {
          daemonTarget: { kind: "endpoint", host: `127.0.0.1:${server.port}` },
          timeout: "0.1",
        },
        new Command("status"),
      ),
    ).rejects.toThrow("No response to daemon.get_status.request after 100ms");
  });

  test("succeeds with the adaptive default timeout when daemon responds quickly", async () => {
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
    });
    expect(result.data.note).toBeUndefined();
  });
});
