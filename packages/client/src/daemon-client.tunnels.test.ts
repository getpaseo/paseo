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

      if (
        parsed.message.type === "workspace.script.tunnel.open.request" ||
        parsed.message.type === "workspace.script.tunnel.close.request"
      ) {
        const opening = parsed.message.type === "workspace.script.tunnel.open.request";
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: opening
                ? "workspace.script.tunnel.open.response"
                : "workspace.script.tunnel.close.response",
              payload: {
                requestId,
                workspaceId: parsed.message.workspaceId,
                scriptName: parsed.message.scriptName,
                script: {
                  scriptName: parsed.message.scriptName,
                  type: "service",
                  hostname: "web",
                  port: 3000,
                  tunnel: opening
                    ? {
                        exposureId: "service:wks_1:web",
                        providerId: parsed.message.providerId,
                        state: "ready",
                        url: "https://demo.trycloudflare.com",
                        stability: "ephemeral",
                        detail: null,
                        error: null,
                      }
                    : null,
                  lifecycle: "running",
                  health: "healthy",
                },
                error: null,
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

function sentMessageTypes(sent: unknown[]): string[] {
  return sent.map((entry) =>
    String((entry as { message?: { type?: string } }).message?.type ?? ""),
  );
}

describe("DaemonClient tunnel RPCs", () => {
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
    expect(sentMessageTypes(sent).some((type) => type.startsWith("tunnel."))).toBe(false);

    await client.close();
  });

  test("refuses script tunnels on a daemon that has tunnel providers but not script tunnels", async () => {
    const { transport, sent } = createFakeTransport({ tunnelProviders: true });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client",
      transportFactory: () => transport,
    });
    await client.connect();

    await expect(
      client.openWorkspaceScriptTunnel({
        workspaceId: "wks_1",
        scriptName: "web",
        providerId: "cloudflared",
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(
      client.closeWorkspaceScriptTunnel({ workspaceId: "wks_1", scriptName: "web" }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    expect(sentMessageTypes(sent).some((type) => type.startsWith("workspace.script.tunnel."))).toBe(
      false,
    );

    await client.close();
  });

  test("lists tunnel providers, then opens and closes a script tunnel", async () => {
    const { transport } = createFakeTransport({
      tunnelProviders: true,
      workspaceScriptTunnels: true,
    });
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

    const opened = await client.openWorkspaceScriptTunnel(
      { workspaceId: "wks_1", scriptName: "web", providerId: "cloudflared" },
      "req-open",
    );
    expect(opened).toMatchObject({
      requestId: "req-open",
      error: null,
      script: {
        scriptName: "web",
        tunnel: {
          providerId: "cloudflared",
          state: "ready",
          url: "https://demo.trycloudflare.com",
        },
      },
    });

    const closed = await client.closeWorkspaceScriptTunnel(
      { workspaceId: "wks_1", scriptName: "web" },
      "req-close",
    );
    expect(closed).toMatchObject({ requestId: "req-close", error: null, script: { tunnel: null } });

    await client.close();
  });
});
