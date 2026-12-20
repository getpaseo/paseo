import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../../../test-utils/temp-dir.js";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { createTestProjectConfigStore } from "../../../../test-utils/project-config-store.js";
import type { BrowserToolsBroker } from "../../../browser-tools/broker.js";
import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage } from "../../agent-storage.js";
import type { ChangeRequestWatches } from "../../change-request-watches/index.js";
import type { ToolHosts } from "../../host-operations/index.js";
import type { ProviderSnapshotManager } from "../../provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "../../tools/paseo-tools.js";
import type { DaemonConfigStore } from "../../../daemon-config-store.js";
import type { WorkspaceArchive } from "../../../workspace-archive/index.js";
import {
  renderPiPaseoToolsExtensionBridge,
  startPiPaseoToolBridge,
  type PiPaseoToolBridge,
  type PiPaseoToolExtensionConfig,
} from "./host-tools.js";

interface PiRegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  exposure?: string;
  namespace?: { name: string; description?: string };
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    details?: Record<string, unknown>;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
}

interface PiCodemodeExecuteModule {
  executeCodemode: (
    toolCallId: string,
    input: { code: string },
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: {
      tools: Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
      }>;
      sessionManager: {
        getBranch: () => unknown[];
        getSessionId: () => string;
      };
      executeTool: (
        name: string,
        args: unknown,
        options: { signal?: AbortSignal },
      ) => Promise<{
        toolCall: { id: string; name: string };
        result: {
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          structuredContent?: unknown;
        };
        isError: boolean;
      }>;
    },
    options: {
      getToolNamespace?: (name: string) => { name: string; description?: string } | undefined;
    },
  ) => Promise<{
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function resolvePiCodingAgentPackageRoot(): string | null {
  const piCommand = process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi";
  try {
    const resolvedBin = path.isAbsolute(piCommand)
      ? piCommand
      : execFileSync("which", [piCommand], { encoding: "utf8" }).trim();
    if (!resolvedBin) return null;
    let dir = path.dirname(realpathSync(resolvedBin));
    while (dir !== path.dirname(dir)) {
      const pkgPath = path.join(dir, "package.json");
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
        if (pkg.name === "@earendil-works/pi-coding-agent") {
          return dir;
        }
      }
      dir = path.dirname(dir);
    }
  } catch {
    return null;
  }
  return null;
}

let piCodemode: PiCodemodeExecuteModule | null = null;
const bridges: PiPaseoToolBridge[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  const pkgRoot = resolvePiCodingAgentPackageRoot();
  if (!pkgRoot) return;
  const executePath = path.join(pkgRoot, "dist", "extensions", "codemode", "execute.js");
  if (!existsSync(executePath)) return;
  piCodemode = (await import(pathToFileURL(executePath).href)) as PiCodemodeExecuteModule;
});

beforeEach((context) => {
  if (!piCodemode) context.skip();
});

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  for (const dir of tempDirs.splice(0)) {
    removeTempDirSync(dir);
  }
});

async function loadPiExtensionBridge(config: PiPaseoToolExtensionConfig) {
  const dir = createTempDirSync("paseo-pi-codemode-e2e-");
  tempDirs.push(dir);
  const filePath = path.join(dir, "paseo-integration.mjs");
  const source = `export default function paseoIntegration(pi) {\n${renderPiPaseoToolsExtensionBridge(config)}\n}\n`;
  writeFileSync(filePath, source, "utf8");
  const mod = (await import(
    `${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`
  )) as { default: (pi: Record<string, unknown>) => void };

  const registeredTools: PiRegisteredTool[] = [];
  const listeners = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  let activeTools = ["read", "bash", "codemode"];

  mod.default({
    registerTool(tool: PiRegisteredTool) {
      registeredTools.push(tool);
    },
    getAllTools() {
      return [
        { name: "codemode", reachesTools: () => [] },
        ...registeredTools.map((tool) => ({
          name: tool.name,
          exposure: tool.exposure,
          namespace: tool.namespace,
        })),
      ];
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
  });

  for (const handler of listeners.get("session_start") ?? []) {
    await handler({}, {});
  }

  return registeredTools;
}

describe("Real Pi codemode integration with PiPaseoToolBridge", () => {
  test("returns native structured objects for built-ins, browser_*, and structured plugins, strings for text plugins, and rejects on isError: true", async () => {
    const logger = createTestLogger();
    const pluginTools = [
      {
        pluginId: "inbox-plugin",
        pluginInstanceId: "inst-1",
        name: "plugin_structured",
        title: "Structured plugin tool",
        description: "Returns structuredContent only",
        inputSchema: { type: "object", properties: {} },
      },
      {
        pluginId: "text-plugin",
        pluginInstanceId: "inst-2",
        name: "plugin_text_only",
        title: "Text plugin tool",
        description: "Returns plain text only",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    const agentManager = {
      getAgent: (agentId: string) =>
        agentId === "agent-1"
          ? {
              id: "agent-1",
              provider: "pi",
              cwd: "/tmp/repo",
              workspaceId: "wks_1",
              lifecycle: "idle",
              currentModeId: "default",
              availableModes: [],
              config: { title: "Pi Agent" },
            }
          : null,
      getPluginTools: (agentId: string) => (agentId === "agent-1" ? pluginTools : []),
      executePluginTool: async ({ toolName }: { toolName: string }) => {
        if (toolName === "plugin_structured") {
          return { structuredContent: { decisions: [{ id: "D1", title: "Pick A+" }] } };
        }
        return { text: "Plain text result" };
      },
    } as unknown as AgentManager;

    const agentStorage = {
      getAgent: async () => null,
      listAgents: async () => [],
    } as unknown as AgentStorage;

    const browserToolsBroker = {
      listBrowserHosts: () => [
        {
          browserHostId: "bh_1",
          label: "Local Desktop",
          canOpenTabs: true,
        },
      ],
      execute: async (input: { command: { command: string } }) => {
        if (input.command.command === "screenshot") {
          return {
            requestId: "req-shot",
            ok: true,
            result: {
              command: "screenshot",
              browserId: "11111111-1111-4111-8111-111111111111",
              mimeType: "image/png",
              dataBase64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              width: 800,
              height: 600,
            },
          };
        }
        return {
          requestId: "req-tabs",
          ok: true,
          result: {
            command: "list_tabs",
            tabs: [],
          },
        };
      },
    } as unknown as BrowserToolsBroker;

    const daemonConfigStore = {
      get: () => ({
        agentProfiles: [
          {
            id: "prof-1",
            name: "Fast Reviewer",
            provider: "pi",
            model: "openrouter/test",
            notes: "Fast review profile",
          },
        ],
      }),
    } as unknown as DaemonConfigStore;

    const hosts = {
      directory: async () => ({
        self: { serverId: "srv_self", label: "Local Host" },
        hosts: [
          {
            registrationId: "reg_1",
            serverId: "srv_remote",
            label: "Remote Box",
            source: { id: "manual", key: "remote-1" },
            metadata: {},
            enabled: true,
            status: "online",
            targetDescription: "remote-1",
            lastOnlineAt: null,
            nextRetryAt: null,
            error: null,
          },
        ],
      }),
      use: async () => {
        throw new Error("Unused");
      },
    } as unknown as ToolHosts;

    const createWorkspaceArchive = (): WorkspaceArchive =>
      ({
        archive: async () => ({
          status: "blocked",
          warnings: [{ code: "dirty_worktree", message: "Worktree has uncommitted changes" }],
        }),
      }) as unknown as WorkspaceArchive;

    const catalog = createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager: { getSnapshot: () => [] } as unknown as ProviderSnapshotManager,
      projectConfigStore: createTestProjectConfigStore(),
      browserToolsBroker,
      browserToolsEnabled: true,
      changeRequestWatches: {
        subscribe: async () => ({}),
        unsubscribe: async () => ({ url: "", removed: true }),
      } as unknown as ChangeRequestWatches,
      daemonConfigStore,
      hosts: () => hosts,
      serverId: "self",
      listActiveWorkspaces: async () => [
        {
          workspaceId: "wks_1",
          cwd: "/tmp/repo",
          projectId: "proj_1",
          isolation: "worktree",
          createdAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
        } as never,
      ],
      createWorkspaceArchive,
      callerAgentId: "agent-1",
      toolsConfig: {
        enabled: true,
        groups: {
          orchestration: true,
          schedules: true,
          changeRequests: true,
          browser: true,
        },
      },
      logger,
    });

    const bridge = await startPiPaseoToolBridge({ catalog, logger });
    expect(bridge).not.toBeNull();
    bridges.push(bridge!);

    const registeredTools = await loadPiExtensionBridge(bridge!.extensionConfig);
    const byName = new Map(registeredTools.map((tool) => [tool.name, tool]));

    let callCounter = 0;
    const codemodeResult = await piCodemode!.executeCodemode(
      "codemode-test-1",
      {
        code: `
const profiles = await tools.list_profiles({});
const hosts = await tools.list_hosts({});
const tabs = await tools.browser_list_tabs({});
const browserHosts = await tools.browser_list_hosts({});
const shot = await tools.browser_screenshot({ browserId: "11111111-1111-4111-8111-111111111111" });
const pluginObj = await tools.plugin_structured({});
const pluginText = await tools.plugin_text_only({});
const apiProfiles = await api("list_profiles");
const apiPlugin = await api("plugin_structured");

let archiveError = null;
try {
  await tools.archive_workspace({ workspaceId: "wks_1" });
} catch (err) {
  archiveError = err instanceof Error ? err.message : String(err);
}

let remoteError = null;
try {
  await tools.list_agents({ serverId: "srv_remote" });
} catch (err) {
  remoteError = err instanceof Error ? err.message : String(err);
}

if (shot?.image) {
  image(shot.image);
}

return {
  profilesIsObject: typeof profiles === "object" && profiles !== null,
  profileNames: profiles.profiles.map((p) => p.name),
  hostsIsObject: typeof hosts === "object" && hosts !== null,
  selfServerId: hosts.self.serverId,
  hostLabels: hosts.hosts.map((h) => h.label),
  tabsOk: tabs.ok,
  tabsCommand: tabs.result?.command,
  browserHostCount: browserHosts.browserHosts.length,
  shotWidth: shot.result?.width,
  shotHeight: shot.result?.height,
  shotHasImage: shot.image?.type === "image" && shot.image?.mimeType === "image/png",
  pluginDecisions: pluginObj.decisions.map((d) => d.id),
  pluginTextType: typeof pluginText,
  pluginText,
  archiveError,
  remoteError,
  apiProfilesHasPromiseObject: !apiProfiles.includes("Promise<string>"),
  apiPluginHasPromiseUnknown: apiPlugin.includes("Promise<unknown>"),
};
`,
      },
      undefined,
      undefined,
      {
        tools: registeredTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          outputSchema: tool.outputSchema,
        })),
        sessionManager: {
          getBranch: () => [],
          getSessionId: () => "e2e-session-1",
        },
        executeTool: async (name, args, { signal }) => {
          const tool = byName.get(name);
          if (!tool) {
            throw new Error(`Unknown tool: ${name}`);
          }
          const callId = `nested-${++callCounter}`;
          const result = await tool.execute(callId, args, signal);
          return {
            toolCall: { id: callId, name },
            result,
            isError: result.isError === true,
          };
        },
      },
      {
        getToolNamespace: (name) => byName.get(name)?.namespace,
      },
    );

    const textBlocks = codemodeResult.content
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n");
    expect(codemodeResult.isError, textBlocks).not.toBe(true);
    const imageBlocks = codemodeResult.content.filter((item) => item.type === "image");

    expect(imageBlocks).toHaveLength(1);
    expect(imageBlocks[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });

    const jsonLine = textBlocks
      .split("\n")
      .find((line) => line.trim().startsWith('{"profilesIsObject":'));
    expect(jsonLine).toBeDefined();
    const parsed = JSON.parse(jsonLine!) as Record<string, unknown>;
    expect(parsed).toEqual({
      profilesIsObject: true,
      profileNames: ["Fast Reviewer"],
      hostsIsObject: true,
      selfServerId: "srv_self",
      hostLabels: ["Remote Box"],
      tabsOk: true,
      tabsCommand: "list_tabs",
      browserHostCount: 1,
      shotWidth: 800,
      shotHeight: 600,
      shotHasImage: true,
      pluginDecisions: ["D1"],
      pluginTextType: "string",
      pluginText: "Plain text result",
      archiveError: "Archive blocked:\n- Worktree has uncommitted changes\nNothing was changed.",
      remoteError: JSON.stringify({ serverId: "srv_remote", error: "Unused" }),
      apiProfilesHasPromiseObject: true,
      apiPluginHasPromiseUnknown: true,
    });

    // Verify direct (non-codemode) tool calls keep returning text + structuredContent with zero regression.
    const directProfiles = await byName.get("list_profiles")!.execute("direct-1", {});
    expect(directProfiles.isError).not.toBe(true);
    expect(directProfiles.content[0]?.text).toContain("profiles_count=1");
    expect(directProfiles.structuredContent).toEqual({
      profiles: [
        {
          id: "prof-1",
          name: "Fast Reviewer",
          provider: "pi",
          model: "openrouter/test",
          notes: "Fast review profile",
        },
      ],
    });
  }, 60_000);
});
