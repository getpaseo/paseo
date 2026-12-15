import { describe, expect, test } from "vitest";
import { CLIENT_CAPS } from "./client-capabilities.js";
import {
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  ServerInfoStatusPayloadSchema,
  WSHelloMessageSchema,
  WSOutboundMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

describe("workspace archive safety protocol", () => {
  test("parses workspace.archive.inspect request and response", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "workspace.archive.inspect.request",
      workspaceIds: ["wks_1", "wks_2"],
      requestId: "inspect-1",
    });
    expect(request).toEqual({
      type: "workspace.archive.inspect.request",
      workspaceIds: ["wks_1", "wks_2"],
      requestId: "inspect-1",
    });

    const response = {
      type: "workspace.archive.inspect.response" as const,
      payload: {
        requestId: "inspect-1",
        results: [
          {
            workspaceId: "wks_1",
            warnings: [
              {
                message: "2 files have uncommitted changes that will be deleted.",
                code: "worktree.uncommitted_changes",
                params: { files: 2, additions: 10, deletions: 4 },
              },
              {
                message: "Preview https://example.test is live and will be shut down.",
                plugin: { id: "preview-guard", name: "Preview Guard" },
              },
            ],
            error: null,
          },
          {
            workspaceId: "wks_2",
            warnings: [],
            error: "Workspace not found: wks_2",
          },
        ],
        error: null,
      },
    };
    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
    const envelope = { type: "session", message: response };
    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(true);
    expect(validateWSOutboundMessage(envelope).success).toBe(true);
  });

  test("parses optional warnings on archive_workspace_response and paseo_worktree_archive_response", () => {
    const warning = {
      message: "1 agent is still running and will be stopped.",
      code: "agents.running",
      params: { count: 1 },
    };

    const workspaceResponse = {
      type: "archive_workspace_response" as const,
      payload: {
        requestId: "arch-1",
        workspaceId: "wks_1",
        archivedAt: null,
        error: warning.message,
        warnings: [warning],
      },
    };
    expect(SessionOutboundMessageSchema.parse(workspaceResponse)).toEqual(workspaceResponse);
    expect(validateWSOutboundMessage({ type: "session", message: workspaceResponse }).success).toBe(
      true,
    );

    const worktreeResponse = {
      type: "paseo_worktree_archive_response" as const,
      payload: {
        success: false,
        removedAgents: [],
        error: { code: "NOT_ALLOWED" as const, message: warning.message },
        warnings: [warning],
        requestId: "arch-2",
      },
    };
    expect(SessionOutboundMessageSchema.parse(worktreeResponse)).toEqual(worktreeResponse);
    expect(validateWSOutboundMessage({ type: "session", message: worktreeResponse }).success).toBe(
      true,
    );
  });

  test("supports features.workspaceArchiveWarnings and CLIENT_CAPS.workspaceArchiveWarnings", () => {
    expect(CLIENT_CAPS.workspaceArchiveWarnings).toBe("workspace_archive_warnings");
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "old-host",
        features: {},
      }).features?.workspaceArchiveWarnings,
    ).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "new-host",
        features: { workspaceArchiveWarnings: true },
      }).features?.workspaceArchiveWarnings,
    ).toBe(true);

    const hello = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "cli-1",
      clientType: "cli",
      protocolVersion: 1,
      capabilities: {
        [CLIENT_CAPS.workspaceArchiveWarnings]: true,
      },
    });
    expect(hello.capabilities?.[CLIENT_CAPS.workspaceArchiveWarnings]).toBe(true);
  });

  test("parses optional force on project.remove.request and blocked on project.remove.response", () => {
    const legacyRequest = SessionInboundMessageSchema.parse({
      type: "project.remove.request",
      projectId: "prj_1",
      requestId: "rem-1",
    });
    expect(legacyRequest).toEqual({
      type: "project.remove.request",
      projectId: "prj_1",
      requestId: "rem-1",
    });

    const forcedRequest = SessionInboundMessageSchema.parse({
      type: "project.remove.request",
      projectId: "prj_1",
      force: true,
      requestId: "rem-2",
    });
    expect(forcedRequest).toEqual({
      type: "project.remove.request",
      projectId: "prj_1",
      force: true,
      requestId: "rem-2",
    });

    const blockedResponse = {
      type: "project.remove.response" as const,
      payload: {
        requestId: "rem-1",
        projectId: "prj_1",
        accepted: false,
        removedWorkspaceIds: [],
        error: "1 file has uncommitted changes that will be deleted.",
        blocked: [
          {
            workspaceId: "wks_1",
            warnings: [
              {
                code: "worktree.uncommitted_changes",
                params: { files: 1, additions: 2, deletions: 0 },
                message: "1 file has uncommitted changes that will be deleted.",
              },
            ],
          },
        ],
      },
    };
    expect(SessionOutboundMessageSchema.parse(blockedResponse)).toEqual(blockedResponse);
    expect(
      WSOutboundMessageSchema.safeParse({ type: "session", message: blockedResponse }).success,
    ).toBe(true);
    expect(validateWSOutboundMessage({ type: "session", message: blockedResponse }).success).toBe(
      true,
    );
  });
});
