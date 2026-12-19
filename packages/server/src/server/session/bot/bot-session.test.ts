import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
  AgentProfile,
  BotTriggerInput,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { BotSession, type BotSessionOptions } from "./bot-session.js";
import { BotRevisionStore } from "../../agent/bot-revisions.js";
import { BotMemoryStore } from "../../agent/bot-memory.js";
import { BotTriggerService } from "../../agent/bot-triggers.js";
import { discoverLocalSkills } from "../../agent/bot-skills.js";
import { createBuiltinBotBuilderBot } from "../../agent/builtin-bots.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

let home: string;
let config: { agentProfiles: AgentProfile[] };
let emitted: SessionOutboundMessage[];
/** Shared across the sessions a test dispatches through, like the bootstrap-owned instance. */
let triggerService: BotTriggerService;
const createdHandoffs: Array<{
  sourceAgentId: string;
  targetBot: AgentProfile;
  mode: "same_workspace" | "new_workspace";
  prompt: string;
}> = [];

const docsBot: AgentProfile = {
  id: "docs-bot",
  name: "Docs Writer",
  provider: "codex",
  skillInstructions: "Write short sentences.",
  placeholder: "Describe the docs you need...",
  notes: "Use for documentation work.",
};

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-bot-session-"));
  config = { agentProfiles: [createBuiltinBotBuilderBot(), { ...docsBot }] };
  emitted = [];
  triggerService = new BotTriggerService({
    paseoHome: home,
    logger: createTestLogger(),
    fire: async () => {},
  });
  createdHandoffs.length = 0;
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(home, { recursive: true, force: true });
});

const configStore = {
  get: () => config,
  patch: async (patch: unknown) => {
    const resolved =
      typeof patch === "function"
        ? (patch as (current: typeof config) => typeof config)(config)
        : patch;
    if (resolved && resolved.agentProfiles !== undefined)
      config.agentProfiles = resolved.agentProfiles;
    return config;
  },
} as unknown as BotSessionOptions["daemonConfigStore"];

function session(overrides: Partial<BotSessionOptions> = {}): BotSession {
  return new BotSession({
    host: { emit: (msg) => emitted.push(msg) },
    daemonConfigStore: configStore,
    agentStorage: {
      get: async (id) =>
        id === "source-agent"
          ? { id, metadata: {}, workspaceId: "ws-1", cwd: "/repo", archivedAt: null }
          : null,
    } as never,
    projectRegistry: {
      get: async (id) => (id === "prj_1" ? { projectId: id, rootPath: "/repo" } : null),
    } as never,
    botRevisions: new BotRevisionStore(home),
    botMemory: new BotMemoryStore(home),
    botTriggers: triggerService,
    discoverSkills: (options) => discoverLocalSkills({ ...options, homeDir: home }),
    operations: {
      createHandoffAgent: async (input) => {
        createdHandoffs.push(input);
        return {
          snapshot: { id: "new-agent", provider: input.targetBot.provider },
          liveSnapshot: { id: "new-agent" },
          initialPromptStarted: true,
          initialPromptError: null,
          workspaceId: "ws-handoff",
        } as never;
      },
      describeAgentActivity: async () => "Recently: ran the test suite and fixed two failures.",
    },
    logger: createTestLogger(),
    ...overrides,
  });
}

async function dispatch(msg: SessionInboundMessage): Promise<SessionOutboundMessage> {
  await session().dispatch(msg);
  const last = emitted[emitted.length - 1];
  if (!last) throw new Error("No response emitted");
  return last;
}

function lastResponse(type: string): { requestId: string } & Record<string, unknown> {
  const found = [...emitted].toReversed().find((msg) => msg.type === type) as
    | { payload: Record<string, unknown> }
    | undefined;
  if (!found) throw new Error(`No ${type} emitted`);
  return found.payload as { requestId: string } & Record<string, unknown>;
}

describe("BotSession revisions", () => {
  test("lists revisions for a Bot", async () => {
    await new BotRevisionStore(home).record(docsBot, "manual");
    await dispatch({
      type: "bot.revisions.list.request",
      botId: "docs-bot",
      requestId: "r1",
    } as never);

    const payload = lastResponse("bot.revisions.list.response");
    expect(payload.revisions).toHaveLength(1);
    expect((payload.revisions as { botId: string }[])[0]?.botId).toBe("docs-bot");
    expect(payload.error).toBeNull();
  });

  test("rolls back to a revision, snapshotting the current state first", async () => {
    const revisions = new BotRevisionStore(home);
    const original = await revisions.record(docsBot, "manual");
    config.agentProfiles = [
      createBuiltinBotBuilderBot(),
      { ...docsBot, skillInstructions: "Changed SOP." },
    ];

    await dispatch({
      type: "bot.revisions.rollback.request",
      botId: "docs-bot",
      revisionId: original.revisionId,
      requestId: "r2",
    } as never);

    const payload = lastResponse("bot.revisions.rollback.response");
    expect(payload.error).toBeNull();
    expect((payload.bot as AgentProfile).skillInstructions).toBe("Write short sentences.");
    expect(config.agentProfiles.find((bot) => bot.id === "docs-bot")?.skillInstructions).toBe(
      "Write short sentences.",
    );
    const history = await new BotRevisionStore(home).list("docs-bot");
    expect(history).toHaveLength(2);
    expect(history[0]?.source).toBe("rollback");
  });

  test("refuses to roll back a locked Bot and reports the error in place", async () => {
    await dispatch({
      type: "bot.revisions.rollback.request",
      botId: "bot-builder",
      revisionId: "rev_missing",
      requestId: "r3",
    } as never);

    const payload = lastResponse("bot.revisions.rollback.response");
    expect(payload.error).toContain("locked");
    expect(payload.bot).toBeNull();
  });
});

describe("BotSession context preview", () => {
  test("previews the saved Bot's prompts and tool lists", async () => {
    await new BotMemoryStore(home).write("docs-bot", "prj_1", "Prefer pnpm.");
    await dispatch({
      type: "bot.context.preview.request",
      botId: "docs-bot",
      projectId: "prj_1",
      requestId: "r4",
    } as never);

    const payload = lastResponse("bot.context.preview.response");
    expect(payload.error).toBeNull();
    expect(payload.projectMemoryPreview).toContain("Prefer pnpm.");
    expect(payload.skillsPromptPreview).toContain("Write short sentences.");
    // Without declared toolGroups the daemon catalog governs built-in groups; the Bot still
    // earns its session groups and the internal bots group stays closed to it.
    expect(payload.enabledTools).toContain("read_bot_project_memory");
    expect(payload.enabledTools).toContain("propose_bot_sop_update");
    expect(payload.enabledTools).toContain("list_bots");
    expect(payload.disabledTools).toEqual([]);
  });

  test("previews an unsaved draft through profileOverride without saving it", async () => {
    await dispatch({
      type: "bot.context.preview.request",
      botId: "docs-bot",
      profileOverride: { ...docsBot, skillInstructions: "Draft SOP.", toolGroups: ["video"] },
      requestId: "r5",
    } as never);

    const payload = lastResponse("bot.context.preview.response");
    expect(payload.error).toBeNull();
    expect(payload.skillsPromptPreview).toContain("Draft SOP.");
    expect(payload.enabledTools).toContain("video_assemble");
    expect(config.agentProfiles.find((bot) => bot.id === "docs-bot")?.toolGroups).toBeUndefined();
  });
});

describe("BotSession skills discovery", () => {
  test("discovers skills from the request's project path", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const projectDir = path.join(home, "project");
    await mkdir(path.join(projectDir, ".claude", "skills", "review"), { recursive: true });
    await writeFile(
      path.join(projectDir, ".claude", "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review diffs\n---\n",
      "utf8",
    );

    await dispatch({
      type: "bot.skills.discover.request",
      projectPath: projectDir,
      requestId: "r6",
    } as never);

    const payload = lastResponse("bot.skills.discover.response");
    expect(payload.error).toBeNull();
    const skills = payload.skills as { name: string; source: string }[];
    expect(skills.map((skill) => skill.name)).toEqual(["review"]);
    expect(skills[0]?.source).toBe("project");
  });
});

describe("BotSession project memory", () => {
  test("reads and writes memory per Bot and project", async () => {
    await dispatch({
      type: "bot.memory.set.request",
      botId: "docs-bot",
      projectId: "prj_1",
      content: "# Style\nShort sentences.",
      requestId: "r7",
    } as never);

    const setPayload = lastResponse("bot.memory.set.response");
    expect(setPayload.error).toBeNull();
    expect(setPayload.ok).toBe(true);
    expect(setPayload.projectId).toBe("prj_1");
    expect(typeof setPayload.updatedAt).toBe("string");

    await dispatch({
      type: "bot.memory.get.request",
      botId: "docs-bot",
      projectId: "prj_1",
      requestId: "r8",
    } as never);

    const getPayload = lastResponse("bot.memory.get.response");
    expect(getPayload.error).toBeNull();
    expect(getPayload.content).toContain("# Style");
    expect(getPayload.projectId).toBe("prj_1");
    expect(getPayload.updatedAt).toBe(setPayload.updatedAt);
  });

  test("reports the store missing as an in-place error", async () => {
    await session({ botMemory: undefined }).dispatch({
      type: "bot.memory.get.request",
      botId: "docs-bot",
      requestId: "r9",
    } as never);

    const payload = lastResponse("bot.memory.get.response");
    expect(payload.error).toContain("not available");
  });
});

describe("BotSession SOP apply", () => {
  test("applies proposed fields, snapshots the current profile, and returns the updated Bot", async () => {
    await dispatch({
      type: "bot.sop.apply.request",
      botId: "docs-bot",
      skillInstructions: "New SOP v2.",
      placeholder: "Describe the docs...",
      summary: "Tighten the SOP after the docs review",
      requestId: "r10",
    } as never);

    const payload = lastResponse("bot.sop.apply.response");
    expect(payload.error).toBeNull();
    expect((payload.bot as AgentProfile).skillInstructions).toBe("New SOP v2.");
    expect((payload.bot as AgentProfile).placeholder).toBe("Describe the docs...");
    expect(config.agentProfiles.find((bot) => bot.id === "docs-bot")?.notes).toBe(
      "Use for documentation work.",
    );
    const history = await new BotRevisionStore(home).list("docs-bot");
    expect(history).toHaveLength(1);
    expect(history[0]?.source).toBe("sop_proposal");
    expect(history[0]?.summary).toBe("Tighten the SOP after the docs review");
    expect(history[0]?.snapshot.skillInstructions).toBe("Write short sentences.");
  });

  test("rejects a locked Bot and a proposal with no fields", async () => {
    await dispatch({
      type: "bot.sop.apply.request",
      botId: "bot-builder",
      skillInstructions: "Mine now.",
      requestId: "r11",
    } as never);
    expect(lastResponse("bot.sop.apply.response").error).toContain("locked");

    await dispatch({
      type: "bot.sop.apply.request",
      botId: "docs-bot",
      summary: "No fields",
      requestId: "r12",
    } as never);
    expect(lastResponse("bot.sop.apply.response").error).toContain("at least one");
  });
});

describe("BotSession handoff", () => {
  test("creates the target Bot's agent with a curated handoff prompt", async () => {
    await dispatch({
      type: "bot.handoff.request",
      sourceAgentId: "source-agent",
      targetBotId: "docs-bot",
      mode: "same_workspace",
      summary: "Docs for the API are half-written.",
      prompt: "Finish the API reference.",
      artifactPaths: ["/repo/docs/api.md"],
      requestId: "r13",
    } as never);

    const payload = lastResponse("bot.handoff.response");
    expect(payload.error).toBeNull();
    expect(payload.agentId).toBe("new-agent");
    expect(payload.workspaceId).toBe("ws-handoff");
    expect(createdHandoffs).toHaveLength(1);
    expect(createdHandoffs[0]?.targetBot.id).toBe("docs-bot");
    expect(createdHandoffs[0]?.prompt).toContain("Docs for the API are half-written.");
    expect(createdHandoffs[0]?.prompt).toContain("Finish the API reference.");
    expect(createdHandoffs[0]?.prompt).toContain("- /repo/docs/api.md");
  });

  test("falls back to recent source-agent activity when no summary or prompt was given", async () => {
    await dispatch({
      type: "bot.handoff.request",
      sourceAgentId: "source-agent",
      targetBotId: "docs-bot",
      mode: "new_workspace",
      requestId: "r14",
    } as never);

    const payload = lastResponse("bot.handoff.response");
    expect(payload.error).toBeNull();
    expect(createdHandoffs[0]?.prompt).toContain("ran the test suite and fixed two failures");
    expect(createdHandoffs[0]?.mode).toBe("new_workspace");
  });

  test("reports a missing source agent or target Bot in place", async () => {
    await dispatch({
      type: "bot.handoff.request",
      sourceAgentId: "missing-agent",
      targetBotId: "docs-bot",
      mode: "same_workspace",
      requestId: "r15",
    } as never);
    expect(lastResponse("bot.handoff.response").error).toContain("no longer exists");

    await dispatch({
      type: "bot.handoff.request",
      sourceAgentId: "source-agent",
      targetBotId: "missing-bot",
      mode: "same_workspace",
      requestId: "r16",
    } as never);
    expect(lastResponse("bot.handoff.response").error).toContain("missing-bot");
  });
});

describe("BotSession triggers", () => {
  test("lists, upserts, and deletes triggers through the shared service", async () => {
    const triggerInput: BotTriggerInput = {
      botId: "docs-bot",
      watchPath: path.join(home, "watch"),
      promptTemplate: "Review {{path}}",
    };

    await dispatch({
      type: "bot.triggers.upsert.request",
      trigger: triggerInput,
      requestId: "r17",
    } as never);
    const upserted = lastResponse("bot.triggers.upsert.response");
    expect(upserted.error).toBeNull();
    expect((upserted.trigger as { id: string }).id).toMatch(/^trg_/);

    await dispatch({
      type: "bot.triggers.list.request",
      botId: "docs-bot",
      requestId: "r18",
    } as never);
    const listed = lastResponse("bot.triggers.list.response");
    expect(listed.error).toBeNull();
    expect((listed.triggers as { botId: string }[]).map((t) => t.botId)).toEqual(["docs-bot"]);

    const triggerServiceForDisk = new BotTriggerService({
      paseoHome: home,
      logger: createTestLogger(),
      fire: async () => {},
    });
    await triggerServiceForDisk.start();
    const persisted = await triggerServiceForDisk.list("docs-bot");
    await triggerServiceForDisk.dispose();
    expect(persisted).toHaveLength(1);
    expect((upserted.trigger as { id: string }).id).toBe(persisted[0]?.id);

    await dispatch({
      type: "bot.triggers.delete.request",
      triggerId: persisted[0]?.id ?? "",
      requestId: "r19",
    } as never);
    const deleted = lastResponse("bot.triggers.delete.response");
    expect(deleted.error).toBeNull();
    expect(deleted.deleted).toBe(true);
  });

  test("rejects a trigger for an unknown Bot or project", async () => {
    await dispatch({
      type: "bot.triggers.upsert.request",
      trigger: {
        botId: "missing-bot",
        watchPath: path.join(home, "watch"),
        promptTemplate: "Review",
      },
      requestId: "r20",
    } as never);
    expect(lastResponse("bot.triggers.upsert.response").error).toContain("missing-bot");

    await dispatch({
      type: "bot.triggers.upsert.request",
      trigger: {
        botId: "docs-bot",
        projectId: "prj_missing",
        watchPath: path.join(home, "watch"),
        promptTemplate: "Review",
      },
      requestId: "r21",
    } as never);
    expect(lastResponse("bot.triggers.upsert.response").error).toContain("prj_missing");
  });
});
