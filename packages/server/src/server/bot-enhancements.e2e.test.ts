import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type {
  AgentClient,
  AgentLaunchContext,
  AgentPromptInput,
  AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import { BOT_PROJECT_MEMORY_MARKER } from "./agent/bot-runtime.js";
import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

interface ProviderLaunch {
  config: AgentSessionConfig;
  context: AgentLaunchContext | undefined;
}

interface BotE2EContext {
  daemon: TestPaseoDaemon;
  client: ReturnType<typeof createHostClient>;
  api: PaseoApi;
  launches: ProviderLaunch[];
  prompts: AgentPromptInput[];
  root: string;
}

const contexts: BotE2EContext[] = [];

const docsBot: AgentProfile = {
  id: "docs-bot",
  name: "Docs",
  provider: "codex",
  model: "gpt-5.4-mini",
  modeId: "full-access",
  thinkingOptionId: "low",
  systemPrompt: "Write useful documentation.",
  skillInstructions: "Use short sentences.",
  localSkillPaths: [],
};

const lockedBot: AgentProfile = {
  id: "locked-bot",
  name: "Locked",
  provider: "codex",
  locked: true,
};

beforeEach(async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-bot-enhancements-e2e-"));
  const launches: ProviderLaunch[] = [];
  const prompts: AgentPromptInput[] = [];
  const agentClients = createTestAgentClients({
    onStartTurn: (prompt) => {
      prompts.push(prompt);
    },
  });
  const recordingClients = Object.fromEntries(
    Object.entries(agentClients).map(([provider, client]) => {
      const recording: AgentClient = Object.create(client, {
        capabilities: {
          value: { ...client.capabilities, supportsNativePaseoTools: true },
        },
        createSession: {
          value: async (
            config: AgentSessionConfig,
            context?: AgentLaunchContext,
            options?: Parameters<AgentClient["createSession"]>[2],
          ) => {
            launches.push({ config, context });
            return client.createSession(config, context, options);
          },
        },
      });
      return [provider, recording];
    }),
  );
  const homeRoot = path.join(root, "home");
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: homeRoot,
    workDir: path.join(root, "work"),
    agentProfiles: [docsBot, lockedBot],
    agentClients: recordingClients,
  });
  const client = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: "bot-enhancements-e2e",
    appVersion: "0.21.4",
    reconnect: { enabled: false },
  });
  const current: BotE2EContext = {
    daemon,
    client,
    api: createPaseoApi(client),
    launches,
    prompts,
    root,
  };
  contexts.push(current);
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
  } catch (error) {
    await current.api.dispose();
    await client.close();
    await daemon.close();
    contexts.splice(contexts.indexOf(current), 1);
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
});

afterEach(async () => {
  for (const current of contexts.splice(0).toReversed()) {
    await current.api.dispose();
    await current.client.close();
    await current.daemon.close();
    rmSync(current.root, { recursive: true, force: true });
  }
});

function currentContext(): BotE2EContext {
  const current = contexts.at(-1);
  if (!current) throw new Error("Bot E2E context is not initialized");
  return current;
}

function tempDir(name: string): string {
  const directory = path.join(currentContext().root, name);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function writeSkill(root: string, relativeDir: string, name: string, description: string): string {
  const skillPath = path.join(root, relativeDir, name);
  mkdirSync(skillPath, { recursive: true });
  writeFileSync(
    path.join(skillPath, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow ${name}.\n`,
  );
  return skillPath;
}

async function savedBot(botId: string): Promise<AgentProfile> {
  const { config } = await currentContext().api.config.get();
  const bot = config.agentProfiles?.find((profile) => profile.id === botId);
  if (!bot) throw new Error(`Expected saved Bot ${botId}`);
  return bot;
}

async function createWorkspaceWithBotAgent(botId = docsBot.id) {
  const cwd = tempDir(`project-${botId}`);
  const workspace = await currentContext().api.workspaces.create({
    source: { kind: "directory", path: cwd },
  });
  const agent = await workspace.agents.create({
    config: {
      ...getFullAccessConfig("codex"),
      provider: `codex/${getFullAccessConfig("codex").model}`,
    },
    title: `${botId} session`,
    metadata: { agentProfileId: botId },
  });
  return { cwd, workspace, agent };
}

async function fetchAgent(agentId: string) {
  const result = await currentContext().client.fetchAgent(agentId);
  if (!result) throw new Error(`Expected agent ${agentId}`);
  return result.agent;
}

describe("Bot enhancements over a real daemon WebSocket", () => {
  test("advertises the capability, captures manual revisions, rolls back, and rejects locked Bots", async () => {
    const { client, api } = currentContext();
    expect(client.getLastServerInfoMessage()?.features?.botEnhancements).toBe(true);

    const initial = await api.bots.revisions.list(docsBot.id);
    expect(initial).toMatchObject({ botId: docsBot.id, revisions: [], error: null });

    const original = { ...docsBot, notes: "Original revision" };
    await api.config.patch({ agentProfiles: [original, lockedBot] });
    const originalHistory = await api.bots.revisions.list(docsBot.id);
    expect(originalHistory.revisions).toHaveLength(1);
    const originalRevision = originalHistory.revisions[0];
    if (!originalRevision) throw new Error("Expected the original Bot revision");

    const edited = { ...original, skillInstructions: "Use precise sentences." };
    await api.config.patch({ agentProfiles: [edited, lockedBot] });
    const manual = await api.bots.revisions.list(docsBot.id);
    expect(manual.error).toBeNull();
    expect(manual.revisions).toHaveLength(2);
    expect(manual.revisions[0]).toMatchObject({
      botId: docsBot.id,
      source: "manual",
      snapshot: { skillInstructions: "Use precise sentences." },
    });

    const rolledBack = await api.bots.revisions.rollback(docsBot.id, originalRevision.revisionId);
    expect(rolledBack).toMatchObject({
      botId: docsBot.id,
      bot: original,
      error: null,
    });
    expect(await savedBot(docsBot.id)).toEqual(original);
    const afterRollback = await api.bots.revisions.list(docsBot.id);
    expect(afterRollback.revisions[0]).toMatchObject({
      source: "rollback",
      snapshot: edited,
    });
    expect(afterRollback.revisions).toHaveLength(3);

    const locked = await api.bots.revisions.rollback(lockedBot.id, "rev_missing");
    expect(locked.bot).toBeNull();
    expect(locked.error).toContain("locked");
  });

  test("discovers host and project skills and previews saved and unsaved Bot context", async () => {
    const { api, root } = currentContext();
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const hostHome = path.join(root, "host-home");
    process.env.HOME = hostHome;
    process.env.USERPROFILE = hostHome;
    try {
      const hostSkill = writeSkill(hostHome, ".agents/skills", "host-review", "Host review skill");
      const project = tempDir("skills-project");
      const projectSkill = writeSkill(
        project,
        ".claude/skills",
        "project-docs",
        "Project docs skill",
      );
      const discovered = await api.bots.skills.discover({ projectPath: project });
      expect(discovered.error).toBeNull();
      expect(discovered.skills).toEqual(
        expect.arrayContaining([
          {
            name: "host-review",
            path: hostSkill,
            description: "Host review skill",
            source: "host",
          },
          {
            name: "project-docs",
            path: projectSkill,
            description: "Project docs skill",
            source: "project",
          },
        ]),
      );

      const memory = await api.bots.memory.set({
        botId: docsBot.id,
        projectId: "prj_context",
        content: "Prefer pnpm in this project.",
      });
      expect(memory).toMatchObject({ ok: true, error: null, projectId: "prj_context" });
      const mountedBot = { ...docsBot, localSkillPaths: [projectSkill] };
      await api.config.patch({ agentProfiles: [mountedBot, lockedBot] });
      const saved = await api.bots.context.preview({
        botId: docsBot.id,
        projectId: "prj_context",
      });
      expect(saved.error).toBeNull();
      expect(saved.skillsPromptPreview).toContain("Use short sentences.");
      expect(saved.skillsPromptPreview).toContain(`${projectSkill}/SKILL.md`);
      expect(saved.projectMemoryPreview).toContain("Prefer pnpm in this project.");
      expect(saved.localSkills).toEqual([projectSkill]);
      expect(saved.enabledTools).toContain("read_bot_project_memory");
      expect(saved.enabledTools).toContain("propose_bot_sop_update");
      expect(saved.enabledTools).toContain("list_bots");
      expect(saved.disabledTools).toEqual([]);

      const draft = await api.bots.context.preview({
        botId: docsBot.id,
        projectId: "prj_context",
        profileOverride: {
          ...mountedBot,
          skillInstructions: "Unsaved draft SOP.",
          localSkillPaths: [hostSkill],
          toolGroups: ["video"],
        },
      });
      expect(draft.error).toBeNull();
      expect(draft.skillsPromptPreview).toContain("Unsaved draft SOP.");
      expect(draft.skillsPromptPreview).toContain(`${hostSkill}/SKILL.md`);
      expect(draft.projectMemoryPreview).toContain("Prefer pnpm in this project.");
      expect(draft.enabledTools).toEqual(
        expect.arrayContaining([
          "video_assemble",
          "read_bot_project_memory",
          "propose_bot_sop_update",
        ]),
      );
      expect(draft.disabledTools).toEqual(
        expect.arrayContaining(["browser_list_hosts", "create_agent", "list_bots"]),
      );
      expect(draft.enabledTools).not.toContain("create_agent");
      expect(draft.disabledTools).not.toContain("video_assemble");
      expect((await savedBot(docsBot.id)).skillInstructions).toBe("Use short sentences.");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });

  test("scopes project memory, exposes in-session Bot tools, and applies an SOP revision", async () => {
    const { api, launches } = currentContext();
    const memoryContent = "Use the repository pnpm workspace.";
    const { workspace } = await createWorkspaceWithBotAgent();
    const projectId = workspace.projectId;
    expect(projectId).not.toBeNull();
    if (!projectId) throw new Error("Expected a project id");

    const set = await api.bots.memory.set({ botId: docsBot.id, projectId, content: memoryContent });
    expect(set).toMatchObject({ ok: true, error: null, projectId });
    const get = await api.bots.memory.get(docsBot.id, { projectId });
    expect(get).toMatchObject({ content: memoryContent, error: null, projectId });
    expect(get.updatedAt).not.toBeNull();

    const otherProject = await api.workspaces.create({
      source: { kind: "directory", path: tempDir("other-project") },
    });
    expect(otherProject.projectId).not.toBe(projectId);
    const isolated = await api.bots.memory.get(docsBot.id, {
      projectId: otherProject.projectId ?? undefined,
    });
    expect(isolated.content).toBe("");

    await workspace.agents.create({
      config: {
        ...getFullAccessConfig("codex"),
        provider: `codex/${getFullAccessConfig("codex").model}`,
      },
      title: "Memory consumer",
      metadata: { agentProfileId: docsBot.id },
    });
    const launch = launches.findLast((entry) => entry.config.title === "Memory consumer");
    expect(launch).toBeDefined();
    const prompt = launch?.config.pluginAppendSystemPrompt?.join("\n") ?? "";
    expect(prompt.split(BOT_PROJECT_MEMORY_MARKER)).toHaveLength(2);
    expect(prompt).toContain(memoryContent);
    expect(prompt).not.toContain("paseo-updated-at");

    const catalog = launch?.context?.paseoTools;
    expect(catalog).toBeDefined();
    if (!catalog) throw new Error("Expected the Bot session tool catalog");
    const memoryTool = await catalog.executeTool("read_bot_project_memory", {});
    expect(memoryTool.structuredContent).toMatchObject({
      content: expect.stringContaining(memoryContent),
      projectId,
    });
    const proposal = await catalog.executeTool("propose_bot_sop_update", {
      skillInstructions: "Proposed SOP from the session.",
      summary: "Record the documentation convention learned in this session",
    });
    expect(proposal.structuredContent).toMatchObject({
      botId: docsBot.id,
      requiresUserApproval: true,
      proposed: { skillInstructions: "Proposed SOP from the session." },
    });
    expect((await savedBot(docsBot.id)).skillInstructions).toBe(docsBot.skillInstructions);

    const applied = await api.bots.sop.apply({
      botId: docsBot.id,
      skillInstructions: "Proposed SOP from the session.",
      summary: "Approve the session SOP proposal",
    });
    expect(applied).toMatchObject({
      bot: { skillInstructions: "Proposed SOP from the session." },
      error: null,
    });
    const revisions = await api.bots.revisions.list(docsBot.id);
    expect(revisions.revisions[0]).toMatchObject({
      source: "sop_proposal",
      summary: "Approve the session SOP proposal",
      snapshot: { skillInstructions: docsBot.skillInstructions },
    });
  });

  test("hands off to a target Bot with its metadata and curated prompt", async () => {
    const { api, launches, prompts } = currentContext();
    const { workspace, agent: source } = await createWorkspaceWithBotAgent("source-bot");
    const handoff = await api.bots.handoff({
      sourceAgentId: source.id,
      targetBotId: docsBot.id,
      mode: "same_workspace",
      summary: "The API design is finished.",
      prompt: "Document the public endpoints.",
      artifactPaths: ["docs/api.md"],
    });
    expect(handoff).toMatchObject({
      workspaceId: workspace.id,
      error: null,
    });
    expect(handoff.agentId).not.toBeNull();
    if (!handoff.agentId) throw new Error("Expected a handoff agent");

    const target = await fetchAgent(handoff.agentId);
    expect(target.metadata).toMatchObject({ agentProfileId: docsBot.id });
    expect(target.workspaceId).toBe(workspace.id);
    const launch = launches.findLast((entry) => entry.config.title === "Docs handoff");
    expect(launch?.config).toMatchObject({
      cwd: source.cwd,
      model: docsBot.model,
      modeId: docsBot.modeId,
      thinkingOptionId: docsBot.thinkingOptionId,
      systemPrompt: docsBot.systemPrompt,
    });
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const handoffPrompt = prompts.findLast((prompt) =>
      String(prompt).includes("You are taking over work handed off to the Docs Bot."),
    );
    expect(String(handoffPrompt)).toContain(
      "Summary from the previous agent:\nThe API design is finished.",
    );
    expect(String(handoffPrompt)).toContain("The task:\nDocument the public endpoints.");
    expect(String(handoffPrompt)).toContain("Artifacts from the previous work:\n- docs/api.md");
  });

  test("fires and deletes folder-watch triggers and runs a schedule with Bot defaults", async () => {
    const { api, client, launches, prompts } = currentContext();
    const watched = tempDir("watched");
    const upserted = await api.bots.triggers.upsert({
      botId: docsBot.id,
      watchPath: watched,
      glob: "**/*.md",
      debounceMs: 20,
      promptTemplate: "Review {{path}}",
    });
    expect(upserted.error).toBeNull();
    expect(upserted.trigger).toMatchObject({
      botId: docsBot.id,
      watchPath: watched,
      glob: "**/*.md",
      enabled: true,
    });
    const triggerId = upserted.trigger?.id;
    if (!triggerId) throw new Error("Expected a trigger id");
    expect((await api.bots.triggers.list({ botId: docsBot.id })).triggers).toHaveLength(1);

    writeFileSync(path.join(watched, "change.md"), "Review this change\n");
    await expect
      .poll(
        async () =>
          (await api.bots.triggers.list({ botId: docsBot.id })).triggers[0]?.lastTriggeredAt,
        { timeout: 10_000, interval: 100 },
      )
      .not.toBeUndefined();
    const fired = (await api.bots.triggers.list({ botId: docsBot.id })).triggers[0];
    expect(fired?.lastError ?? null).toBeNull();
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(prompts.map(String)).toContain("Review change.md");
    const triggeredLaunch = launches.findLast((entry) => entry.config.title === "Docs trigger");
    expect(triggeredLaunch?.config).toMatchObject({
      cwd: watched,
      model: docsBot.model,
      systemPrompt: docsBot.systemPrompt,
    });
    const triggeredAgents = await client.fetchAgents({ filter: { includeArchived: true } });
    const triggered = triggeredAgents.entries.find(
      (entry) => entry.agent.title === "Docs trigger",
    )?.agent;
    expect(triggered?.metadata).toMatchObject({ agentProfileId: docsBot.id });

    const deleted = await api.bots.triggers.delete(triggerId);
    expect(deleted).toMatchObject({ triggerId, deleted: true, error: null });
    expect((await api.bots.triggers.list({ botId: docsBot.id })).triggers).toEqual([]);

    const cwd = tempDir("scheduled");
    const created = await client.scheduleCreate({
      prompt: "Run the scheduled documentation review",
      cadence: { type: "every", everyMs: 100 },
      target: {
        type: "new-agent",
        config: {
          provider: "codex",
          cwd,
          agentProfileId: docsBot.id,
          archiveOnFinish: false,
          isolation: "local",
        },
      },
      runOnCreate: true,
      maxRuns: 1,
    });
    expect(created.error).toBeNull();
    if (!created.schedule) throw new Error("Expected a schedule");
    const scheduleId = created.schedule.id;

    await expect
      .poll(
        async () => {
          const inspected = await client.scheduleInspect({ id: scheduleId });
          expect(inspected.error).toBeNull();
          return inspected.schedule?.runs[0]?.status;
        },
        { timeout: 15_000, interval: 100 },
      )
      .toBe("succeeded");
    const inspected = await client.scheduleInspect({ id: scheduleId });
    const run = inspected.schedule?.runs[0];
    if (!run?.agentId) throw new Error("Expected a scheduled agent");
    const scheduled = await fetchAgent(run.agentId);
    expect(scheduled.metadata).toMatchObject({ agentProfileId: docsBot.id });
    expect(scheduled.model).toBe(docsBot.model);
    expect(scheduled.thinkingOptionId).toBe(docsBot.thinkingOptionId);
    const scheduledLaunch = launches.findLast((entry) => entry.context?.agentId === scheduled.id);
    expect(scheduledLaunch?.config).toMatchObject({
      cwd: scheduled.cwd,
      model: docsBot.model,
      modeId: docsBot.modeId,
      thinkingOptionId: docsBot.thinkingOptionId,
      systemPrompt: docsBot.systemPrompt,
    });
  }, 60_000);
});
