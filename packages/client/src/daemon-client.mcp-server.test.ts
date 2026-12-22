import { describe, expect, test } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";

function createFakeTransport(features: Record<string, boolean | undefined>): {
  transport: DaemonTransport;
  sent: unknown[];
  pushSessionMessage: (message: unknown) => void;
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

  const pushSessionMessage = (message: unknown) => {
    emitMessage(JSON.stringify({ type: "session", message }));
  };

  const statusPayload = {
    enabled: true,
    tunnel: null,
    publicUrl: null,
    mcpUrls: ["http://127.0.0.1:6767/mcp"],
    auth: {
      bearerTokens: true,
      defaultPermissions: [],
    },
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
                version: "0.21.4",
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

      switch (parsed.message.type) {
        case "subscription.release.request":
          pushSessionMessage({
            type: "subscription.release.response",
            payload: {
              requestId,
              subscriptionId: parsed.message.subscriptionId,
              released: true,
            },
          });
          return;
        case "mcp_server.get_status.request":
          pushSessionMessage({
            type: "mcp_server.get_status.response",
            payload: {
              requestId,
              status: statusPayload,
              ...(parsed.message.observe ? { subscriptionId: "sub_status" } : {}),
            },
          });
          return;
        case "mcp_server.configure.request":
          pushSessionMessage({
            type: "mcp_server.configure.response",
            payload: {
              requestId,
              status: {
                ...statusPayload,
                ...(parsed.message.auth
                  ? {
                      auth: {
                        ...statusPayload.auth,
                        ...(parsed.message.auth as Record<string, unknown>),
                      },
                    }
                  : {}),
              },
            },
          });
          return;
        case "mcp_server.access.list.request":
          pushSessionMessage({
            type: "mcp_server.access.list.response",
            payload: {
              requestId,
              credentials: [],
              approvals: [
                {
                  id: "approval_1",
                  clientName: "Claude",
                  redirectHost: "claude.ai",
                  verificationCode: "123-456",
                  createdAt: "2026-01-01T00:00:00.000Z",
                  expiresAt: "2026-01-01T00:03:00.000Z",
                },
              ],
              ...(parsed.message.observe ? { subscriptionId: "sub_access" } : {}),
            },
          });
          return;
        case "mcp_server.tokens.create.request":
          pushSessionMessage({
            type: "mcp_server.tokens.create.response",
            payload: {
              requestId,
              credential: {
                id: "cred_1",
                label: String(parsed.message.label),
                permissions: parsed.message.permissions,
                createdAt: "2026-01-01T00:00:00.000Z",
                lastUsedAt: null,
                expiresAt: null,
              },
              token: "pmcp_0000000000000001_secret",
            },
          });
          return;
        case "mcp_server.approvals.decide.request":
          pushSessionMessage({
            type: "mcp_server.approvals.decide.response",
            payload: { requestId, approvalId: parsed.message.approvalId },
          });
          return;
        case "mcp_server.approval_codes.create.request":
          pushSessionMessage({
            type: "mcp_server.approval_codes.create.response",
            payload: { requestId, code: "ABCDE-FGHJK", expiresAt: "2026-01-01T00:10:00.000Z" },
          });
          return;
        case "mcp_server.credentials.revoke.request":
          pushSessionMessage({
            type: "mcp_server.credentials.revoke.response",
            payload: {
              requestId,
              credentialId: parsed.message.credentialId,
              revoked: true,
            },
          });
          return;
      }
    },
  };

  return { transport, sent, pushSessionMessage };
}

function createClient(features: Record<string, boolean | undefined>) {
  const { transport, sent, pushSessionMessage } = createFakeTransport(features);
  const client = new DaemonClient({
    url: "ws://127.0.0.1:6767",
    clientId: "test-mcp-server-client",
    reconnect: { enabled: false },
    transportFactory: () => transport,
  });
  return { client, sent, pushSessionMessage };
}

describe("DaemonClient MCP Server", () => {
  test("gates MCP Server calls on server_info.features.mcpServer", async () => {
    const { client } = createClient({ mcpServer: false });
    await client.connect();

    await expect(client.getMcpServerStatus()).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await expect(client.configureMcpServer({ enabled: true })).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await expect(client.listMcpServerAccess()).rejects.toMatchObject({
      code: "unsupported_capability",
    });

    await client.close();
  });

  test("executes MCP Server RPCs and receives observed updates", async () => {
    const { client, pushSessionMessage } = createClient({
      mcpServer: true,
      ownedSubscriptions: true,
    });
    await client.connect();

    const status = await client.getMcpServerStatus();
    expect(status.auth).toEqual({
      bearerTokens: true,
      defaultPermissions: [],
    });

    const configured = await client.configureMcpServer({
      auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] },
    });
    expect(configured.auth).toEqual({
      bearerTokens: false,
      defaultPermissions: ["daemon.read"],
    });

    const issued = await client.createMcpServerToken({
      label: "CI",
      permissions: ["daemon.read", "workspace.read"],
    });
    expect(issued.token).toBe("pmcp_0000000000000001_secret");
    expect(await client.revokeMcpServerCredential("cred_1")).toBe(true);

    const observedStatuses: boolean[] = [];
    const statusSub = client.observeMcpServerStatus();
    statusSub.subscribe({
      snapshot: (snapshot) => observedStatuses.push(snapshot.status.enabled),
      update: (message) => {
        if (message.type === "mcp_server.status.changed") {
          observedStatuses.push(message.payload.status.enabled);
        }
      },
    });
    await statusSub.ready;
    pushSessionMessage({
      type: "mcp_server.status.changed",
      payload: { subscriptionId: "sub_status", status: { ...status, enabled: false } },
    });
    await expect.poll(() => observedStatuses).toEqual([true, false]);
    await statusSub.release();

    const observedAccessCount: number[] = [];
    const accessSub = client.observeMcpServerAccess();
    accessSub.subscribe({
      snapshot: (snapshot) => observedAccessCount.push(snapshot.credentials.length),
      update: (message) => {
        if (message.type === "mcp_server.access.changed") {
          observedAccessCount.push(message.payload.credentials.length);
        }
      },
    });
    await accessSub.ready;
    expect(observedAccessCount).toEqual([0]);
    await accessSub.release();

    await client.close();
  });

  test("gates sign-in approvals on server_info.features.mcpServerOAuth", async () => {
    const { client } = createClient({ mcpServer: true });
    await client.connect();
    await expect(
      client.decideMcpServerApproval({ approvalId: "approval_1", decision: "deny" }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(client.createMcpServerApprovalCode(["daemon.read"])).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await client.close();
  });

  test("lists waiting sign-ins, decides them, and creates approval codes", async () => {
    const { client, sent } = createClient({
      mcpServer: true,
      mcpServerOAuth: true,
      ownedSubscriptions: true,
    });
    await client.connect();

    const access = await client.listMcpServerAccess();
    expect(access.approvals).toEqual([
      expect.objectContaining({ id: "approval_1", verificationCode: "123-456" }),
    ]);

    await client.decideMcpServerApproval({
      approvalId: "approval_1",
      decision: "approve",
      permissions: ["daemon.read"],
    });
    await client.decideMcpServerApproval({ approvalId: "approval_1", decision: "deny" });
    expect(await client.createMcpServerApprovalCode(["daemon.read"])).toEqual({
      code: "ABCDE-FGHJK",
      expiresAt: "2026-01-01T00:10:00.000Z",
    });
    const decisions = sent
      .map((frame) => (frame as { message?: Record<string, unknown> }).message)
      .filter((message) => message?.type === "mcp_server.approvals.decide.request")
      .map(({ requestId: _id, ...message }) => message);
    expect(decisions).toEqual([
      {
        type: "mcp_server.approvals.decide.request",
        approvalId: "approval_1",
        decision: "approve",
        permissions: ["daemon.read"],
      },
      { type: "mcp_server.approvals.decide.request", approvalId: "approval_1", decision: "deny" },
    ]);

    await client.close();
  });
});
