import { expect, test } from "vitest";
import { z } from "zod";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  defineAgentTool,
  type PluginNotificationSendInput,
  type PluginNotifications,
} from "@getpaseo/plugin/server";
import { PluginAgentTools, serializeAgentTool } from "./agent-tools.js";
import { serializePaseoToolInputParameters } from "../agent/tools/paseo-tool-serialization.js";

test("agent tool schemas survive the process boundary and catalog round trip", () => {
  const input = z
    .object({
      title: z.string().min(1).describe("Issue title"),
      state: z.enum(["open", "closed"]),
      tags: z.array(z.string()).optional(),
      nested: z.object({ enabled: z.boolean() }),
    })
    .describe("Create an issue");
  const tool = defineAgentTool({
    name: "create_issue",
    description: "Create",
    input,
    execute: () => ({ text: "done" }),
  });
  const metadata = JSON.parse(JSON.stringify(serializeAgentTool(tool)));
  const restored = z.fromJSONSchema(metadata.inputSchema);
  expect(
    serializePaseoToolInputParameters({
      ...metadata,
      inputSchema: restored,
      handler: async () => ({ content: [] }),
    }),
  ).toEqual({
    ...metadata.inputSchema,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    additionalProperties: {},
    properties: {
      ...metadata.inputSchema.properties,
      nested: { ...metadata.inputSchema.properties.nested, additionalProperties: {} },
    },
  });
  expect(restored.parse({ title: "Bug", state: "open", nested: { enabled: true } })).toEqual({
    title: "Bug",
    state: "open",
    nested: { enabled: true },
  });
  expect(
    restored.safeParse({ title: "", state: "unknown", nested: { enabled: true } }).success,
  ).toBe(false);
});

test("PluginAgentTools.call passes notifications to tool execute", async () => {
  const sent: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    async send(input) {
      sent.push(input);
      return { status: "sent", notificationId: "notif-1" };
    },
  };
  const paseo = createPaseoApi(
    new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "agent-tools-unit" }),
  );
  const tools = new PluginAgentTools();
  tools.attach("agent-1", [
    defineAgentTool({
      name: "notify_user",
      description: "Send a notification",
      input: z.object({ message: z.string() }),
      async execute({ message }, context) {
        const result = await context.notifications.send({
          title: "Done",
          body: message,
          open: { type: "agent", agentId: context.agent.id },
        });
        return { text: JSON.stringify(result) };
      },
    }),
  ]);

  const result = await (
    tools.call as (
      requestId: string,
      agent: unknown,
      name: string,
      input: unknown,
      paseo: unknown,
      notifications: PluginNotifications,
    ) => Promise<{ text?: string; isError?: boolean }>
  )(
    "req-1",
    {
      id: "agent-1",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/repo",
      title: "Agent",
      background: false,
      metadata: {},
    },
    "notify_user",
    { message: "All green" },
    paseo,
    notifications,
  );

  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.text!)).toEqual({ status: "sent", notificationId: "notif-1" });
  expect(sent).toEqual([
    {
      title: "Done",
      body: "All green",
      open: { type: "agent", agentId: "agent-1" },
    },
  ]);
});
