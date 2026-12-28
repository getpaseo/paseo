import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import type { DaemonTransport } from "../../daemon-client-transport-types.js";
import { openTunnelOnTransport } from "./tunnel-transport.js";

function createTransportFixture() {
  const events = new EventEmitter();
  function subscribe(event: string, listener: (...args: never[]) => void): () => void {
    events.on(event, listener);
    return () => events.off(event, listener);
  }
  const transport = {
    send: vi.fn(),
    close: vi.fn(() => events.emit("close")),
    onOpen: (listener) => subscribe("open", listener),
    onMessage: (listener) => subscribe("message", listener),
    onClose: (listener) => subscribe("close", listener),
    onError: (listener) => subscribe("error", listener),
  } satisfies DaemonTransport;
  return { events, transport };
}

describe("openTunnelOnTransport cancellation", () => {
  test.each(["before opening", "while connecting", "before sending hello", "while awaiting ready"])(
    "closes the transport when canceled %s",
    async (phase) => {
      const { events, transport } = createTransportFixture();
      const controller = new AbortController();
      if (phase === "before opening") controller.abort();
      const pending = openTunnelOnTransport(transport, {
        ticket: "ticket",
        timeoutMs: 15_000,
        signal: controller.signal,
      });
      if (phase === "before sending hello" || phase === "while awaiting ready") {
        events.emit("open");
      }
      if (phase === "while awaiting ready") {
        await Promise.resolve();
      }

      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(transport.send).toHaveBeenCalledTimes(phase === "while awaiting ready" ? 1 : 0);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(events.eventNames()).toEqual([]);
    },
  );

  test("hands transport ownership to the wire after ready", async () => {
    const { events, transport } = createTransportFixture();
    const controller = new AbortController();
    const pending = openTunnelOnTransport(transport, {
      ticket: "ticket",
      timeoutMs: 15_000,
      signal: controller.signal,
    });
    events.emit("open");
    await Promise.resolve();
    events.emit(
      "message",
      JSON.stringify({
        type: "tunnel_ready",
        maxFramePayloadBytes: 64 * 1024,
        initialStreamWindowBytes: 64 * 1024,
        initialConnectionWindowBytes: 256 * 1024,
      }),
      false,
    );
    const wire = await pending;
    controller.abort();
    expect(transport.close).not.toHaveBeenCalled();
    wire.close();
    expect(transport.close).toHaveBeenCalledOnce();
    expect(events.eventNames()).toEqual([]);
  });
});
