import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  BotDefaultPanelSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSOutboundMessageSchema,
} from "../../src/messages.js";
import { ScheduleCreateRequestSchema } from "../../src/schedule/rpc-schemas.js";
import { ScheduleNewAgentConfigSchema } from "../../src/schedule/types.js";
import { validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";

const profile = {
  id: "bot-1",
  name: "Reviewer",
  provider: "codex",
  localSkillPaths: ["/skills/review"],
  mcpServers: ["filesystem"],
  allowedWorkerBots: ["bot-2"],
  defaultPanel: "diff",
  launchFields: [
    {
      id: "branch",
      label: "Branch",
      type: "select",
      options: ["main", "release"],
      defaultValue: "main",
      required: true,
    },
  ],
  quickPrompts: [{ id: "review", label: "Review", prompt: "Review this change" }],
  projectMemoryEnabled: true,
};

const revision = {
  revisionId: "revision-1",
  botId: "bot-1",
  createdAt: "2026-12-19T00:00:00.000Z",
  source: "manual",
  snapshot: profile,
};

const trigger = {
  id: "trigger-1",
  botId: "bot-1",
  watchPath: "/repo",
  promptTemplate: "Review {{path}}",
  enabled: true,
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
};

const responses = [
  {
    type: "bot.revisions.list.response",
    payload: { botId: "bot-1", revisions: [revision], error: null, requestId: "request-1" },
  },
  {
    type: "bot.revisions.rollback.response",
    payload: { botId: "bot-1", bot: profile, error: null, requestId: "request-2" },
  },
  {
    type: "bot.context.preview.response",
    payload: {
      botId: "bot-1",
      systemPromptPreview: "system",
      skillsPromptPreview: "skills",
      projectMemoryPreview: "memory",
      delegationPromptPreview: "delegation",
      enabledTools: ["read"],
      disabledTools: ["write"],
      localSkills: ["review"],
      error: null,
      requestId: "request-3",
    },
  },
  {
    type: "bot.skills.discover.response",
    payload: {
      skills: [{ name: "review", path: "/skills/review", source: "project" }],
      error: null,
      requestId: "request-4",
    },
  },
  {
    type: "bot.memory.get.response",
    payload: {
      botId: "bot-1",
      projectId: null,
      content: "memory",
      updatedAt: null,
      error: null,
      requestId: "request-5",
    },
  },
  {
    type: "bot.memory.set.response",
    payload: {
      botId: "bot-1",
      projectId: "project-1",
      ok: true,
      updatedAt: "2026-12-19T00:00:00.000Z",
      error: null,
      requestId: "request-6",
    },
  },
  {
    type: "bot.sop.apply.response",
    payload: { botId: "bot-1", bot: profile, error: null, requestId: "request-7" },
  },
  {
    type: "bot.handoff.response",
    payload: {
      agentId: "agent-1",
      workspaceId: "workspace-1",
      error: null,
      requestId: "request-8",
    },
  },
  {
    type: "bot.triggers.list.response",
    payload: { triggers: [trigger], error: null, requestId: "request-9" },
  },
  {
    type: "bot.triggers.upsert.response",
    payload: { trigger, error: null, requestId: "request-10" },
  },
  {
    type: "bot.triggers.delete.response",
    payload: { triggerId: "trigger-1", deleted: true, error: null, requestId: "request-11" },
  },
];

describe("Bot enhancement wire schemas", () => {
  it("accepts every correlated response in Zod and generated AOT validation", () => {
    for (const message of responses) {
      const envelope = { type: "session", message };
      expect(SessionOutboundMessageSchema.safeParse(message).success).toBe(true);
      expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(true);
      expect(validateWSOutboundMessage(envelope)).toEqual({
        success: true,
        data: envelope,
        skipped: [],
      });
    }
  });

  it("accepts every request and ignores fields added by a newer client", () => {
    const requests = [
      { type: "bot.revisions.list.request", botId: "bot-1", requestId: "request-1" },
      {
        type: "bot.revisions.rollback.request",
        botId: "bot-1",
        revisionId: "revision-1",
        requestId: "request-2",
      },
      {
        type: "bot.context.preview.request",
        botId: "bot-1",
        projectId: "project-1",
        projectPath: "/repo",
        profileOverride: profile,
        requestId: "request-3",
      },
      {
        type: "bot.skills.discover.request",
        projectPath: "/repo",
        requestId: "request-4",
      },
      {
        type: "bot.memory.get.request",
        botId: "bot-1",
        projectId: "project-1",
        requestId: "request-5",
      },
      {
        type: "bot.memory.set.request",
        botId: "bot-1",
        content: "memory",
        requestId: "request-6",
      },
      {
        type: "bot.sop.apply.request",
        botId: "bot-1",
        skillInstructions: "Review carefully",
        requestId: "request-7",
      },
      {
        type: "bot.handoff.request",
        sourceAgentId: "agent-1",
        targetBotId: "bot-1",
        mode: "same_workspace",
        artifactPaths: ["/repo/result.md"],
        requestId: "request-8",
      },
      { type: "bot.triggers.list.request", requestId: "request-9" },
      {
        type: "bot.triggers.upsert.request",
        trigger: { botId: "bot-1", watchPath: "/repo", promptTemplate: "Review" },
        requestId: "request-10",
      },
      {
        type: "bot.triggers.delete.request",
        triggerId: "trigger-1",
        requestId: "request-11",
      },
    ];

    for (const request of requests) {
      expect(SessionInboundMessageSchema.safeParse({ ...request, futureField: true }).success).toBe(
        true,
      );
    }
  });

  it("keeps all AgentProfile additions optional and accepts older profiles", () => {
    expect(AgentProfileSchema.parse({ id: "old", name: "Old", provider: "codex" })).toEqual({
      id: "old",
      name: "Old",
      provider: "codex",
    });
    expect(AgentProfileSchema.parse(profile)).toEqual(profile);
    expect(BotDefaultPanelSchema.options).toEqual([
      "none",
      "files",
      "diff",
      "browser",
      "terminal",
      "video",
    ]);
  });

  it("accepts a scheduled Bot profile without requiring it on older schedules", () => {
    const config = { provider: "codex", cwd: "/repo" };
    expect(ScheduleNewAgentConfigSchema.parse(config)).toEqual(config);
    expect(
      ScheduleCreateRequestSchema.parse({
        type: "schedule/create",
        requestId: "request-1",
        prompt: "Review",
        cadence: { type: "every", everyMs: 60_000 },
        target: {
          type: "new-agent",
          config: { ...config, agentProfileId: "bot-1" },
        },
      }).target,
    ).toEqual({
      type: "new-agent",
      config: { ...config, agentProfileId: "bot-1" },
    });
  });

  it("accepts server info with or without the Bot enhancement capability", () => {
    const status = { status: "server_info", serverId: "server-1" };
    expect(ServerInfoStatusPayloadSchema.parse(status).features).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({
        ...status,
        features: { botEnhancements: true },
      }).features,
    ).toEqual({ botEnhancements: true });
  });
});
