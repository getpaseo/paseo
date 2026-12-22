import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";
import {
  idleEvent,
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./opencode/test-utils/test-opencode-harness.js";

function mockOpenCodeClient(events: unknown[]) {
  const runtime = new TestOpenCodeHarness();
  const openCodeClient = new TestOpenCodeClient();
  openCodeClient.sessionPromptAsyncEvents = events;
  runtime.enqueueClient(openCodeClient);

  return { openCodeClient, runtime };
}

function toolPermissionEvent(): unknown {
  return {
    type: "permission.asked",
    properties: {
      id: "permission-1",
      sessionID: "session-1",
      permission: "external_directory",
      patterns: ["/tmp/outside/*"],
      metadata: {
        reason: "Inspect files outside the project",
      },
    },
  };
}

describe("OpenCode permission actions", () => {
  test("allow always sends OpenCode's always reply", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient([toolPermissionEvent(), idleEvent()]);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "build",
    });

    await session.run("Inspect outside files");
    const permission = session.getPendingPermissions()[0]!;
    await session.respondToPermission(permission.id, {
      behavior: "allow",
      selectedActionId: "allow_always",
    });

    expect(openCodeClient.calls.permissionReply).toEqual([
      {
        requestID: "permission-1",
        directory: "/tmp/project",
        reply: "always",
      },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);

    await session.close();
  });

  test("plain allow keeps the backward-compatible once reply", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient([toolPermissionEvent(), idleEvent()]);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "build",
    });

    await session.run("Inspect outside files");
    const permission = session.getPendingPermissions()[0]!;
    await session.respondToPermission(permission.id, {
      behavior: "allow",
    });

    expect(openCodeClient.calls.permissionReply).toEqual([
      {
        requestID: "permission-1",
        directory: "/tmp/project",
        reply: "once",
      },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);

    await session.close();
  });
});

describe("OpenCode MCP tool identity", () => {
  test("names the server and tool on permission requests, live rows and history", async () => {
    // OpenCode names the tool, and its permission, `<server>_<tool>`.
    const part = {
      id: "prt_tool",
      sessionID: "session-1",
      messageID: "msg_assistant",
      type: "tool",
      tool: "test_mcp_echo_ping",
      callID: "call_ping",
      state: { status: "completed", input: { message: "hello" }, output: "pong: hello" },
    };
    const { openCodeClient, runtime } = mockOpenCodeClient([
      {
        type: "message.updated",
        properties: { info: { id: "msg_assistant", sessionID: "session-1", role: "assistant" } },
      },
      {
        type: "permission.asked",
        properties: {
          id: "permission-1",
          sessionID: "session-1",
          permission: "test_mcp_echo_ping",
          patterns: ["*"],
        },
      },
      { type: "message.part.updated", properties: { part } },
      idleEvent(),
    ]);
    openCodeClient.sessionMessagesResponse = {
      data: [
        { info: { id: "msg_assistant", sessionID: "session-1", role: "assistant" }, parts: [part] },
      ],
    };
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "build",
      mcpServers: { test_mcp: { type: "stdio", command: "echo-mcp" } },
    });
    const mcp = { server: "test_mcp", tool: "echo_ping" };
    const row = expect.objectContaining({ callId: "call_ping", mcp });

    try {
      const turn = await session.run("Ping");

      expect(session.getPendingPermissions()).toMatchObject([{ name: "test_mcp_echo_ping", mcp }]);
      expect(turn.timeline).toContainEqual(row);
      const history = await Array.fromAsync(session.streamHistory());
      expect(history).toContainEqual(expect.objectContaining({ item: row }));
    } finally {
      await session.close();
    }
  });
});
