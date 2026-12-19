import { afterEach, describe, expect, it } from "vitest";
import { createPaseoApi, type PaseoApi } from "./index.js";
import { DaemonClient } from "./daemon-client.js";
import type { DaemonTransport } from "./daemon-client-transport-types.js";

interface RequestFrame {
  type: "session";
  message: Record<string, unknown> & { type: string; requestId: string };
}

function createBotTransport(botEnhancements = true) {
  const requests: RequestFrame["message"][] = [];
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void>();
  const openHandlers = new Set<() => void>();
  const closeHandlers = new Set<(event?: unknown) => void>();
  const errorHandlers = new Set<(event?: unknown) => void>();
  const transport: DaemonTransport = {
    local: true,
    send: (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as RequestFrame | { type: string };
      if (frame.type === "hello") {
        receive({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "server-1",
              features: { botEnhancements, ownedSubscriptions: true },
            },
          },
        });
        return;
      }
      if (frame.type !== "session") return;
      const request = frame.message;
      requests.push(request);
      if (request.type === "bot.revisions.list.request") {
        receive({
          type: "session",
          message: {
            type: "bot.revisions.list.response",
            payload: {
              botId: "other-bot",
              revisions: [],
              error: null,
              requestId: "uncorrelated-request",
            },
          },
        });
      }
      receive({
        type: "session",
        message: {
          type: request.type.replace(/\.request$/, ".response"),
          payload: responsePayload(request),
        },
      });
    },
    close: () => {},
    onMessage: (handler) => {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onOpen: (handler) => {
      openHandlers.add(handler);
      return () => openHandlers.delete(handler);
    },
    onClose: (handler) => {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError: (handler) => {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
  };

  function receive(message: unknown) {
    const data = JSON.stringify(message);
    for (const handler of messageHandlers) void handler(data, false);
  }

  return {
    transport,
    requests,
    open: () => {
      for (const handler of openHandlers) handler();
    },
  };
}

function responsePayload(request: RequestFrame["message"]): Record<string, unknown> {
  const requestId = request.requestId;
  const error = null;
  switch (request.type) {
    case "bot.revisions.list.request":
      return { botId: request.botId, revisions: [], error, requestId };
    case "bot.revisions.rollback.request":
    case "bot.sop.apply.request":
      return { botId: request.botId, bot: null, error, requestId };
    case "bot.context.preview.request":
      return {
        botId: request.botId,
        systemPromptPreview: "system",
        skillsPromptPreview: "skills",
        projectMemoryPreview: "memory",
        delegationPromptPreview: "delegation",
        enabledTools: [],
        disabledTools: [],
        localSkills: [],
        error,
        requestId,
      };
    case "bot.skills.discover.request":
      return { skills: [], error, requestId };
    case "bot.memory.get.request":
      return {
        botId: request.botId,
        projectId: request.projectId ?? null,
        content: "memory",
        updatedAt: null,
        error,
        requestId,
      };
    case "bot.memory.set.request":
      return {
        botId: request.botId,
        projectId: request.projectId ?? null,
        ok: true,
        updatedAt: null,
        error,
        requestId,
      };
    case "bot.handoff.request":
      return { agentId: "agent-1", workspaceId: "workspace-1", error, requestId };
    case "bot.triggers.list.request":
      return { triggers: [], error, requestId };
    case "bot.triggers.upsert.request":
      return { trigger: null, error, requestId };
    case "bot.triggers.delete.request":
      return { triggerId: request.triggerId, deleted: true, error, requestId };
    default:
      throw new Error(`Unexpected request: ${request.type}`);
  }
}

const clients: DaemonClient[] = [];
const apis: PaseoApi[] = [];

afterEach(async () => {
  await Promise.all(apis.map((api) => api.dispose()));
  await Promise.all(clients.map((client) => client.close()));
  apis.length = 0;
  clients.length = 0;
});

async function connect(botEnhancements = true) {
  const host = createBotTransport(botEnhancements);
  const client = new DaemonClient({
    url: "ws://daemon.test",
    clientId: "bot-test",
    transportFactory: () => host.transport,
    reconnect: { enabled: false },
    livenessHeartbeat: false,
  });
  clients.push(client);
  const connecting = client.connect();
  host.open();
  await connecting;
  return { client, host };
}

describe("Bot enhancement client RPCs", () => {
  it("sends all 11 requests and correlates their typed responses", async () => {
    const { client, host } = await connect();
    const calls = [
      client.listBotRevisions("bot-1", { requestId: "request-1" }),
      client.rollbackBotRevision("bot-1", "revision-1", { requestId: "request-2" }),
      client.previewBotContext(
        {
          botId: "bot-1",
          projectPath: "/repo",
          profileOverride: { id: "bot-1", name: "Bot", provider: "codex" },
        },
        { requestId: "request-3" },
      ),
      client.discoverBotLocalSkills({ projectPath: "/repo", requestId: "request-4" }),
      client.getBotProjectMemory("bot-1", { projectId: "project-1", requestId: "request-5" }),
      client.setBotProjectMemory(
        { botId: "bot-1", projectId: "project-1", content: "memory" },
        { requestId: "request-6" },
      ),
      client.applyBotSopUpdate(
        { botId: "bot-1", skillInstructions: "Review", summary: "Update" },
        { requestId: "request-7" },
      ),
      client.handoffToBot(
        {
          sourceAgentId: "agent-1",
          targetBotId: "bot-1",
          mode: "new_workspace",
          artifactPaths: ["/repo/result.md"],
        },
        { requestId: "request-8" },
      ),
      client.listBotTriggers({ botId: "bot-1", requestId: "request-9" }),
      client.upsertBotTrigger(
        { botId: "bot-1", watchPath: "/repo", promptTemplate: "Review {{path}}" },
        { requestId: "request-10" },
      ),
      client.deleteBotTrigger("trigger-1", { requestId: "request-11" }),
    ];
    const results = await Promise.all(calls);

    expect(host.requests.map((request) => request.type)).toEqual([
      "bot.revisions.list.request",
      "bot.revisions.rollback.request",
      "bot.context.preview.request",
      "bot.skills.discover.request",
      "bot.memory.get.request",
      "bot.memory.set.request",
      "bot.sop.apply.request",
      "bot.handoff.request",
      "bot.triggers.list.request",
      "bot.triggers.upsert.request",
      "bot.triggers.delete.request",
    ]);
    expect(host.requests.map((request) => request.requestId)).toEqual(
      Array.from({ length: 11 }, (_, index) => `request-${index + 1}`),
    );
    expect(results.map((result) => result.requestId)).toEqual(
      Array.from({ length: 11 }, (_, index) => `request-${index + 1}`),
    );
    expect(results[0]).toEqual({
      botId: "bot-1",
      revisions: [],
      error: null,
      requestId: "request-1",
    });
    expect(results[7]).toEqual({
      agentId: "agent-1",
      workspaceId: "workspace-1",
      error: null,
      requestId: "request-8",
    });
  });

  it("exposes every operation through the PaseoApi bots namespace", async () => {
    const { client, host } = await connect();
    const api = createPaseoApi(client);
    apis.push(api);

    const results = await Promise.all([
      api.bots.revisions.list("bot-1", { requestId: "request-1" }),
      api.bots.revisions.rollback("bot-1", "revision-1", { requestId: "request-2" }),
      api.bots.context.preview({ botId: "bot-1" }, { requestId: "request-3" }),
      api.bots.skills.discover({ requestId: "request-4" }),
      api.bots.memory.get("bot-1", { requestId: "request-5" }),
      api.bots.memory.set({ botId: "bot-1", content: "memory" }, { requestId: "request-6" }),
      api.bots.sop.apply({ botId: "bot-1" }, { requestId: "request-7" }),
      api.bots.handoff(
        { sourceAgentId: "agent-1", targetBotId: "bot-1", mode: "same_workspace" },
        { requestId: "request-8" },
      ),
      api.bots.triggers.list({ requestId: "request-9" }),
      api.bots.triggers.upsert(
        { botId: "bot-1", watchPath: "/repo", promptTemplate: "Review" },
        { requestId: "request-10" },
      ),
      api.bots.triggers.delete("trigger-1", { requestId: "request-11" }),
    ]);

    expect(host.requests).toHaveLength(11);
    expect(results.every((result) => result.error === null)).toBe(true);
  });

  it("rejects Bot RPCs when the host does not advertise the capability", async () => {
    const { client, host } = await connect(false);
    await expect(client.listBotRevisions("bot-1")).rejects.toThrow(
      "Update the host to use Bot enhancements.",
    );
    expect(host.requests).toEqual([]);
  });
});
