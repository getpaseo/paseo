import { describe, expect, test } from "vitest";
import { DaemonClient, DaemonRpcError, type DaemonTransport } from "./daemon-client.js";

function createFakeTransport(options: {
  features?: Record<string, boolean | undefined>;
  onSetPassword?: (
    request: Record<string, unknown>,
  ) =>
    | { ok: true; passwordConfigured: boolean; disconnectedSessionCount: number }
    | { ok: false; code: string; error: string };
}): {
  transport: DaemonTransport;
  sent: Array<{ type: string; message?: Record<string, unknown> }>;
} {
  const sent: Array<{ type: string; message?: Record<string, unknown> }> = [];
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
      const parsed = JSON.parse(data) as { type: string; message?: Record<string, unknown> };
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
                version: "0.19.0",
                passwordConfigured: false,
                passwordManagedByEnv: false,
                localCredentialAuth: true,
                features: options.features ?? { daemonPasswordManagement: true },
              },
            },
          }),
        );
        return;
      }

      if (parsed.type !== "session" || !parsed.message) return;
      const requestId = parsed.message.requestId;
      if (typeof requestId !== "string") return;

      if (parsed.message.type === "daemon.auth.password.set.request") {
        const result = options.onSetPassword?.(parsed.message) ?? {
          ok: true as const,
          passwordConfigured: parsed.message.password !== null,
          disconnectedSessionCount: 1,
        };
        if (result.ok) {
          emitMessage(
            JSON.stringify({
              type: "session",
              message: {
                type: "daemon.auth.password.set.response",
                payload: {
                  requestId,
                  passwordConfigured: result.passwordConfigured,
                  disconnectedSessionCount: result.disconnectedSessionCount,
                },
              },
            }),
          );
        } else {
          emitMessage(
            JSON.stringify({
              type: "session",
              message: {
                type: "rpc_error",
                payload: {
                  requestId,
                  requestType: "daemon.auth.password.set.request",
                  code: result.code,
                  error: result.error,
                },
              },
            }),
          );
        }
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

describe("DaemonClient.setDaemonPassword", () => {
  test("sends daemon.auth.password.set.request for set and remove", async () => {
    const { transport, sent } = createFakeTransport({});
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client-1",
      transportFactory: () => transport,
      reconnect: { enabled: false },
    });
    await client.connect();

    const setResult = await client.setDaemonPassword({ password: "new-password-123" });
    expect(setResult).toEqual({
      requestId: expect.any(String),
      passwordConfigured: true,
      disconnectedSessionCount: 1,
    });

    const removeResult = await client.setDaemonPassword({
      password: null,
      currentPassword: "new-password-123",
    });
    expect(removeResult).toEqual({
      requestId: expect.any(String),
      passwordConfigured: false,
      disconnectedSessionCount: 1,
    });

    const rpcRequests = sent
      .map((item) => item.message)
      .filter((msg) => msg?.type === "daemon.auth.password.set.request");
    expect(rpcRequests).toEqual([
      {
        type: "daemon.auth.password.set.request",
        requestId: expect.any(String),
        password: "new-password-123",
      },
      {
        type: "daemon.auth.password.set.request",
        requestId: expect.any(String),
        password: null,
        currentPassword: "new-password-123",
      },
    ]);

    await client.close();
  });

  test("gates on server_info.features.daemonPasswordManagement", async () => {
    const { transport } = createFakeTransport({ features: {} });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client-1",
      transportFactory: () => transport,
      reconnect: { enabled: false },
    });
    await client.connect();

    await expect(client.setDaemonPassword({ password: "secret123" })).rejects.toThrow(
      /Update the host/i,
    );

    await client.close();
  });

  test("propagates structured rpc_error codes via DaemonRpcError", async () => {
    const { transport } = createFakeTransport({
      onSetPassword: () => ({
        ok: false,
        code: "incorrect_password",
        error: "Current password is incorrect",
      }),
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "test-client-1",
      transportFactory: () => transport,
      reconnect: { enabled: false },
    });
    await client.connect();

    let caught: unknown;
    try {
      await client.setDaemonPassword({ password: "new-password", currentPassword: "wrong" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DaemonRpcError);
    expect((caught as DaemonRpcError).code).toBe("incorrect_password");

    await client.close();
  });
});
