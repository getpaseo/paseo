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

  test("keeps voice speak tool and plugin tools available when all built-in groups are disabled", () => {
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

    expect([...catalog.tools.keys()].sort()).toEqual(["demo_plugin_tool", "speak"]);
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
