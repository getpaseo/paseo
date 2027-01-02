import { describe, expect, test } from "vitest";
import {
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  type SessionInboundMessage,
  type SessionOutboundMessage,
} from "../messages.js";
import {
  DAEMON_PERMISSIONS,
  OWNER_PERMISSIONS,
  PermissionCeilingError,
  SessionAuthorization,
  assertPermissionsWithinCeiling,
  permissionsForLegacyHubScopes,
  parseDaemonPermissions,
} from "./index.js";

function inboundOperationTypes(): SessionInboundMessage["type"][] {
  return SessionInboundMessageSchema.options.map((option) => option.shape.type.value);
}

function outboundOperationTypes(): SessionOutboundMessage["type"][] {
  return SessionOutboundMessageSchema.options.map((option) => option.shape.type.value);
}

function inboundMessage(type: SessionInboundMessage["type"]): SessionInboundMessage {
  if (type === "host.instructions.manage.request") {
    return { type, requestId: "test", command: { action: "list" } };
  }
  return { type } as SessionInboundMessage;
}

function outboundMessage(type: SessionOutboundMessage["type"]): SessionOutboundMessage {
  if (type === "status")
    return {
      type,
      payload: { status: "agent_create_failed", error: "test", requestId: "test" },
    } as SessionOutboundMessage;
  return { type } as SessionOutboundMessage;
}

describe("SessionAuthorization", () => {
  test("owner authority covers every session operation", () => {
    const authorization = new SessionAuthorization(OWNER_PERMISSIONS);

    expect(
      inboundOperationTypes().every((type) => authorization.allowsInbound(inboundMessage(type))),
    ).toBe(true);
    expect(
      outboundOperationTypes().every((type) => authorization.allowsOutbound(outboundMessage(type))),
    ).toBe(true);
  });

  test("host instruction management cannot delegate access beyond the issuer", () => {
    const admin = new SessionAuthorization(["access.manage"]);
    const writer = new SessionAuthorization(["access.manage", "workspace.write"]);
    const operator = new SessionAuthorization([
      "access.manage",
      "workspace.write",
      "workspace.read",
    ]);
    const hub = new SessionAuthorization(["access.manage", "hub.execute"]);
    const can = (
      session: SessionAuthorization,
      command: Extract<
        SessionInboundMessage,
        {
          type: "host.instructions.manage.request";
        }
      >["command"],
    ) =>
      session.allowsInbound({
        type: "host.instructions.manage.request",
        requestId: "test",
        command,
      });

    const grant = { action: "grant", sourceId: "sender", agentId: "agent", policy: "ask" } as const;
    expect(can(admin, grant)).toBe(false);
    expect(can(writer, grant)).toBe(true);
    const summary = {
      action: "grant_summary_policy",
      sourceId: "reader",
      policy: { defaultAccess: "all", overrides: [] },
    } satisfies Parameters<typeof can>[1];
    expect(can(admin, summary)).toBe(false);
    expect(can(writer, summary)).toBe(false);
    expect(can(new SessionAuthorization(["workspace.read"]), summary)).toBe(false);
    expect(can(new SessionAuthorization(["access.manage", "workspace.read"]), summary)).toBe(true);
    const recover = {
      action: "set_policy",
      sourceId: "sender",
      policy: "unattended",
      workspaceOverrides: [],
      recoverRegistration: true,
    } satisfies Parameters<typeof can>[1];
    expect(can(admin, recover)).toBe(false);
    expect(can(writer, recover)).toBe(false);
    expect(can(operator, recover)).toBe(true);
    expect(can(hub, recover)).toBe(true);
    expect(can(new SessionAuthorization(["workspace.write", "workspace.read"]), recover)).toBe(
      false,
    );

    const decision = { action: "decide", sourceId: "sender", id: "instruction" } as const;
    expect(can(admin, { ...decision, approve: true })).toBe(false);
    expect(can(admin, { ...decision, approve: false })).toBe(true);
    expect(can(admin, { action: "list" })).toBe(true);
    expect(can(admin, { action: "revoke", id: "grant" })).toBe(true);
    const keep = { action: "revoke", id: "grant", keepConversationGrants: true } as const;
    expect(can(admin, { ...keep, keepConversationGrants: false })).toBe(true);
    expect(can(admin, keep)).toBe(false);
    expect(can(writer, keep)).toBe(true);
    expect(can(hub, keep)).toBe(true);
    expect(can(new SessionAuthorization(["workspace.write"]), keep)).toBe(false);
  });

  test("authentication metadata is readable while challenges and mutations require management", () => {
    const read = new SessionAuthorization(["daemon.read"]);
    const manage = new SessionAuthorization(["daemon.manage"]);
    expect(read.allowsInbound(inboundMessage("authentication.list_sources.request"))).toBe(true);
    expect(read.allowsOutbound(outboundMessage("authentication.sources.update"))).toBe(true);
    for (const type of [
      "authentication.start.request",
      "authentication.observe_attempt.request",
      "authentication.input.request",
      "authentication.cancel.request",
      "authentication.disconnect.request",
      "authentication.revoke.request",
    ] as const) {
      expect(read.allowsInbound(inboundMessage(type))).toBe(false);
      expect(manage.allowsInbound(inboundMessage(type))).toBe(true);
    }
    expect(read.allowsOutbound(outboundMessage("authentication.attempt.update"))).toBe(false);
    expect(manage.allowsOutbound(outboundMessage("authentication.attempt.update"))).toBe(true);
  });

  test("semantic permissions authorize operations instead of RPC namespaces", () => {
    const authorization = new SessionAuthorization(["hub.execute"]);

    expect(authorization.allowsInbound(inboundMessage("hub.execution.agent.create.request"))).toBe(
      true,
    );
    expect(authorization.allowsOutbound(outboundMessage("hub.execution.agent.update"))).toBe(true);
    expect(authorization.allowsInbound(inboundMessage("get_providers_snapshot_request"))).toBe(
      true,
    );
    expect(authorization.allowsInbound(inboundMessage("refresh_providers_snapshot_request"))).toBe(
      true,
    );
    expect(authorization.allowsOutbound(outboundMessage("get_providers_snapshot_response"))).toBe(
      true,
    );
    expect(authorization.allowsOutbound(outboundMessage("providers_snapshot_update"))).toBe(true);
    expect(
      authorization.allowsOutbound(outboundMessage("refresh_providers_snapshot_response")),
    ).toBe(true);
    expect(authorization.allowsInbound(inboundMessage("get_daemon_config_request"))).toBe(false);
    expect(authorization.allowsInbound(inboundMessage("provider_diagnostic_request"))).toBe(false);
    expect(authorization.allowsInbound(inboundMessage("ping"))).toBe(false);
    expect(
      authorization.allowsInbound(inboundMessage("hub.management.daemon.get_status.request")),
    ).toBe(false);
  });

  test("a message that switches provider needs the permission a provider switch needs", () => {
    const send = inboundMessage("send_agent_message_request");
    const sendWithSwitch = { ...send, providerSwitch: { provider: "codex" } } as typeof send;
    const execute = new SessionAuthorization(["hub.execute"]);
    const switcher = new SessionAuthorization(["workspace.write"]);

    expect(execute.allowsInbound(send)).toBe(true);
    expect(execute.allowsInbound(inboundMessage("agent.provider.switch.request"))).toBe(false);
    expect(execute.allowsInbound(sendWithSwitch)).toBe(false);
    expect(switcher.allowsInbound(sendWithSwitch)).toBe(true);
  });

  test("Hub can operate ordinary agents and recover workspaces without daemon administration", () => {
    const authorization = new SessionAuthorization(["hub.execute"]);
    for (const type of [
      "create_agent_request",
      "workspace.title.set.request",
      "fetch_agents_request",
      "fetch_agent_request",
      "agent.timeline.set_subscription.request",
      "send_agent_message_request",
      "workspace.recovery.inspect.request",
      "workspace.archive.inspect.request",
      "workspace.recovery.restore.request",
      "archive_workspace_request",
      "cancel_agent_request",
    ] as const) {
      expect(authorization.allowsInbound(inboundMessage(type))).toBe(true);
    }
    for (const type of [
      "status",
      "agent_update",
      "agent_stream",
      "workspace_update",
      "rpc_error",
      "workspace.title.set.response",
      "fetch_agents_response",
      "fetch_agent_response",
      "agent.timeline.set_subscription.response",
      "send_agent_message_response",
      "workspace.recovery.inspect.response",
      "workspace.archive.inspect.response",
      "workspace.recovery.restore.response",
      "archive_workspace_response",
      "cancel_agent_response",
    ] as const) {
      expect(authorization.allowsOutbound(outboundMessage(type))).toBe(true);
    }
    for (const type of [
      "restart_server_request",
      "terminal_input",
      "hub.management.daemon.permissions.update.request",
    ] as const) {
      expect(authorization.allowsInbound(inboundMessage(type))).toBe(false);
    }
    expect(
      authorization.allowsOutbound({
        type: "status",
        payload: { status: "shutdown_requested", clientId: "owner", requestId: "shutdown" },
      }),
    ).toBe(false);
    authorization.replacePermissions([]);
    expect(authorization.allowsInbound(inboundMessage("send_agent_message_request"))).toBe(false);
    expect(authorization.allowsOutbound(outboundMessage("agent_update"))).toBe(false);
  });

  test("whoever may resume or import an agent receives the reply", () => {
    const resumed = {
      type: "status",
      payload: { status: "agent_resumed", requestId: "test" },
    } as SessionOutboundMessage;
    const writer = new SessionAuthorization(["workspace.write"]);

    expect(writer.allowsInbound(inboundMessage("resume_agent_request"))).toBe(true);
    expect(writer.allowsInbound(inboundMessage("import_agent_request"))).toBe(true);
    expect(writer.allowsOutbound(resumed)).toBe(true);
    expect(new SessionAuthorization(["workspace.read"]).allowsOutbound(resumed)).toBe(false);
    expect(new SessionAuthorization(["hub.execute"]).allowsOutbound(resumed)).toBe(false);
  });

  test("correlated authorization errors can always be emitted", () => {
    const authorization = new SessionAuthorization([]);

    expect(authorization.allowsOutbound(outboundMessage("rpc_error"))).toBe(true);
  });

  test("legacy Hub authority is translated at one compatibility boundary", () => {
    expect(permissionsForLegacyHubScopes(["hub.execution.*"])).toEqual(["hub.execute"]);
    expect(permissionsForLegacyHubScopes(["*"])).toEqual([]);
  });

  test("permission names are semantic", () => {
    expect(
      DAEMON_PERMISSIONS.every(
        (permission) => !permission.includes("*") && !permission.includes("request"),
      ),
    ).toBe(true);
  });

  test("permission parsing validates against the shared registry and removes duplicates", () => {
    expect(parseDaemonPermissions(["hub.execute", "hub.execute"])).toEqual(["hub.execute"]);
    expect(() => parseDaemonPermissions(["hub.execution.*"])).toThrow("Invalid daemon permission");
  });

  test("authorizes agent.queue operations with workspace.read, workspace.write, and hub.execute", () => {
    const readOnly = new SessionAuthorization(["workspace.read"]);
    expect(readOnly.allowsInbound(inboundMessage("agent.queue.sync.request"))).toBe(true);
    expect(readOnly.allowsInbound(inboundMessage("agent.queue.withdraw.request"))).toBe(false);
    expect(readOnly.allowsInbound(inboundMessage("agent.queue.promote.request"))).toBe(false);
    expect(readOnly.allowsOutbound(outboundMessage("agent.queue.sync.response"))).toBe(true);
    expect(readOnly.allowsOutbound(outboundMessage("agent.queue.update"))).toBe(true);
    expect(readOnly.allowsOutbound(outboundMessage("agent.queue.withdraw.response"))).toBe(false);
    expect(readOnly.allowsOutbound(outboundMessage("agent.queue.promote.response"))).toBe(false);

    const writer = new SessionAuthorization(["workspace.write"]);
    expect(writer.allowsInbound(inboundMessage("agent.queue.withdraw.request"))).toBe(true);
    expect(writer.allowsInbound(inboundMessage("agent.queue.promote.request"))).toBe(true);
    expect(writer.allowsOutbound(outboundMessage("agent.queue.withdraw.response"))).toBe(true);
    expect(writer.allowsOutbound(outboundMessage("agent.queue.promote.response"))).toBe(true);

    const hub = new SessionAuthorization(["hub.execute"]);
    expect(hub.allowsInbound(inboundMessage("agent.queue.withdraw.request"))).toBe(true);
    expect(hub.allowsInbound(inboundMessage("agent.queue.promote.request"))).toBe(true);
    expect(hub.allowsOutbound(outboundMessage("agent.queue.withdraw.response"))).toBe(true);
    expect(hub.allowsOutbound(outboundMessage("agent.queue.promote.response"))).toBe(true);
  });

  test("every permission but the Hub's reaches access status and the account directory", () => {
    for (const permission of DAEMON_PERMISSIONS) {
      const authorization = new SessionAuthorization([permission]);
      for (const type of ["access.status.get.request", "access.accounts.list.request"] as const) {
        expect(authorization.allowsInbound(inboundMessage(type))).toBe(
          permission !== "hub.execute",
        );
      }
    }
  });

  test("requires both daemon.manage and access.manage for daemon.auth.password.set", () => {
    const daemonOnly = new SessionAuthorization(["daemon.manage"]);
    expect(daemonOnly.allowsInbound(inboundMessage("daemon.auth.password.set.request"))).toBe(
      false,
    );
    expect(daemonOnly.allowsOutbound(outboundMessage("daemon.auth.password.set.response"))).toBe(
      false,
    );

    const accessOnly = new SessionAuthorization(["access.manage"]);
    expect(accessOnly.allowsInbound(inboundMessage("daemon.auth.password.set.request"))).toBe(
      false,
    );
    expect(accessOnly.allowsOutbound(outboundMessage("daemon.auth.password.set.response"))).toBe(
      false,
    );

    const both = new SessionAuthorization(["daemon.manage", "access.manage"]);
    expect(both.allowsInbound(inboundMessage("daemon.auth.password.set.request"))).toBe(true);
    expect(both.allowsOutbound(outboundMessage("daemon.auth.password.set.response"))).toBe(true);
  });

  test("assertPermissionsWithinCeiling permits subsets and rejects permissions outside the ceiling", () => {
    expect(() =>
      assertPermissionsWithinCeiling(["workspace.read"], ["access.manage", "workspace.read"]),
    ).not.toThrow();
    expect(() =>
      assertPermissionsWithinCeiling(OWNER_PERMISSIONS, OWNER_PERMISSIONS),
    ).not.toThrow();

    let caught: unknown;
    try {
      assertPermissionsWithinCeiling(
        ["workspace.read", "hub.execute", "workspace.write", "hub.execute"],
        ["access.manage", "workspace.read"],
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermissionCeilingError);
    expect((caught as PermissionCeilingError).missingPermissions).toEqual([
      "hub.execute",
      "workspace.write",
    ]);
  });

  test("gates access.account.upsert_external and access.session.evict on access.manage", () => {
    const collaborator = new SessionAuthorization(["workspace.read"]);
    expect(
      collaborator.allowsInbound(inboundMessage("access.account.upsert_external.request")),
    ).toBe(false);
    expect(collaborator.allowsInbound(inboundMessage("access.session.evict.request"))).toBe(false);
    expect(collaborator.allowsInbound(inboundMessage("access.session.set_scope.request"))).toBe(
      false,
    );

    const accessManager = new SessionAuthorization(["access.manage"]);
    expect(
      accessManager.allowsInbound(inboundMessage("access.account.upsert_external.request")),
    ).toBe(true);
    expect(
      accessManager.allowsOutbound(outboundMessage("access.account.upsert_external.response")),
    ).toBe(true);
    expect(accessManager.allowsInbound(inboundMessage("access.session.evict.request"))).toBe(true);
    expect(accessManager.allowsOutbound(outboundMessage("access.session.evict.response"))).toBe(
      true,
    );
    expect(accessManager.allowsInbound(inboundMessage("access.session.set_scope.request"))).toBe(
      true,
    );
    expect(accessManager.allowsOutbound(outboundMessage("access.session.set_scope.response"))).toBe(
      true,
    );
  });
});
