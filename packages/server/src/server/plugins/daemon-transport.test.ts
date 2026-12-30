import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { createPluginDaemonTransportFactory } from "./daemon-transport.js";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";

describe("plugin daemon IPC transport", () => {
  it("preserves incoming text and binary frame order", async () => {
    let receive: ((message: PluginProcessRequest) => void) | null = null;
    const sent: PluginProcessMessage[] = [];
    const factory = createPluginDaemonTransportFactory({
      send(message) {
        sent.push(message);
      },
      onMessage(handler) {
        receive = handler;
        return () => {
          receive = null;
        };
      },
    });
    const transport = factory({ url: "ipc://plugin" });
    const frames: Array<{ data: unknown; isBinary: boolean }> = [];
    transport.onMessage((data, isBinary) => frames.push({ data, isBinary }));
    const opened = new Promise<void>((resolve) => transport.onOpen(resolve));

    await opened;
    receive?.({ type: "paseo_frame", data: "first", isBinary: false });
    receive?.({ type: "paseo_frame", data: new Uint8Array([7, 8]), isBinary: true });
    transport.send("outbound");

    expect(frames).toEqual([
      { data: "first", isBinary: false },
      { data: new Uint8Array([7, 8]), isBinary: true },
    ]);
    expect(sent).toEqual([{ type: "paseo_frame", data: "outbound", isBinary: false }]);
  });

  describe("with a known server_info", () => {
    const serverInfo: ServerInfoStatusPayload & { futureAccountField: string } = {
      status: "server_info",
      serverId: "daemon",
      hostname: "host",
      version: "1.2.3",
      features: { creationLifecycle: true },
      permissions: ["access.manage"],
      futureAccountField: "private",
    };

    async function openTransport() {
      const sent: PluginProcessMessage[] = [];
      const transport = createPluginDaemonTransportFactory(
        { send: (message) => sent.push(message), onMessage: () => () => {} },
        "scope",
        serverInfo,
      )({ url: "ipc://plugin" });
      const received: unknown[] = [];
      transport.onMessage((data) => received.push(JSON.parse(String(data))));
      await new Promise<void>((resolve) => transport.onOpen(resolve));
      transport.send("hello");
      await Promise.resolve();
      return { transport, sent, received };
    }

    it("answers the hello without the daemon, leaving out whose connection it was", async () => {
      const { sent, received } = await openTransport();

      expect(sent).toEqual([]);
      expect(received).toEqual([
        {
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "daemon",
              hostname: "host",
              version: "1.2.3",
              features: { creationLifecycle: true },
            },
          },
        },
      ]);
    });

    it("sends the hello once, right before the first other frame", async () => {
      const { transport, sent } = await openTransport();

      transport.send("first");
      transport.send("second");

      const frame = { type: "paseo_frame", isBinary: false, callScopeId: "scope" };
      expect(sent).toEqual([
        { ...frame, data: "hello" },
        { ...frame, data: "first" },
        { ...frame, data: "second" },
      ]);
    });

    it("never sends the hello when closed unused", async () => {
      const { transport, sent } = await openTransport();

      transport.close();

      expect(sent).toEqual([{ type: "paseo_close", callScopeId: "scope" }]);
    });
  });
});
