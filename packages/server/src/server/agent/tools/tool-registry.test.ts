import { DAEMON_PERMISSIONS } from "@getpaseo/protocol/messages";
import pino from "pino";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createAgentMcpServer } from "../mcp-server.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import { createAgentCommand } from "../create-agent/create.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./paseo-tools.js";
import type { DaemonConfigStore } from "../../daemon-config-store.js";
import type { AgentProfile, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { applyBotToolGroupsPolicy } from "../bot-runtime.js";
import { createBuiltinBotBuilderBot } from "../builtin-bots.js";

vi.mock("../create-agent/create.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../create-agent/create.js")>();
  return { ...actual, createAgentCommand: vi.fn() };
});

const createAgentCommandMock = vi.mocked(createAgentCommand);

beforeEach(() => {
  createAgentCommandMock.mockReset();
  createAgentCommandMock.mockResolvedValue({
    snapshot: { id: "child-1", provider: "codex", lifecycle: "idle" } as never,
  } as never);
});

function createMinimalDeps(
  overrides: Partial<PaseoToolHostDependencies> = {},
): PaseoToolHostDependencies {
  const pluginTools = [
    {
      pluginId: "demo-plugin",
      pluginInstanceId: "inst-1",
      name: "demo_plugin_tool",
      title: "Demo plugin tool",
      description: "Contributed by plugin",
      inputSchema: { type: "object", properties: {} },
    },
  ];
  const agentManager = {
    getAgent: () => ({
      id: "agent-1",
      provider: "codex",
      cwd: "/tmp/repo",
      workspaceId: "ws-1",
      lifecycle: "idle",
      currentModeId: "default",
      availableModes: [],
      config: { title: "Test Agent" },
    }),
    getPluginTools: (agentId: string) => (agentId === "agent-1" ? pluginTools : []),
    executePluginTool: async () => ({ text: "ok" }),
  } as unknown as AgentManager;
  const agentStorage = {
    getAgent: async () => null,
    listAgents: async () => [],
  } as unknown as AgentStorage;
  const providerSnapshotManager = {
    getSnapshot: () => [],
  } as unknown as ProviderSnapshotManager;
  const browserToolsBroker = {
    listBrowserHosts: () => [],
    execute: async () => ({
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    }),
  } as unknown as BrowserToolsBroker;
  const changeRequestWatches = {
    subscribe: async () => ({}),
    unsubscribe: async () => ({ url: "", removed: true }),
  } as unknown as ChangeRequestWatches;

  return {
    agentManager,
    agentStorage,
    providerSnapshotManager,
    browserToolsBroker,
    changeRequestWatches,
    logger: pino({ level: "silent" }),
    ...overrides,
  };
}

describe("Paseo Tool Registry grouping, scope, and permission metadata", () => {
  test("every registered tool declares a valid group, scope, and semantic permission", () => {
    const validPermissions = new Set<string>(DAEMON_PERMISSIONS);
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
            video: true,
          },
        },
      }),
    );

    expect(catalog.tools.size).toBeGreaterThan(45);
    for (const tool of catalog.tools.values()) {
      expect([
        "orchestration",
        "schedules",
        "changeRequests",
        "browser",
        "video",
        "voice",
        "bots",
        "botMemory",
        "botSession",
        "plugin",
      ]).toContain(tool.group);
      expect(["agent", "top-level", "both"]).toContain(tool.scope);
      expect(validPermissions.has(tool.permission)).toBe(true);
    }

    expect(catalog.getTool("create_agent")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.write",
    });
    expect(catalog.getTool("list_agents")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.read",
    });
    expect(catalog.getTool("inspect_workspace")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.read",
    });
    expect(catalog.getTool("list_hosts")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "daemon.read",
    });
    expect(catalog.getTool("create_schedule")).toMatchObject({
      group: "schedules",
      scope: "both",
      permission: "automation.manage",
    });
    expect(catalog.getTool("create_heartbeat")).toMatchObject({
      group: "schedules",
      scope: "agent",
      permission: "automation.manage",
    });
    expect(catalog.getTool("subscribe_change_request")).toMatchObject({
      group: "changeRequests",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("browser_list_tabs")).toMatchObject({
      group: "browser",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("browser_click")).toMatchObject({
      group: "browser",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("video_check_scene")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("video_extract_keyframes")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("video_render_scene")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("video_assemble")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("video_tts_breezeblue")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("video_tts_list_voices")).toMatchObject({
      group: "video",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("speak")).toMatchObject({
      group: "voice",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("demo_plugin_tool")).toMatchObject({
      group: "plugin",
      scope: "agent",
      permission: "workspace.write",
    });
  });

  test("filters built-in groups consistently in both native catalog and MCP server adapter", async () => {
    const deps = createMinimalDeps({
      callerAgentId: "agent-1",
      toolsConfig: {
        enabled: true,
        groups: {
          orchestration: false,
          schedules: true,
          changeRequests: false,
          browser: false,
          video: false,
        },
      },
    });
    const catalog = createPaseoToolCatalog(deps);
    const mcpServer = await createAgentMcpServer(deps);
    const mcpRegisteredNames = Object.keys(
      (mcpServer as unknown as { _registeredTools: Record<string, unknown> })._registeredTools,
    ).sort();

    expect([...catalog.tools.keys()].sort()).toEqual(mcpRegisteredNames);
    expect(catalog.getTool("list_agents")).toBeUndefined();
    expect(catalog.getTool("subscribe_change_request")).toBeUndefined();
    expect(catalog.getTool("browser_list_tabs")).toBeUndefined();
    expect(catalog.getTool("video_check_scene")).toBeUndefined();
    expect(catalog.getTool("video_tts_breezeblue")).toBeUndefined();
    expect(catalog.getTool("video_tts_list_voices")).toBeUndefined();
    expect(catalog.getTool("create_schedule")).toBeDefined();
    expect(catalog.getTool("create_heartbeat")).toBeDefined();
    expect(catalog.getTool("demo_plugin_tool")).toBeDefined();
  });

  test("keeps voice speak, Bot management, and plugin tools when all built-in groups are disabled", () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: false,
            schedules: false,
            changeRequests: false,
            browser: false,
            video: false,
          },
        },
      }),
    );

    // The internal bots group is not a built-in group; the Bot Builder policy closes it for other Bots.
    expect([...catalog.tools.keys()].sort()).toEqual([
      "create_bot",
      "delete_bot",
      "demo_plugin_tool",
      "list_bots",
      "speak",
      "update_bot",
    ]);
  });

  test("keeps only speak for an active voice session when master tools.enabled is false", () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: false,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
            video: true,
          },
        },
      }),
    );

    expect([...catalog.tools.keys()]).toEqual(["speak"]);
  });

  test("top-level catalog excludes agent-only tools and supports permission filtering for external MCP", () => {
    const fullTopLevel = createPaseoToolCatalog(
      createMinimalDeps({
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
            video: true,
          },
        },
      }),
    );

    expect(fullTopLevel.getTool("list_agents")).toBeDefined();
    expect(fullTopLevel.getTool("create_schedule")).toBeDefined();
    expect(fullTopLevel.getTool("create_heartbeat")).toBeUndefined();
    expect(fullTopLevel.getTool("delete_heartbeat")).toBeUndefined();
    expect(fullTopLevel.getTool("subscribe_change_request")).toBeUndefined();
    expect(fullTopLevel.getTool("unsubscribe_change_request")).toBeUndefined();
    expect(fullTopLevel.getTool("browser_list_tabs")).toBeUndefined();
    expect(fullTopLevel.getTool("video_check_scene")).toBeUndefined();
    expect(fullTopLevel.getTool("speak")).toBeUndefined();
    expect(fullTopLevel.getTool("demo_plugin_tool")).toBeUndefined();

    const readOnlyTopLevel = createPaseoToolCatalog(
      createMinimalDeps({
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
            video: true,
          },
        },
        allowedPermissions: new Set(["daemon.read", "workspace.read"]),
      }),
    );

    expect(readOnlyTopLevel.getTool("list_hosts")).toBeDefined();
    expect(readOnlyTopLevel.getTool("list_agents")).toBeDefined();
    expect(readOnlyTopLevel.getTool("create_agent")).toBeUndefined();
    expect(readOnlyTopLevel.getTool("create_workspace")).toBeUndefined();
    expect(readOnlyTopLevel.getTool("create_schedule")).toBeUndefined();
    for (const tool of readOnlyTopLevel.tools.values()) {
      expect(["daemon.read", "workspace.read"]).toContain(tool.permission);
    }
  });

  test("create_agent exposes and forwards per-agent paseoTools settings", async () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: false,
            changeRequests: false,
            browser: false,
            video: false,
          },
        },
      }),
    );
    const paseoTools = { allowedTools: ["list_agents"], disabledTools: ["create_agent"] };

    await catalog.executeTool("create_agent", {
      provider: "codex/gpt-5.4",
      title: "Child",
      initialPrompt: "Hi",
      settings: { paseoTools },
    });

    expect(createAgentCommandMock).toHaveBeenCalledTimes(1);
    const [, input] = createAgentCommandMock.mock.calls[0]!;
    expect(input.kind).toBe("mcp");
    if (input.kind !== "mcp") {
      throw new Error("Expected mcp create");
    }
    expect(input.config?.paseoTools).toEqual(paseoTools);
  });

  test("create_agent rejects malformed paseoTools settings", async () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: false,
            changeRequests: false,
            browser: false,
            video: false,
          },
        },
      }),
    );

    await expect(
      catalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Child",
        initialPrompt: "Hi",
        settings: { paseoTools: { allowedTools: "list_agents" } },
      }),
    ).rejects.toThrow();
    expect(createAgentCommandMock).not.toHaveBeenCalled();
  });
});

function createBotStore(initial: MutableDaemonConfig["agentProfiles"]) {
  let config: MutableDaemonConfig = {
    relay: { enabled: true },
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    agentProfiles: initial,
  };
  const store = {
    get: () => config,
    patch: async (patch: { agentProfiles?: MutableDaemonConfig["agentProfiles"] }) => {
      config = { ...config, ...patch };
      return config;
    },
  };
  return store as unknown as Pick<DaemonConfigStore, "get" | "patch">;
}

const allGroups = {
  orchestration: true,
  schedules: true,
  changeRequests: true,
  browser: true,
  video: true,
} as const;

describe("Bot management tools", () => {
  function botCatalog(store: ReturnType<typeof createBotStore>, isBotBuilder = true) {
    const profile: AgentProfile = isBotBuilder
      ? createBuiltinBotBuilderBot()
      : { id: "docs", name: "Docs", provider: "codex", toolGroups: ["orchestration"] };
    return createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        daemonConfigStore: store,
        toolsConfig: { enabled: true, groups: { ...allGroups } },
        paseoToolPolicy: applyBotToolGroupsPolicy({ basePolicy: undefined, profile }),
      }),
    );
  }

  const builder = createBuiltinBotBuilderBot();

  test("only the Bot Builder catalog carries the Bot management tools", () => {
    const store = createBotStore([builder]);
    const builderCatalog = botCatalog(store);
    const otherCatalog = botCatalog(store, false);

    for (const name of ["list_bots", "create_bot", "update_bot", "delete_bot"]) {
      expect(builderCatalog.getTool(name)).toMatchObject({ group: "bots", scope: "agent" });
      expect(otherCatalog.getTool(name)).toBeUndefined();
    }
    expect(builderCatalog.getTool("create_bot")?.permission).toBe("daemon.manage");
    expect(builderCatalog.getTool("list_bots")?.permission).toBe("daemon.read");
  });

  test("list_bots returns the saved Bots with the bundled skills and tool groups", async () => {
    const store = createBotStore([builder, { id: "docs", name: "Docs", provider: "codex" }]);
    const result = await botCatalog(store).executeTool("list_bots", {});

    expect(result.structuredContent).toEqual({
      bots: [builder, { id: "docs", name: "Docs", provider: "codex" }],
      bundledSkills: ["video-studio", "huashu-art-motion", "video-talkcraft"],
      toolGroups: ["orchestration", "schedules", "changeRequests", "browser", "video"],
    });
  });

  test("create_bot saves an unlocked Bot and rejects reserved and duplicate ids", async () => {
    const store = createBotStore([builder]);
    const catalog = botCatalog(store);
    const input = {
      id: "security-review",
      name: "Security Review",
      icon: "shield",
      provider: "codex",
      model: "gpt-5.4",
      toolGroups: ["orchestration"],
      skillInstructions: "## Role\nReview diffs.",
      placeholder: "Paste a diff to review...",
      notes: "Use for security review.",
    };

    const created = await catalog.executeTool("create_bot", input);
    expect(created.structuredContent).toMatchObject({
      bot: { ...input, skills: [], isBuiltin: false, locked: false },
    });
    expect(store.get().agentProfiles?.map((bot) => bot.id)).toEqual([
      "bot-builder",
      "security-review",
    ]);

    await expect(catalog.executeTool("create_bot", input)).rejects.toThrow(/already exists/);
    await expect(
      catalog.executeTool("create_bot", { ...input, id: "bot-builder" }),
    ).rejects.toThrow(/reserved/);
    await expect(catalog.executeTool("create_bot", { ...input, id: "none" })).rejects.toThrow(
      /reserved/,
    );
    await expect(
      catalog.executeTool("create_bot", { ...input, id: "Bad Id", name: "X" }),
    ).rejects.toThrow(/kebab-case/);
  });

  test("update_bot edits an unlocked Bot and refuses locked ones and unknown ids", async () => {
    const store = createBotStore([builder, { id: "docs", name: "Docs", provider: "codex" }]);
    const catalog = botCatalog(store);

    const updated = await catalog.executeTool("update_bot", { id: "docs", name: "Documentation" });
    expect(updated.structuredContent).toMatchObject({
      bot: { id: "docs", name: "Documentation", provider: "codex" },
    });
    await expect(
      catalog.executeTool("update_bot", { id: "bot-builder", name: "Mine" }),
    ).rejects.toThrow(/locked/);
    await expect(catalog.executeTool("update_bot", { id: "missing", name: "X" })).rejects.toThrow(
      /No Bot/,
    );
    expect(store.get().agentProfiles?.[0]).toEqual(builder);
  });

  test("delete_bot removes an unlocked Bot and never the locked Bot Builder", async () => {
    const store = createBotStore([builder, { id: "docs", name: "Docs", provider: "codex" }]);
    const catalog = botCatalog(store);

    expect((await catalog.executeTool("delete_bot", { id: "docs" })).structuredContent).toEqual({
      deleted: "docs",
    });
    expect(store.get().agentProfiles?.map((bot) => bot.id)).toEqual(["bot-builder"]);
    await expect(catalog.executeTool("delete_bot", { id: "bot-builder" })).rejects.toThrow(
      /locked/,
    );
    await expect(catalog.executeTool("delete_bot", { id: "missing" })).rejects.toThrow(/No Bot/);
  });
});

describe("Bot session tools", () => {
  const docsBot: AgentProfile = {
    id: "docs-bot",
    name: "Docs Writer",
    provider: "codex",
    skillInstructions: "Current SOP.",
    placeholder: "Describe the docs...",
    notes: "Use for documentation.",
    toolGroups: ["orchestration"],
  };
  const reviewBot: AgentProfile = {
    id: "review-bot",
    name: "Review",
    provider: "codex",
    toolGroups: ["orchestration"],
  };
  const recordedRevisions: { botId: string; source: string }[] = [];

  function botSessionCatalog(
    options: {
      profile?: AgentProfile | null;
      profiles?: AgentProfile[];
      allowedPermissions?: ReadonlySet<string>;
    } = {},
  ) {
    const store = createBotStore([...(options.profiles ?? [docsBot, reviewBot])]);
    const memoryWrites: { botId: string; projectId: string | null; content: string }[] = [];
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        daemonConfigStore: store,
        toolsConfig: { enabled: true, groups: { ...allGroups } },
        paseoToolPolicy: applyBotToolGroupsPolicy({
          basePolicy: undefined,
          profile: options.profile === undefined ? docsBot : options.profile,
        }),
        resolveCallerBotProfile: () => (options.profile === undefined ? docsBot : options.profile),
        botMemory: {
          readMemory: async () => ({ content: "Saved notes.", projectId: "prj_1" }),
          writeMemory: async (_agentId, content) => {
            memoryWrites.push({ botId: docsBot.id, projectId: "prj_1", content });
            return { projectId: "prj_1", updatedAt: "2026-12-19T00:00:00.000Z" };
          },
        },
        botRevisions: {
          record: async (bot: AgentProfile, source: string) => {
            recordedRevisions.push({ botId: bot.id, source });
            return {
              revisionId: "rev_1",
              botId: bot.id,
              createdAt: "2026-12-19T00:00:00.000Z",
              source,
              snapshot: bot,
            };
          },
        },
      }),
    );
    return { catalog, store, memoryWrites };
  }

  test("exposes the memory and SOP tools to an active unlocked Bot session", () => {
    const { catalog } = botSessionCatalog();
    for (const name of [
      "read_bot_project_memory",
      "save_bot_project_memory",
      "propose_bot_sop_update",
    ]) {
      expect(catalog.getTool(name)).toMatchObject({ scope: "agent" });
    }
    expect(catalog.getTool("spawn_bot_worker")).toMatchObject({
      group: "orchestration",
      scope: "agent",
      permission: "workspace.write",
    });
  });

  test("hides the memory tools when the Bot disables project memory", () => {
    const { catalog } = botSessionCatalog({ profile: { ...docsBot, projectMemoryEnabled: false } });
    expect(catalog.getTool("read_bot_project_memory")).toBeUndefined();
    expect(catalog.getTool("save_bot_project_memory")).toBeUndefined();
    expect(catalog.getTool("propose_bot_sop_update")).toBeDefined();
  });

  test("hides the SOP proposal tool from the locked Bot Builder and non-Bot sessions", () => {
    const { catalog: builderCatalog } = botSessionCatalog({
      profile: createBuiltinBotBuilderBot(),
    });
    expect(builderCatalog.getTool("propose_bot_sop_update")).toBeUndefined();

    const { catalog: noBotCatalog } = botSessionCatalog({ profile: null });
    expect(noBotCatalog.getTool("propose_bot_sop_update")).toBeUndefined();
    expect(noBotCatalog.getTool("read_bot_project_memory")).toBeUndefined();
  });

  test("read_bot_project_memory returns the Bot's saved memory for this project", async () => {
    const { catalog } = botSessionCatalog();
    const result = await catalog.executeTool("read_bot_project_memory", {});
    expect(result.structuredContent).toEqual({
      content: "Saved notes.",
      projectId: "prj_1",
    });
  });

  test("save_bot_project_memory writes through the memory port", async () => {
    const { catalog, memoryWrites } = botSessionCatalog();
    const result = await catalog.executeTool("save_bot_project_memory", {
      content: "# Style\nShort sentences.",
    });
    expect(result.structuredContent).toMatchObject({
      saved: true,
      projectId: "prj_1",
      updatedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(memoryWrites).toEqual([
      { botId: "docs-bot", projectId: "prj_1", content: "# Style\nShort sentences." },
    ]);
  });

  test("propose_bot_sop_update returns the structured proposal without mutating config", async () => {
    const { catalog, store } = botSessionCatalog();
    const result = await catalog.executeTool("propose_bot_sop_update", {
      skillInstructions: "Proposed SOP v2.",
      summary: "Tighten the docs SOP after review",
    });

    expect(result.structuredContent).toEqual({
      botId: "docs-bot",
      botName: "Docs Writer",
      summary: "Tighten the docs SOP after review",
      requiresUserApproval: true,
      current: {
        skillInstructions: "Current SOP.",
        placeholder: "Describe the docs...",
        notes: "Use for documentation.",
      },
      proposed: { skillInstructions: "Proposed SOP v2." },
    });
    expect(store.get().agentProfiles?.find((bot) => bot.id === "docs-bot")?.skillInstructions).toBe(
      "Current SOP.",
    );
  });

  test("propose_bot_sop_update requires a field and a summary", async () => {
    const { catalog } = botSessionCatalog();
    await expect(
      catalog.executeTool("propose_bot_sop_update", { summary: "No fields" }),
    ).rejects.toThrow(/at least one/);
    await expect(
      catalog.executeTool("propose_bot_sop_update", { skillInstructions: "x" }),
    ).rejects.toThrow();
  });

  test("spawn_bot_worker delegates to the target Bot and stamps its profile metadata", async () => {
    const { catalog } = botSessionCatalog();
    await catalog.executeTool("spawn_bot_worker", {
      botId: "review-bot",
      prompt: "Review the diff in src/",
      title: "Review worker",
    });

    expect(createAgentCommandMock).toHaveBeenCalledTimes(1);
    const [, input] = createAgentCommandMock.mock.calls[0]!;
    expect(input.kind).toBe("mcp");
    if (input.kind !== "mcp") throw new Error("Expected mcp create");
    expect(input.provider).toBe("codex");
    expect(input.metadata).toEqual({ agentProfileId: "review-bot" });
    expect(input.subscribe).toBe(true);
    expect(input.title).toBe("Review worker");
  });

  test("spawn_bot_worker refuses a Bot the caller's allowlist does not name", async () => {
    const { catalog } = botSessionCatalog({
      profile: { ...docsBot, allowedWorkerBots: ["other-bot"] },
    });
    await expect(
      catalog.executeTool("spawn_bot_worker", { botId: "review-bot", prompt: "Go" }),
    ).rejects.toThrow(/may only delegate to/);
    expect(createAgentCommandMock).not.toHaveBeenCalled();
  });

  test("spawn_bot_worker refuses an unknown target Bot and stays agent-scoped", async () => {
    const { catalog } = botSessionCatalog();
    await expect(
      catalog.executeTool("spawn_bot_worker", { botId: "missing-bot", prompt: "Go" }),
    ).rejects.toThrow(/No Bot/);

    // A top-level catalog (no caller agent) never registers the agent-scoped tool.
    const topLevel = createPaseoToolCatalog(
      createMinimalDeps({
        daemonConfigStore: createBotStore([docsBot]),
        toolsConfig: { enabled: true, groups: { ...allGroups } },
      }),
    );
    expect(topLevel.getTool("spawn_bot_worker")).toBeUndefined();
    await expect(
      topLevel.executeTool("spawn_bot_worker", { botId: "docs-bot", prompt: "Go" }),
    ).rejects.toThrow(/not found/);
  });

  test("create_bot and update_bot record builder revisions", async () => {
    recordedRevisions.length = 0;
    const { catalog } = botSessionCatalog({
      profile: createBuiltinBotBuilderBot(),
      profiles: [createBuiltinBotBuilderBot()],
    });

    await catalog.executeTool("create_bot", {
      id: "security-review",
      name: "Security Review",
      provider: "codex",
    });
    await catalog.executeTool("update_bot", { id: "security-review", name: "Security" });

    expect(recordedRevisions.map((entry) => entry.source)).toEqual(["builder", "builder"]);
    expect(recordedRevisions.map((entry) => entry.botId)).toEqual([
      "security-review",
      "security-review",
    ]);
  });
});
