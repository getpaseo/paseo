import { describe, expect, it } from "vitest";
import type { AgentProfile, BotTrigger, PaseoBotActions } from "@getpaseo/client";
import {
  createBotImportModel,
  createSopProposalController,
  openBotHandoffForm,
  openBotMemoryForm,
  openBotTriggersModel,
  openSaveRuleForm,
} from "./bot-operation-models";

const BOT: AgentProfile = {
  id: "bot-1",
  name: "Bot One",
  provider: "claude",
  skillInstructions: "Existing rule",
};
const TRIGGER: BotTrigger = {
  id: "trigger-1",
  botId: "bot-1",
  watchPath: "/project",
  promptTemplate: "Review changes",
  enabled: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("Bot operation models", () => {
  it("loads and saves scoped project memory and preserves content after failure", async () => {
    let saved: unknown;
    const model = openBotMemoryForm({
      botId: "bot-1",
      projectId: "project-1",
      api: {
        memory: {
          get: async () => ({
            botId: "bot-1",
            projectId: "project-1",
            content: "- Existing",
            updatedAt: null,
            error: null,
            requestId: "get",
          }),
          set: async (input) => {
            saved = input;
            return {
              botId: "bot-1",
              projectId: "project-1",
              ok: false,
              updatedAt: null,
              error: "disk full",
              requestId: "set",
            };
          },
        },
      } as Pick<PaseoBotActions, "memory">,
    });
    await model.load();
    expect(model.getState().content).toBe("- Existing");
    model.setContent("- Existing\n- New");
    expect(await model.save()).toBe(false);
    expect(saved).toEqual({
      botId: "bot-1",
      projectId: "project-1",
      content: "- Existing\n- New",
    });
    expect(model.getState()).toMatchObject({
      content: "- Existing\n- New",
      status: "error",
      error: "disk full",
    });
    model.close();
  });

  it("submits a complete handoff and returns the created session target", async () => {
    let request: unknown;
    const model = openBotHandoffForm({
      sourceAgentId: "agent-1",
      bots: [BOT],
      api: {
        handoff: async (input) => {
          request = input;
          return {
            agentId: "agent-2",
            workspaceId: "workspace-2",
            error: null,
            requestId: "handoff",
          };
        },
      } as Pick<PaseoBotActions, "handoff">,
    });
    model.setMode("new_workspace");
    model.setSummary("Investigate failure");
    model.setPrompt("Start from the failing test");
    model.setArtifactPathsText("artifacts/log.txt\n\n artifacts/screen.png ");
    expect(await model.submit()).toEqual({ agentId: "agent-2", workspaceId: "workspace-2" });
    expect(request).toEqual({
      sourceAgentId: "agent-1",
      targetBotId: "bot-1",
      mode: "new_workspace",
      summary: "Investigate failure",
      prompt: "Start from the failing test",
      artifactPaths: ["artifacts/log.txt", "artifacts/screen.png"],
    });
    expect(model.getState().status).toBe("success");
  });

  it("appends a chat rule to Bot instructions or project memory", async () => {
    let applied: unknown;
    const botModel = openSaveRuleForm({
      bot: BOT,
      api: {
        sop: {
          apply: async (input) => {
            applied = input;
            return { botId: "bot-1", bot: BOT, error: null, requestId: "sop" };
          },
        },
        memory: {} as PaseoBotActions["memory"],
      } as Pick<PaseoBotActions, "memory" | "sop">,
    });
    botModel.setRule("Run typecheck");
    expect(await botModel.save()).toBe(true);
    expect(applied).toMatchObject({
      botId: "bot-1",
      skillInstructions: "Existing rule\n\nRun typecheck",
    });

    let memoryContent = "- Project rule";
    const projectModel = openSaveRuleForm({
      bot: BOT,
      projectId: "project-1",
      api: {
        sop: {} as PaseoBotActions["sop"],
        memory: {
          get: async () => ({
            botId: "bot-1",
            projectId: "project-1",
            content: memoryContent,
            updatedAt: null,
            error: null,
            requestId: "get",
          }),
          set: async (input) => {
            memoryContent = input.content;
            return {
              botId: "bot-1",
              projectId: "project-1",
              ok: true,
              updatedAt: null,
              error: null,
              requestId: "set",
            };
          },
        },
      } as Pick<PaseoBotActions, "memory" | "sop">,
    });
    projectModel.setRule("Run lint");
    projectModel.setDestination("project");
    expect(await projectModel.save()).toBe(true);
    expect(memoryContent).toBe("- Project rule\n\nRun lint");
  });

  it("exposes SOP apply failure and allows retry or dismiss", async () => {
    let shouldFail = true;
    const controller = createSopProposalController({
      proposal: {
        botId: "bot-1",
        summary: "Update SOP",
        current: { notes: "Old" },
        proposed: { notes: "New" },
      },
      api: {
        sop: {
          apply: async () => {
            if (shouldFail) {
              return { botId: "bot-1", bot: null, error: "rejected", requestId: "sop" };
            }
            return { botId: "bot-1", bot: BOT, error: null, requestId: "sop" };
          },
        },
      } as Pick<PaseoBotActions, "sop">,
    });
    expect(await controller.apply()).toBe(false);
    expect(controller.getState()).toEqual({
      status: "error",
      dismissed: false,
      error: "rejected",
      errorCode: "apply",
    });
    shouldFail = false;
    expect(await controller.apply()).toBe(true);
    expect(controller.getState().status).toBe("success");
    controller.dismiss();
    expect(controller.getState().dismissed).toBe(true);
  });

  it("validates, creates, and deletes local triggers", async () => {
    const triggers = new Map<string, BotTrigger>();
    const model = openBotTriggersModel({
      botId: "bot-1",
      api: {
        triggers: {
          list: async () => ({
            triggers: [...triggers.values()],
            error: null,
            requestId: "list",
          }),
          upsert: async (input) => {
            const trigger = { ...TRIGGER, ...input, id: input.id ?? "trigger-1" };
            triggers.set(trigger.id, trigger);
            return { trigger, error: null, requestId: "upsert" };
          },
          delete: async (triggerId) => {
            triggers.delete(triggerId);
            return { triggerId, deleted: true, error: null, requestId: "delete" };
          },
        },
      } as Pick<PaseoBotActions, "triggers">,
    });
    model.startCreate();
    expect(await model.save()).toBe(false);
    model.updateEditing({ watchPath: "/project", promptTemplate: "Review changes" });
    expect(await model.save()).toBe(true);
    expect(model.getState().triggers).toHaveLength(1);
    expect(await model.remove("trigger-1")).toBe(true);
    expect(model.getState().triggers).toEqual([]);
  });

  it("keeps import errors visible and reports id conflicts", async () => {
    const imported: AgentProfile[] = [];
    const model = createBotImportModel({
      existingBots: [BOT],
      createId: () => "bot-copy",
      onImport: async (bot) => {
        imported.push(bot);
      },
    });
    expect(await model.importText("bad json")).toBeNull();
    expect(model.getState()).toMatchObject({
      status: "error",
      error: "The file is not valid JSON",
      errorCode: "invalidJson",
    });
    model.setInvalidFile();
    expect(model.getState()).toMatchObject({
      status: "error",
      error: "Choose a valid .paseo-bot.json file",
      errorCode: "invalidFile",
    });
    const parsed = await model.importText(
      JSON.stringify({ format: "paseo-bot", version: 1, bot: BOT }),
    );
    expect(parsed).toMatchObject({ idChanged: true, bot: { id: "bot-copy" } });
    expect(imported.map((bot) => bot.id)).toEqual(["bot-copy"]);
  });
});
