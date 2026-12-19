import { describe, expect, it } from "vitest";
import {
  DaemonAuthPasswordSetRequestSchema,
  DaemonAuthPasswordSetResponseSchema,
  DaemonGetStatusResponseSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

describe("daemon password management protocol messages", () => {
  it("parses daemon.auth.password.set.request for set, change, and remove", () => {
    const setReq = DaemonAuthPasswordSetRequestSchema.parse({
      type: "daemon.auth.password.set.request",
      requestId: "req-1",
      password: "new-password-123",
    });
    expect(setReq).toEqual({
      type: "daemon.auth.password.set.request",
      requestId: "req-1",
      password: "new-password-123",
    });

    const changeReq = SessionInboundMessageSchema.parse({
      type: "daemon.auth.password.set.request",
      requestId: "req-2",
      password: "updated-password-456",
      currentPassword: "new-password-123",
    });
    expect(changeReq).toMatchObject({
      type: "daemon.auth.password.set.request",
      currentPassword: "new-password-123",
    });

    const removeReq = SessionInboundMessageSchema.parse({
      type: "daemon.auth.password.set.request",
      requestId: "req-3",
      password: null,
      currentPassword: "updated-password-456",
    });
    expect(removeReq).toMatchObject({
      type: "daemon.auth.password.set.request",
      password: null,
    });
  });

  it("parses daemon.auth.password.set.response through Zod and the generated WS outbound validator", () => {
    const response = {
      type: "daemon.auth.password.set.response" as const,
      payload: {
        requestId: "req-1",
        passwordConfigured: true,
        disconnectedSessionCount: 2,
      },
    };

    expect(DaemonAuthPasswordSetResponseSchema.parse(response)).toEqual(response);
    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);

    const parsed = validateWSOutboundMessage({ type: "session", message: response });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({ type: "session", message: response });
    }
  });

  it("accepts optional password status fields on server_info while remaining backward-compatible", () => {
    const legacy = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv-1",
    });
    expect(legacy.passwordConfigured).toBeUndefined();
    expect(legacy.passwordManagedByEnv).toBeUndefined();
    expect(legacy.localCredentialAuth).toBeUndefined();

    const modern = {
      status: "server_info" as const,
      serverId: "srv-1",
      passwordConfigured: true,
      passwordManagedByEnv: false,
      localCredentialAuth: true,
      features: {
        daemonPasswordManagement: true,
      },
    };
    const parsedModern = ServerInfoStatusPayloadSchema.parse(modern);
    expect(parsedModern.passwordConfigured).toBe(true);
    expect(parsedModern.passwordManagedByEnv).toBe(false);
    expect(parsedModern.localCredentialAuth).toBe(true);
    expect(parsedModern.features?.daemonPasswordManagement).toBe(true);

    const outbound = validateWSOutboundMessage({
      type: "session",
      message: { type: "status", payload: modern },
    });
    expect(outbound.success).toBe(true);
  });

  it("accepts optional password status fields on daemon.get_status.response", () => {
    const basePayload = {
      requestId: "req-status",
      serverId: "srv-1",
      pid: 1234,
      nodePath: "/usr/bin/node",
      listen: "127.0.0.1:6767",
      providers: [],
    };
    const legacy = DaemonGetStatusResponseSchema.parse({
      type: "daemon.get_status.response",
      payload: basePayload,
    });
    expect(legacy.payload.passwordConfigured).toBeUndefined();
    expect(legacy.payload.passwordManagedByEnv).toBeUndefined();

    const modern = DaemonGetStatusResponseSchema.parse({
      type: "daemon.get_status.response",
      payload: {
        ...basePayload,
        passwordConfigured: true,
        passwordManagedByEnv: true,
      },
    });
    expect(modern.payload.passwordConfigured).toBe(true);
    expect(modern.payload.passwordManagedByEnv).toBe(true);
  });
});
