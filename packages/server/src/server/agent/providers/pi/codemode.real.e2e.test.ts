import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { findExecutableWithoutProbing } from "../../../../executable-resolution/executable-resolution.js";
import { createTestProjectConfigStore } from "../../../../test-utils/project-config-store.js";
import { createTempDirSync } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { BrowserToolsBroker } from "../../../browser-tools/broker.js";
import type { AttachedAgentTool } from "../../../plugins/agent-tools.js";
import type { WorkspaceArchive } from "../../../workspace-archive/index.js";
import type { ActiveWorkspaceRef } from "../../../workspace-archive-service.js";
import { AgentManager, type ManagedAgent } from "../../agent-manager.js";
import { AgentStorage } from "../../agent-storage.js";
import type { ToolHosts } from "../../host-operations/index.js";
import { ProviderSnapshotManager } from "../../provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "../../tools/paseo-tools.js";
import { startPiPaseoToolBridge, type PiPaseoToolBridge } from "./host-tools.js";
import { resolveDefaultPiBinaryCommand } from "./runtime.js";
import { loadPiExtensionBridge } from "./test-utils/extension-bridge.js";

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

async function resolvePiCodingAgentPackageRoot(): Promise<string | null> {
  const piCommand = resolveDefaultPiBinaryCommand();
  let resolvedBin: string | null;
  if (path.isAbsolute(piCommand)) {
    resolvedBin = existsSync(piCommand) ? piCommand : null;
  } else {
    resolvedBin = await findExecutableWithoutProbing(piCommand, { cwd: process.cwd() });
  }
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
  return null;
}

function createTypedCallerAgent(cwd: string): ManagedAgent {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "agent-1",
    provider: "pi",
    cwd,
    workspaceId: "wks_1",
    lifecycle: "idle",
    currentModeId: "default",
    availableModes: [],
    config: { provider: "pi", cwd, title: "Pi Agent" },
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsNativePaseoTools: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    createdAt: now,
    updatedAt: now,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingTurnClaim: null,
    persistence: null,
    lastUserMessageAt: null,
  };
}

function parseReturnedJsonObject(textBlocks: string): Record<string, unknown> {
  for (const line of textBlocks.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Skip non-JSON lines emitted in the codemode output wrapper.
    }
  }
  throw new Error(`No returned JSON object found in codemode output:\n${textBlocks}`);
}

let piCodemode: PiCodemodeExecuteModule | null = null;
const bridges: PiPaseoToolBridge[] = [];
const cleanups: Array<() => void> = [];

beforeAll(async () => {
  const pkgRoot = await resolvePiCodingAgentPackageRoot();
  if (!pkgRoot) return;
  const executePath = path.join(pkgRoot, "dist", "extensions", "codemode", "execute.js");
  if (!existsSync(executePath)) {
    throw new Error(
      `Installed @earendil-works/pi-coding-agent package at ${pkgRoot} is missing ${executePath}`,
    );
  }
  const mod = (await import(pathToFileURL(executePath).href)) as Partial<PiCodemodeExecuteModule>;
  if (typeof mod.executeCodemode !== "function") {
    throw new Error(`Expected executeCodemode export in ${executePath}`);
  }
  piCodemode = { executeCodemode: mod.executeCodemode };
});

beforeEach((context) => {
  if (!piCodemode) context.skip();
});

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

describe("Real Pi codemode integration with PiPaseoToolBridge", () => {
  test("returns native structured objects for built-ins, browser_*, and structured plugins, strings for text plugins, and rejects on isError: true", async () => {
    const logger = createTestLogger();
    const stateDir = createTempDirSync("paseo-pi-codemode-state-");
    const repoCwd = path.join(stateDir, "repo");

    const pluginTools: AttachedAgentTool[] = [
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

    const callerAgent = createTypedCallerAgent(repoCwd);
    const agentOverrides = {
      getAgent: (agentId: string) => (agentId === callerAgent.id ? callerAgent : null),
      getPluginTools: (agentId: string) => (agentId === callerAgent.id ? pluginTools : []),
      executePluginTool: async ({ toolName }: { toolName: string }) => {
        if (toolName === "plugin_structured") {
          return { structuredContent: { decisions: [{ id: "D1", title: "Pick A+" }] } };
        }
        return { text: "Plain text result" };
      },
    } satisfies Pick<AgentManager, "getAgent" | "getPluginTools" | "executePluginTool">;
    const agentManager = Object.assign(new AgentManager({ logger }), agentOverrides);

    const agentStorage = new AgentStorage(path.join(stateDir, "agents"), logger);
    const providerSnapshotManager = new ProviderSnapshotManager({ logger });

    const browserToolsBroker = new BrowserToolsBroker({});
    const unregisterBrowserHost = browserToolsBroker.registerClient({
      id: "browser-client-1",
      hostKind: "desktop",
      label: "Local Desktop",
      supportedCommands: ["list_tabs", "screenshot"],
      sendBrowserAutomationRequest(request) {
        if (request.command.command === "screenshot") {
          browserToolsBroker.receiveResponse({
            type: "browser.automation.execute.response",
            payload: {
              requestId: request.requestId,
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
            },
          });
          return;
        }
        browserToolsBroker.receiveResponse({
          type: "browser.automation.execute.response",
          payload: {
            requestId: request.requestId,
            ok: true,
            result: {
              command: "list_tabs",
              tabs: [
                {
                  browserId: "11111111-1111-4111-8111-111111111111",
                  url: "https://example.com",
                  title: "Example",
                  isActive: true,
                  isLoading: false,
                },
              ],
            },
          },
        });
      },
    });
    cleanups.push(unregisterBrowserHost);

    const parsedConfig = MutableDaemonConfigSchema.parse({
      relay: { enabled: true },
      mcp: { injectIntoAgents: true },
      agentProfiles: [
        {
          id: "prof-1",
          name: "Fast Reviewer",
          provider: "pi",
          model: "openrouter/test",
          notes: "Fast review profile",
        },
      ],
    });
    const daemonConfigStore = {
      get: () => parsedConfig,
    };

    const hosts: ToolHosts = {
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
    };

    const activeWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_1",
      cwd: repoCwd,
      kind: "worktree",
      worktreeRoot: repoCwd,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoCwd,
    };

    const createWorkspaceArchive = (): WorkspaceArchive => ({
      inspect: async () => [
        {
          workspaceId: "wks_1",
          warnings: [{ code: "dirty_worktree", message: "Worktree has uncommitted changes" }],
          error: null,
        },
      ],
      archive: async () => ({
        status: "blocked",
        warnings: [{ code: "dirty_worktree", message: "Worktree has uncommitted changes" }],
      }),
      archiveSet: async () => ({
        status: "blocked",
        archivedWorkspaceIds: [],
        blocked: [
          {
            workspaceId: "wks_1",
            warnings: [{ code: "dirty_worktree", message: "Worktree has uncommitted changes" }],
          },
        ],
      }),
    });

    const catalog = createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager,
      projectConfigStore: createTestProjectConfigStore(),
      browserToolsBroker,
      browserToolsEnabled: true,
      daemonConfigStore,
      hosts: () => hosts,
      serverId: "self",
      listActiveWorkspaces: async () => [activeWorkspace],
      createWorkspaceArchive,
      callerAgentId: callerAgent.id,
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

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "codemode", reachesTools: () => [] }],
      initialActiveTools: ["read", "bash", "codemode"],
    });
    await ext.emit("session_start");

    const byName = new Map(ext.registeredTools.map((tool) => [tool.name, tool]));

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
const apiBrowserListTabs = await api("browser_list_tabs");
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
  tabsHostLabel: tabs.result?.tabs[0]?.browserHost?.label,
  browserHostCount: browserHosts.browserHosts.length,
  shotWidth: shot.result?.width,
  shotHeight: shot.result?.height,
  shotHasImage: shot.image?.type === "image" && shot.image?.mimeType === "image/png",
  pluginDecisions: pluginObj.decisions.map((d) => d.id),
  pluginTextType: typeof pluginText,
  pluginText,
  archiveError,
  remoteError,
  apiProfiles,
  apiBrowserListTabs,
  apiPluginHasPromiseUnknown: apiPlugin.includes("Promise<unknown>"),
};
`,
      },
      undefined,
      undefined,
      {
        tools: ext.registeredTools.map((tool) => ({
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

    expect(imageBlocks, textBlocks).toHaveLength(1);
    expect(imageBlocks[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });

    const parsed = parseReturnedJsonObject(textBlocks);
    expect(typeof parsed.apiProfiles).toBe("string");
    expect(parsed.apiProfiles).toMatch(/Promise<\{[\s\S]*\bprofiles:\s*\{[\s\S]*\}\[\]/);
    expect(typeof parsed.apiBrowserListTabs).toBe("string");
    expect(parsed.apiBrowserListTabs).toMatch(/result\?:\s*\{[\s\S]*\btabs:\s*\{/);

    expect(parsed).toMatchObject({
      profilesIsObject: true,
      profileNames: ["Fast Reviewer"],
      hostsIsObject: true,
      selfServerId: "srv_self",
      hostLabels: ["Remote Box"],
      tabsOk: true,
      tabsCommand: "list_tabs",
      tabsHostLabel: "Local Desktop",
      browserHostCount: 1,
      shotWidth: 800,
      shotHeight: 600,
      shotHasImage: true,
      pluginDecisions: ["D1"],
      pluginTextType: "string",
      pluginText: "Plain text result",
      archiveError: "Archive blocked:\n- Worktree has uncommitted changes\nNothing was changed.",
      remoteError: JSON.stringify({ serverId: "srv_remote", error: "Unused" }),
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
