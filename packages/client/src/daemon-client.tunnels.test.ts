import { describe, expect, test } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";

function createFakeTransport(features: Record<string, boolean | undefined>): {
  transport: DaemonTransport;
  sent: unknown[];
} {
  const sent: unknown[] = [];
  const openHandlers = new Set<() => void>();
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const closeHandlers = new Set<(event?: unknown) => void>();
  const errorHandlers = new Set<(event?: unknown) => void>();

  const emitMessage = (text: string) => {
    queueMicrotask(() => {
      for (const handler of messageHandlers) {
        void handler(text, false);
      }
    });
  };

  const transport: DaemonTransport = {
    onOpen(handler) {
      openHandlers.add(handler);
      queueMicrotask(() => handler());
      return () => openHandlers.delete(handler);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    send(data) {
      if (typeof data !== "string") return;
      const parsed = JSON.parse(data) as {
        type: string;
        message?: Record<string, unknown>;
      };
      sent.push(parsed);

      if (parsed.type === "hello") {
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_test",
                version: "0.18.2",
                features,
              },
            },
          }),
        );
        return;
      }

      if (parsed.type !== "session" || !parsed.message) return;
      const requestId = parsed.message.requestId;
      if (typeof requestId !== "string") return;

      if (parsed.message.type === "tunnel.providers.list.request") {
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: "tunnel.providers.list.response",
              payload: {
                requestId,
                providers: [
                  {
                    id: "cloudflared",
                    pluginId: "cloudflared-tunnel",
                    label: "Cloudflare Tunnel",
                    availability: { status: "available", detail: "quick tunnel" },
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      if (parsed.message.type === "tunnel.exposure.open.request") {
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: "tunnel.exposure.open.response",
              payload: {
                requestId,
                exposure: {
                  id: parsed.message.id ?? "tun_1",
                  providerId: parsed.message.providerId,
                  target: {
                    host: parsed.message.host,
                    port: parsed.message.port,
                    label: parsed.message.label,
                    slug: parsed.message.slug,
                  },
                  state: "ready",
                  url: "https://demo.trycloudflare.com",
                  stability: "ephemeral",
                  detail: null,
                  error: null,
                  createdAt: "2026-11-30T10:00:00.000Z",
                  updatedAt: "2026-11-30T10:00:01.000Z",
                },
              },
            },
          }),
        );
        return;
      }

      if (parsed.message.type === "tunnel.exposure.close.request") {
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: "tunnel.exposure.close.response",
              payload: {
                requestId,
                exposureId: parsed.message.exposureId,
                closed: true,
              },
            },
          }),
        );
      }
    },
    close() {
      for (const handler of closeHandlers) {
        handler({ code: 1000, reason: "closed" });
      }
    },
  };

  return { transport, sent };
}

describe("DaemonClient tunnel provider RPCs", () => {
  test("fails closed with unsupported_capability when daemon does not advertise tunnelProviders", async () => {
    const { transport, sent } = createFakeTransport({});
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client",
      transportFactory: () => transport,
    });
    await client.connect();

    await expect(client.listTunnelProviders()).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await expect(
      client.openTunnelExposure({
        providerId: "cloudflared",
        host: "127.0.0.1",
        port: 3000,
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(client.closeTunnelExposure("service:wks_1:web")).rejects.toMatchObject({
      code: "unsupported_capability",
    });

    expect(
      sent.some((entry) =>
        String((entry as { message?: { type?: string } }).message?.type ?? "").startsWith(
          "tunnel.",
        ),
      ),
    ).toBe(false);

    await client.close();
  });

  test("lists tunnel providers, opens an exposure, and closes an exposure", async () => {
    const { transport } = createFakeTransport({ tunnelProviders: true });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client",
      transportFactory: () => transport,
    });
    await client.connect();

    const providers = await client.listTunnelProviders("req-list");
    expect(providers).toEqual({
      requestId: "req-list",
      providers: [
        {
          id: "cloudflared",
          pluginId: "cloudflared-tunnel",
          label: "Cloudflare Tunnel",
          availability: { status: "available", detail: "quick tunnel" },
        },
      ],
    });

    const opened = await client.openTunnelExposure({
      id: "service:wks_1:web",
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 3000,
      label: "web",
      slug: "web--app",
      requestId: "req-open",
    });
    expect(opened.exposure).toMatchObject({
      id: "service:wks_1:web",
      providerId: "cloudflared",
      state: "ready",
      url: "https://demo.trycloudflare.com",
      stability: "ephemeral",
    });

    const closed = await client.closeTunnelExposure("service:wks_1:web", "req-close");
    expect(closed).toEqual({
      requestId: "req-close",
      exposureId: "service:wks_1:web",
      closed: true,
    });

    await client.close();
  });
});
