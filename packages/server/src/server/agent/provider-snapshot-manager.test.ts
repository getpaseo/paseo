import pino from "pino";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, onTestFinished, test, vi } from "vitest";
import type {
  ProviderEvent,
  ProviderRegistration,
  ProviderLaunch,
} from "@getpaseo/plugin/server/provider";

import { isPlatform } from "../../test-utils/platform.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { onlyEnabledProviders } from "../../test-utils/provider-overrides.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type {
  AgentClient,
  AgentSessionConfig,
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
  FetchCatalogOptions,
  ProviderRefreshContext,
  ResolveAgentCreateConfigInput,
} from "./agent-sdk-types.js";
import type { ManagedAgent } from "./agent-manager.js";
import {
  GLOBAL_PROVIDER_SNAPSHOT_KEY,
  ProviderSnapshotManager,
  type ProviderSnapshot,
  type ProviderSnapshotTransition,
  resolveSnapshotCwd,
} from "./provider-snapshot-manager.js";
import { resolveStructuredGenerationProviders } from "./structured-generation-providers.js";
import { raceProviderRefreshAbort } from "./provider-refresh-deadline.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import type { ClaudeDiscoveryResult } from "./providers/claude/model-discovery.js";
import { createFakeClaudeExecutable } from "./providers/claude/test-utils/fake-claude-executable.js";
import { getClaudeModels } from "./providers/claude/models.js";
import { catalogConnection } from "./test-utils/catalog-connection.js";

const TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;
const CLOSED_PARENT: ManagedAgent = {
  id: "parent-agent",
  provider: "codex",
  cwd: "/tmp/project",
  capabilities: TEST_CAPABILITIES,
  config: { provider: "codex", cwd: "/tmp/project" },
  createdAt: new Date(0),
  updatedAt: new Date(0),
  availableModes: [],
  currentModeId: null,
  pendingPermissions: new Map(),
  bufferedPermissionResolutions: new Map(),
  inFlightPermissionResponses: new Set(),
  pendingTurnClaim: null,
  persistence: null,
  lastUserMessageAt: null,
  activeTurnId: null,
  activeTurnStartedAt: null,
  attention: { requiresAttention: false },
  foregroundTurnWaiters: new Set(),
  finalizedForegroundTurnIds: new Set(),
  unsubscribeSession: null,
  labels: {},
  lifecycle: "closed",
  session: null,
  activeForegroundTurnId: null,
};
const TEST_REFRESH_TIMEOUT_MS = 120_000;
const workspaceRoots: string[] = [];

afterAll(() => {
  for (const root of workspaceRoots) rmSync(root, { recursive: true, force: true });
});

/** Background refreshes skip workspace targets whose directory is gone, so targets need a real one. */
function createWorkspaceDirectories(count: number, name: string): string[] {
  const root = mkdtempSync(join(tmpdir(), `paseo-${name}-`));
  workspaceRoots.push(root);
  return Array.from({ length: count }, (_, index) => {
    const cwd = join(root, `workspace-${index}`);
    mkdirSync(cwd);
    return resolveSnapshotCwd(cwd);
  });
}

// Builds an AgentClient that can be injected via the public extraClients option.
// extraClients is the only injection surface the manager exposes for tests.
function createExtraClient(
  provider: AgentProvider,
  overrides: Partial<AgentClient> = {},
): AgentClient {
  return {
    provider,
    capabilities: TEST_CAPABILITIES,
    getCatalogCacheKey:
      provider === "codex" || provider === "claude" ? async () => "host" : undefined,
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async fetchCatalog(_options: FetchCatalogOptions) {
      return { models: [] as AgentModelDefinition[], modes: [] as AgentMode[] };
    },
    async isAvailable() {
      return false;
    },
    ...overrides,
  } satisfies AgentClient;
}

async function withEnv(key: string, value: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env[key];
  process.env[key] = value;
  try {
    await run();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

function waitUntilAborted(signal?: AbortSignal): Promise<boolean> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function waitForDelay(delayMs: number): Promise<void> {
  return new Promise((finish) => setTimeout(finish, delayMs));
}

function waitForAbortWithCleanup(
  signal: AbortSignal,
  cleanupState: { cleanedUp: boolean },
): Promise<void> {
  return new Promise((_resolve, reject) => {
    const handleAbort = () => {
      cleanupState.cleanedUp = true;
      reject(signal.reason);
    };
    signal.addEventListener("abort", handleAbort, { once: true });
  });
}

async function runTestCatalogActivities(
  context: ProviderRefreshContext,
  cleanupState: { cleanedUp: boolean },
): Promise<void> {
  const waitForAgents = () => waitForDelay(50);
  const waitForProviders = () => waitForAbortWithCleanup(context.signal, cleanupState);
  await Promise.all([
    context.runActivity("app.agents", waitForAgents),
    context.runActivity("provider.list", waitForProviders),
  ]);
}

describe("ProviderSnapshotManager public surface", () => {
  test("publishes one model per provider identity and retains the first definition", async () => {
    const first = { provider: "codex", id: "shared", label: "First", isDefault: true };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({
            models: [first, { ...first, label: "Duplicate" }],
            modes: [],
          }),
        }),
        claude: createExtraClient("claude", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({ models: [{ ...first, provider: "claude" }], modes: [] }),
        }),
      },
    });
    try {
      const codex = await manager.getProvider({ provider: "codex", wait: true });
      const claude = await manager.getProvider({ provider: "claude", wait: true });
      expect(codex.models).toEqual([first]);
      expect(claude.models).toEqual([{ ...first, provider: "claude" }]);
    } finally {
      manager.destroy();
    }
  });

  test("normalizes plugin model catalogs at the same publication boundary", async () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    manager.replacePluginProviders([
      {
        id: "catalog-plugin",
        label: "Catalog plugin",
        async connect() {
          let listener: ((event: ProviderEvent) => void) | undefined;
          return {
            version: 1,
            capabilities: [],
            async send(input) {
              if (input.type === "catalog")
                listener?.({
                  type: "catalog",
                  requestId: input.requestId,
                  catalog: {
                    models: [
                      { id: "same", label: "First" },
                      { id: "same", label: "Second" },
                    ],
                    modes: [],
                  },
                });
            },
            onEvent(next) {
              listener = next;
              return () => {
                listener = undefined;
              };
            },
            async close() {},
          };
        },
      },
    ]);
    try {
      const entry = await manager.getProvider({ provider: "catalog-plugin", wait: true });
      expect(entry.models).toHaveLength(1);
      expect(entry.models?.[0]).toMatchObject({ id: "same", label: "First" });
    } finally {
      manager.destroy();
    }
  });

  test("reports a plugin provider whose command is not installed as unavailable", async () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    manager.replacePluginProviders([
      {
        id: "uninstalled-plugin",
        label: "Uninstalled plugin",
        command: ["paseo-test-command-that-is-not-installed"],
        async getCatalogCacheKey({ launch }) {
          if (!launch) throw new Error("requires a daemon-resolved executable");
          return launch.command;
        },
        async status({ launch }) {
          return launch ? { available: true } : { available: false, diagnostic: "Install it" };
        },
        async connect() {
          throw new Error("an uninstalled provider is never connected");
        },
      },
    ]);
    try {
      const entry = await manager.getProvider({
        provider: "uninstalled-plugin",
        cwd: "/tmp/project",
        wait: true,
      });
      expect(entry).toMatchObject({ status: "unavailable" });
      expect(entry.error).toBeUndefined();
    } finally {
      manager.destroy();
    }
  });

  test.skipIf(isPlatform("win32"))(
    "reports a workspace-cached plugin provider as unavailable after its executable is removed",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "paseo-removed-plugin-"));
      const executable = join(directory, "removed-plugin");
      writeFileSync(executable, "#!/bin/sh\necho 1.0.0\n");
      chmodSync(executable, 0o755);
      const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
      manager.replacePluginProviders([
        {
          id: "removed-plugin",
          label: "Removed plugin",
          command: [executable],
          // undefined asks the snapshot manager to cache the catalogue per workspace.
          async getCatalogCacheKey() {
            return undefined;
          },
          async status({ launch }) {
            return launch ? { available: true } : { available: false, diagnostic: "Install it" };
          },
          async connect() {
            let listener: ((event: ProviderEvent) => void) | undefined;
            return {
              version: 1,
              capabilities: [],
              async send(input) {
                if (input.type === "catalog")
                  listener?.({
                    type: "catalog",
                    requestId: input.requestId,
                    catalog: { models: [{ id: "model", label: "Model" }], modes: [] },
                  });
              },
              onEvent(next) {
                listener = next;
                return () => {
                  listener = undefined;
                };
              },
              async close() {},
            };
          },
        },
      ]);
      try {
        const read = () =>
          manager.getProvider({ provider: "removed-plugin", cwd: "/tmp/project", wait: true });
        expect(await read()).toMatchObject({ status: "ready" });

        rmSync(directory, { recursive: true, force: true });

        expect(await read()).toMatchObject({ status: "unavailable" });
      } finally {
        manager.destroy();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("carries a plugin provider icon and docs link in snapshot metadata", () => {
    const iconSvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    const docsUrl = "https://example.com/docs";
    const registration: ProviderRegistration = {
      id: "icon-provider",
      label: "Icon Provider",
      icon: iconSvg,
      docsUrl,
      async connect() {
        throw new Error("not opened by this test");
      },
    };
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });

    try {
      manager.replacePluginProviders([registration]);

      expect(manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry)).toContainEqual(
        expect.objectContaining({ provider: "icon-provider", iconSvg, docsUrl }),
      );
      expect(manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry)).toContainEqual(
        expect.objectContaining({
          provider: "claude",
          docsUrl: "https://paseo.sh/docs/supported-providers/claude-code",
        }),
      );
    } finally {
      manager.destroy();
    }
  });

  test("validates catalog choices while leaving provider options opaque", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({
            models: [
              {
                provider: "codex",
                id: "gpt-5.5",
                aliases: ["gpt-latest"],
                label: "GPT 5.5",
                thinkingOptions: [{ id: "xhigh", label: "Extra high" }],
              },
            ],
            modes: [{ id: "auto-review", label: "Auto review" }],
          }),
        }),
      },
    });

    try {
      await expect(
        manager.validateAgentConfiguration({
          provider: "codex",
          model: "gpt-latest",
          modeId: "auto-review",
          thinkingOptionId: "xhigh",
          providerOptions: {
            sandbox_workspace_write: {
              writable_roots: ["/var/cache/npm"],
              network_access: false,
            },
          },
        }),
      ).resolves.toEqual([]);

      await expect(
        manager.validateAgentConfiguration({
          provider: "codex",
          model: "missing",
          modeId: "missing",
          thinkingOptionId: "missing",
          providerOptions: {
            sandbox_workspace_write: { network_access: "sometimes" },
          },
        }),
      ).resolves.toEqual([
        { path: ["model"], message: "Model 'missing' is not available for provider 'codex'" },
        { path: ["modeId"], message: "Mode 'missing' is not available for provider 'codex'" },
        {
          path: ["thinkingOptionId"],
          message: "Thinking option 'missing' is not available for provider 'codex'",
        },
      ]);
      await expect(
        manager.validateAgentConfiguration({
          provider: "codex",
          model: "gpt-latest",
          modeId: "auto-review",
          thinkingOptionId: "xhigh",
          providerOptions: {
            sandbox_workspace_write: { network_access: "sometimes" },
            arbitrary: true,
          },
        }),
      ).resolves.toEqual([]);
    } finally {
      manager.destroy();
    }
  });

  test("validates workspace-only models against the requested working directory", async () => {
    const cwd = resolveSnapshotCwd("/tmp/workspace-models");
    const model = { provider: "opencode", id: "workspace-model", label: "Workspace model" };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        opencode: createExtraClient("opencode", {
          isAvailable: async () => true,
          fetchCatalog: async (options) => ({
            models: options.scope === "workspace" && options.cwd === cwd ? [model] : [],
            modes: [],
          }),
        }),
      },
    });
    const input = { provider: model.provider, model: model.id };
    const unavailable = [
      {
        path: ["model"],
        message: "Model 'workspace-model' is not available for provider 'opencode'",
      },
    ];

    try {
      await expect(manager.validateAgentConfiguration(input)).resolves.toEqual(unavailable);
      await expect(manager.validateAgentConfiguration({ ...input, cwd })).resolves.toEqual([]);
      await expect(
        manager.validateAgentConfiguration({ ...input, cwd: "/tmp/missing-workspace" }),
      ).resolves.toEqual(unavailable);
    } finally {
      manager.destroy();
    }
  });

  test("accepts a legacy Ultra Code choice on a model with an independent effort catalog", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        claude: createExtraClient("claude", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({ models: getClaudeModels("2.1.284"), modes: [] }),
        }),
      },
    });
    try {
      await expect(
        manager.validateAgentConfiguration({
          provider: "claude",
          model: "claude-opus-4-8",
          thinkingOptionId: "ultracode",
        }),
      ).resolves.toEqual([]);
    } finally {
      manager.destroy();
    }
  });

  test("reports an unavailable Hub agent provider at the authored provider field", async () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      await expect(
        manager.validateAgentConfiguration({ provider: "not-installed" }),
      ).resolves.toEqual([
        { path: ["provider"], message: "Provider 'not-installed' is not configured" },
      ]);
    } finally {
      manager.destroy();
    }
  });

  test("listRegisteredProviderIds includes the built-in providers", () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      const ids = manager.listRegisteredProviderIds();
      expect(ids).toEqual(
        expect.arrayContaining(["claude", "codex", "opencode", "copilot", "pi", "omp"]),
      );
    } finally {
      manager.destroy();
    }
  });

  test("hasProvider reflects the built-in set and providerOverrides additions", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        "zai-claude": { extends: "claude", label: "ZAI", enabled: true },
      },
    });
    try {
      expect(manager.hasProvider("claude")).toBe(true);
      expect(manager.hasProvider("zai-claude")).toBe(true);
      const entries = manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry);
      expect(entries).toContainEqual(
        expect.objectContaining({ provider: "zai-claude", extends: "claude", source: "custom" }),
      );
      expect(entries.find((entry) => entry.provider === "claude")).not.toHaveProperty("extends");
      expect(manager.hasProvider("not-a-provider" as AgentProvider)).toBe(false);
    } finally {
      manager.destroy();
    }
  });

  test("derived plugin providers emit extends and inherit base iconSvg while non-derived entries omit extends", () => {
    const iconSvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    const registration: ProviderRegistration = {
      id: "icon-provider",
      label: "Icon Provider",
      icon: iconSvg,
      async connect() {
        throw new Error("not opened by this test");
      },
    };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        "icon-work": { extends: "icon-provider", label: "Icon Work", enabled: true },
        "custom-acp": {
          extends: "acp",
          label: "Custom ACP",
          command: ["custom-acp", "--acp"],
          enabled: true,
        },
        "missing-base": {
          extends: "missing-plugin",
          label: "Missing Base",
          enabled: true,
        },
      },
    });

    try {
      manager.replacePluginProviders([registration]);
      const entries = manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry);
      const byId = new Map(entries.map((entry) => [entry.provider, entry]));

      expect(byId.get("icon-provider")).toMatchObject({
        provider: "icon-provider",
        iconSvg,
      });
      expect(byId.get("icon-provider")).not.toHaveProperty("extends");

      expect(byId.get("icon-work")).toMatchObject({
        provider: "icon-work",
        extends: "icon-provider",
        iconSvg,
        source: "custom",
      });

      expect(byId.get("custom-acp")).not.toHaveProperty("extends");
      expect(byId.get("missing-base")).not.toHaveProperty("extends");
    } finally {
      manager.destroy();
    }
  });

  test("getProviderLabel returns the override label when provided", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        "qwen-codex": { extends: "codex", label: "Qwen Code", enabled: true },
      },
    });
    try {
      expect(manager.getProviderLabel("qwen-codex")).toBe("Qwen Code");
      expect(manager.getProviderLabel("claude")).toBe("Claude");
    } finally {
      manager.destroy();
    }
  });

  test("getSnapshot returns loading entries for built-in providers before warmup", () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      const snapshot = manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry);
      const claude = snapshot.find((entry) => entry.provider === "claude");
      const codex = snapshot.find((entry) => entry.provider === "codex");
      expect(claude?.status).toBe("loading");
      expect(claude?.label).toBe("Claude");
      expect(claude?.defaultModeId).toBe("auto");
      expect(codex?.defaultModeId).toBe("auto-review");
    } finally {
      manager.destroy();
    }
  });

  test("loading entries already report launch-wrap support, before any discovery", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { "my-codex": { extends: "codex", label: "My Codex" } },
    });
    try {
      const snapshot = manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry);
      const byProvider = (provider: string) =>
        snapshot.find((entry) => entry.provider === provider);
      expect(byProvider("codex")).toMatchObject({ status: "loading", launchWrap: true });
      expect(byProvider("my-codex")).toMatchObject({ status: "loading", launchWrap: true });
      expect(byProvider("claude")).toMatchObject({ status: "loading", launchWrap: true });
    } finally {
      manager.destroy();
    }
  });

  test("providerOverrides with enabled:false marks the provider as unavailable without probing", async () => {
    const isAvailable = vi.fn(async () => true);
    const fetchCatalog = vi.fn(async () => ({
      models: [] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        codex: createExtraClient("codex", { isAvailable, fetchCatalog }),
      },
    });
    try {
      const entries = await manager.listProviders({ cwd: "/tmp/project", wait: true });
      const codex = entries.find((entry) => entry.provider === "codex");
      expect(codex).toMatchObject({ provider: "codex", enabled: false, status: "unavailable" });
      expect(isAvailable).not.toHaveBeenCalled();
      expect(fetchCatalog).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  test("extraClients with isAvailable=false routes to unavailable without fetching", async () => {
    const isAvailable = vi.fn().mockResolvedValue(false);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: { codex: createExtraClient("codex", { isAvailable }) },
    });
    try {
      const entry = await manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      expect(entry.provider).toBe("codex");
      expect(entry.status).toBe("unavailable");
      expect(isAvailable).toHaveBeenCalledTimes(1);
    } finally {
      manager.destroy();
    }
  });

  test("wait:true returns a warm provider without refreshing it", async () => {
    const cwd = "/tmp/project";
    const isAvailable = vi.fn(async () => true);
    const fetchCatalog = vi.fn(async () => ({
      models: [
        {
          provider: "codex",
          id: "gpt-5.4-mini",
          label: "GPT 5.4 Mini",
        },
      ] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", { isAvailable, fetchCatalog }),
      },
    });
    const listener = vi.fn();
    manager.on("change", listener);
    try {
      const [first] = await manager.listProviders({ cwd, providers: ["codex"], wait: true });
      expect(first).toMatchObject({ provider: "codex", status: "ready" });
      expect(isAvailable).toHaveBeenCalledTimes(1);
      expect(fetchCatalog).toHaveBeenCalledTimes(1);

      listener.mockClear();
      const [second] = await manager.listProviders({ cwd, providers: ["codex"], wait: true });

      expect(second).toEqual(first);
      expect(isAvailable).toHaveBeenCalledTimes(1);
      expect(fetchCatalog).toHaveBeenCalledTimes(1);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  test("ready snapshots publish the catalog's capability-aware default mode", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({
            models: [],
            modes: [{ id: "default", label: "Default", description: "Ask before running tools" }],
            defaultModeId: "default",
          }),
        }),
      },
    });

    try {
      const entry = await manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });

      expect(entry).toMatchObject({ status: "ready", defaultModeId: "default" });
    } finally {
      manager.destroy();
    }
  });

  test("explicit refresh re-probes only the requested warm provider", async () => {
    const cwd = "/tmp/project";
    const isAvailableCodex = vi.fn(async () => true);
    const fetchCodexCatalog = vi.fn(async () => ({
      models: [
        {
          provider: "codex",
          id: "gpt-5.4-mini",
          label: "GPT 5.4 Mini",
        },
      ] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const isAvailableClaude = vi.fn(async () => true);
    const fetchClaudeCatalog = vi.fn(async () => ({
      models: [
        {
          provider: "claude",
          id: "claude-opus-4.5",
          label: "Claude Opus 4.5",
        },
      ] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: isAvailableCodex,
          fetchCatalog: fetchCodexCatalog,
        }),
        claude: createExtraClient("claude", {
          isAvailable: isAvailableClaude,
          fetchCatalog: fetchClaudeCatalog,
        }),
      },
    });
    try {
      await manager.listProviders({ cwd, providers: ["codex", "claude"], wait: true });
      await manager.refreshSnapshotForCwd({ cwd, providers: ["codex"] });

      expect(isAvailableCodex).toHaveBeenCalledTimes(2);
      expect(fetchCodexCatalog).toHaveBeenCalledTimes(2);
      expect(isAvailableClaude).toHaveBeenCalledTimes(1);
      expect(fetchClaudeCatalog).toHaveBeenCalledTimes(1);
    } finally {
      manager.destroy();
    }
  });

  test("refreshTimeoutMs option overrides the default and yields a timeout error", async () => {
    // never-resolving isAvailable forces the timeout path
    const isAvailable = vi.fn(waitUntilAborted);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 1,
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: { codex: createExtraClient("codex", { isAvailable }) },
    });
    try {
      const entry = await manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      expect(entry.provider).toBe("codex");
      expect(entry.status).toBe("error");
      expect(entry.error).toMatch(/after 1ms/);
    } finally {
      manager.destroy();
    }
  });

  test("setRefreshTimeoutMs changes the deadline for future refreshes", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 60_000,
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        codex: createExtraClient("codex", { isAvailable: vi.fn(waitUntilAborted) }),
      },
    });
    manager.setRefreshTimeoutMs(1);

    try {
      await expect(
        manager.getProvider({ cwd: "/tmp/project", provider: "codex", wait: true }),
      ).resolves.toMatchObject({
        status: "error",
        error: "Timed out refreshing Codex after 1ms; pending: availability",
      });
    } finally {
      manager.destroy();
    }
  });

  test("defaults provider refreshes to a two-minute deadline", async () => {
    vi.useFakeTimers();
    let recovered = false;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: (signal) => (recovered ? Promise.resolve(true) : waitUntilAborted(signal)),
        }),
      },
    });

    try {
      const entryPromise = manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });

      await vi.advanceTimersByTimeAsync(120_000);

      await expect(entryPromise).resolves.toMatchObject({
        status: "error",
        error: "Timed out refreshing Codex after 120000ms; pending: availability",
      });
      recovered = true;
      await manager.refreshSnapshotForCwd({ cwd: "/tmp/project", providers: ["codex"] });
      const ready = manager.getSnapshot("/tmp/project");
      const transitions: unknown[] = [];
      manager.on("change", (transition) => transitions.push(transition));
      await manager.refreshSnapshotForCwd({ cwd: "/tmp/project", providers: ["codex"] });
      expect(manager.getSnapshot("/tmp/project")).toBe(ready);
      expect(transitions).toEqual([]);
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("one refresh timeout covers availability and catalog discovery", async () => {
    vi.useFakeTimers();
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 100,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: () =>
            new Promise((settle) => {
              setTimeout(() => settle(true), 60);
            }),
          fetchCatalog: () =>
            new Promise((settle) => {
              setTimeout(() => settle({ models: [], modes: [] }), 60);
            }),
        }),
      },
    });

    try {
      const entryPromise = manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });

      await vi.advanceTimersByTimeAsync(120);

      await expect(entryPromise).resolves.toMatchObject({
        provider: "codex",
        status: "error",
        error: "Timed out refreshing Codex after 100ms",
      });
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("timeout names pending catalog activities, aborts them, and waits for cleanup", async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const cleanupState = { cleanedUp: false };
    const fetchCatalog = vi.fn(
      async (_options: FetchCatalogOptions, context?: ProviderRefreshContext) => {
        attempt += 1;
        if (attempt > 1) {
          expect(cleanupState.cleanedUp).toBe(true);
          return { models: [], modes: [] };
        }

        if (!context) throw new Error("missing refresh context");
        await runTestCatalogActivities(context, cleanupState);
        return { models: [], modes: [] };
      },
    );
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 100,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog,
        }),
      },
    });

    try {
      const first = manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      await vi.advanceTimersByTimeAsync(100);
      await expect(first).resolves.toMatchObject({
        status: "error",
        error: "Timed out refreshing Codex after 100ms; pending: provider.list",
      });
      expect(cleanupState.cleanedUp).toBe(true);

      await manager.refreshSnapshotForCwd({ cwd: "/tmp/project", providers: ["codex"] });
      expect(fetchCatalog).toHaveBeenCalledTimes(2);
      expect(
        manager.getSnapshot("/tmp/project").records.find(({ entry }) => entry.provider === "codex")
          ?.entry,
      ).toMatchObject({ provider: "codex", status: "ready" });
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("each provider refresh gets its own timeout", async () => {
    vi.useFakeTimers();
    const neverReturnsCatalog = (_options: FetchCatalogOptions, context?: ProviderRefreshContext) =>
      new Promise<never>((_resolve, reject) => {
        context?.signal.addEventListener("abort", () => reject(context.signal.reason), {
          once: true,
        });
      });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 100,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: neverReturnsCatalog,
        }),
        claude: createExtraClient("claude", {
          isAvailable: async () => true,
          fetchCatalog: neverReturnsCatalog,
        }),
      },
    });

    try {
      const codexPromise = manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      await vi.advanceTimersByTimeAsync(50);

      const claudePromise = manager.getProvider({
        cwd: "/tmp/project",
        provider: "claude",
        wait: true,
      });
      await vi.advanceTimersByTimeAsync(50);

      await expect(codexPromise).resolves.toMatchObject({
        provider: "codex",
        status: "error",
      });
      await expect(
        manager.getProvider({ cwd: "/tmp/project", provider: "claude", wait: false }),
      ).resolves.toMatchObject({ provider: "claude", status: "loading" });

      await vi.advanceTimersByTimeAsync(50);

      await expect(claudePromise).resolves.toMatchObject({
        provider: "claude",
        status: "error",
      });
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("PASEO_PROVIDER_REFRESH_TIMEOUT_MS env var is honored when no option is given", async () => {
    vi.stubEnv("PASEO_PROVIDER_REFRESH_TIMEOUT_MS", "1");
    const isAvailable = vi.fn(waitUntilAborted);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: { codex: createExtraClient("codex", { isAvailable }) },
    });
    try {
      const entry = await manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      expect(entry.status).toBe("error");
      expect(entry.error).toMatch(/after 1ms/);
    } finally {
      manager.destroy();
      vi.unstubAllEnvs();
    }
  });

  test("PASEO_PROVIDER_REFRESH_TIMEOUT_MS env var is ignored when option is provided", async () => {
    vi.stubEnv("PASEO_PROVIDER_REFRESH_TIMEOUT_MS", "1");
    const isAvailable = vi.fn(waitUntilAborted);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: 5,
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: { codex: createExtraClient("codex", { isAvailable }) },
    });
    try {
      const entry = await manager.getProvider({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      expect(entry.status).toBe("error");
      // explicit option (5) wins over env var (1)
      expect(entry.error).toMatch(/after 5ms/);
    } finally {
      manager.destroy();
      vi.unstubAllEnvs();
    }
  });

  test("listProviders returns an entry per registered provider", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const entries = await manager.listProviders({ cwd: "/tmp/project", wait: true });
      const providers = entries.map((entry) => entry.provider).sort();
      expect(providers).toEqual(["claude", "codex", "copilot", "omp", "opencode", "pi"]);
      for (const entry of entries) {
        expect(entry.enabled).toBe(false);
        expect(entry.status).toBe("unavailable");
      }
    } finally {
      manager.destroy();
    }
  });

  test("getProvider throws when the provider is not configured", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { codex: { enabled: false } },
    });
    try {
      await expect(
        manager.getProvider({
          cwd: "/tmp/project",
          provider: "not-a-provider" as AgentProvider,
          wait: true,
        }),
      ).rejects.toThrow(/not configured/);
    } finally {
      manager.destroy();
    }
  });

  test("listModels rejects when the provider is disabled", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { codex: { enabled: false } },
    });
    try {
      await expect(
        manager.listModels({ cwd: "/tmp/project", provider: "codex", wait: true }),
      ).rejects.toThrow(/disabled/);
    } finally {
      manager.destroy();
    }
  });

  test("listModels excludes compatibility-only catalog entries", async () => {
    const client = createExtraClient("codex", {
      isAvailable: async () => true,
      fetchCatalog: async () => ({
        models: [
          { provider: "codex", id: "gpt-5.4", label: "GPT 5.4" },
          {
            provider: "codex",
            id: "gpt-5.4-legacy",
            label: "GPT 5.4 legacy",
            isSelectable: false,
          },
        ],
        modes: [],
      }),
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { codex: client },
    });
    try {
      const models = await manager.listModels({
        cwd: "/tmp/project",
        provider: "codex",
        wait: true,
      });
      expect(models.map((model) => model.id)).toEqual(["gpt-5.4"]);
    } finally {
      manager.destroy();
    }
  });

  test("listModes rejects when the provider is disabled", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { codex: { enabled: false } },
    });
    try {
      await expect(
        manager.listModes({ cwd: "/tmp/project", provider: "codex", wait: true }),
      ).rejects.toThrow(/disabled/);
    } finally {
      manager.destroy();
    }
  });

  test("resolveDefaultModel returns the requested model verbatim when provided", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { codex: { enabled: false } },
    });
    try {
      const id = await manager.resolveDefaultModel({
        provider: "codex",
        requestedModel: "gpt-5.4",
        cwd: "/tmp/project",
      });
      expect(id).toBe("gpt-5.4");
    } finally {
      manager.destroy();
    }
  });

  test("resolveDefaultModel returns undefined when the provider is disabled and no override is given", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { codex: { enabled: false } },
    });
    try {
      const id = await manager.resolveDefaultModel({ provider: "codex", cwd: "/tmp/project" });
      expect(id).toBeUndefined();
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic returns the diagnostic from the injected client and appends snapshot models/status", async () => {
    const getDiagnostic = vi.fn(async () => ({ diagnostic: "codex is ready" }));
    const client = createExtraClient("codex", { getDiagnostic });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { codex: client },
    });
    try {
      const result = await manager.getProviderDiagnostic("codex");
      expect(result.provider).toBe("codex");
      expect(result.diagnostic).toContain("codex is ready");
      expect(result.diagnostic).toContain("Models:");
      expect(result.diagnostic).toContain("Status:");
      expect(getDiagnostic).toHaveBeenCalledTimes(1);
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic gives the client the installation that the Installation row shows", async () => {
    let inspections = 0;
    const client = createExtraClient("codex", {
      installation: {
        async inspect() {
          inspections += 1;
          return { status: "installed", version: `1.0.${inspections}` };
        },
      },
      async getDiagnostic(context) {
        const inspection = await context.inspectInstallation();
        return {
          diagnostic: `codex ${inspection?.status === "installed" ? inspection.version : "?"}`,
        };
      },
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { codex: client },
    });
    try {
      const { diagnostic } = await manager.getProviderDiagnostic("codex");
      expect(diagnostic).toContain("codex 1.0.1");
      // The report refreshed the installation, so the Installation row reads the same answer.
      expect((await manager.installations.inspect("codex"))?.inspection).toEqual({
        status: "installed",
        version: "1.0.1",
      });
      expect(inspections).toBe(1);
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic force-refreshes the snapshot and appends models/status", async () => {
    const catalogModels: AgentModelDefinition[] = [
      { provider: "codex", id: "gpt-5.4-mini", label: "GPT 5.4 Mini" },
    ];
    const catalogModes: AgentMode[] = [{ id: "agent", label: "Agent" }];
    const fetchCatalog = vi.fn(async (_options: FetchCatalogOptions) => ({
      models: catalogModels,
      modes: catalogModes,
    }));
    const client = createExtraClient("codex", {
      isAvailable: async () => true,
      fetchCatalog,
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { codex: client },
    });
    try {
      const result = await manager.getProviderDiagnostic("codex");
      expect(fetchCatalog).toHaveBeenCalledTimes(1);
      expect(fetchCatalog.mock.calls[0]?.[0]).toMatchObject({ scope: "global", force: true });
      expect(result.diagnostic).toContain("Models: 1");
      expect(result.diagnostic).toContain("Status: Ready");
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic falls back to a default message when the client has no getDiagnostic and appends snapshot models/status", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { codex: createExtraClient("codex") },
    });
    try {
      const result = await manager.getProviderDiagnostic("codex");
      expect(result.provider).toBe("codex");
      expect(result.diagnostic).toMatch(/no diagnostic/i);
      expect(result.diagnostic).toContain("Models:");
      expect(result.diagnostic).toContain("Status:");
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic materializes the client and proceeds for an unmaterialized configured provider", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      isDev: true,
      extraClients: {},
    });
    try {
      const result = await manager.getProviderDiagnostic("mock");
      expect(result.provider).toBe("mock");
      expect(result.diagnostic).toContain("Models:");
      expect(result.diagnostic).toContain("Status:");
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic turns provider diagnostic failures into diagnostic text", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({
            models: [{ provider: "codex", id: "gpt-5.4-mini", label: "GPT 5.4 Mini" }],
            modes: [] as AgentMode[],
          }),
          getDiagnostic: async () => {
            throw new Error("diagnostic probe exploded");
          },
        }),
      },
    });
    try {
      const result = await manager.getProviderDiagnostic("codex");
      expect(result.diagnostic).toContain("Error: diagnostic probe exploded");
      expect(result.diagnostic).toContain("Models: 1");
      expect(result.diagnostic).toContain("Status: Ready");
    } finally {
      manager.destroy();
    }
  });

  test("getProviderDiagnostic starts provider diagnostics before waiting for snapshot refresh", async () => {
    vi.useFakeTimers();
    let diagnosticStarted = false;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: TEST_REFRESH_TIMEOUT_MS,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async (_options, context) => {
            await context?.runActivity("model/list", () => waitUntilAborted(context.signal));
            return { models: [], modes: [] };
          },
          getDiagnostic: async () => {
            diagnosticStarted = true;
            return { diagnostic: "codex diagnostics available" };
          },
        }),
      },
    });
    try {
      const diagnosticRequest = manager.getProviderDiagnostic("codex");
      expect(diagnosticStarted).toBe(true);

      const diagnosticOrBlocked = Promise.race([
        diagnosticRequest.then(() => ({ type: "diagnostic" as const })),
        new Promise<{ type: "blocked" }>((finish) => {
          setTimeout(() => finish({ type: "blocked" }), 1);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(diagnosticOrBlocked).resolves.toEqual({ type: "blocked" });

      await vi.advanceTimersByTimeAsync(TEST_REFRESH_TIMEOUT_MS - 1);
      const result = await diagnosticRequest;
      expect(result.diagnostic).toContain("codex diagnostics available");
      expect(result.diagnostic).toContain(
        `Status: Error: Timed out refreshing Codex after ${TEST_REFRESH_TIMEOUT_MS}ms`,
      );
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("getProviderDiagnostic starts snapshot refresh even when provider diagnostics hang", async () => {
    vi.useFakeTimers();
    let diagnosticStarted = false;
    let snapshotStarted = false;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: TEST_REFRESH_TIMEOUT_MS,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async (_options, context) => {
            snapshotStarted = true;
            await context?.runActivity("model/list", () => waitUntilAborted(context.signal));
            return { models: [], modes: [] };
          },
          getDiagnostic: async () => {
            diagnosticStarted = true;
            return new Promise(() => {});
          },
        }),
      },
    });
    try {
      const diagnosticRequest = manager.getProviderDiagnostic("codex");
      await vi.advanceTimersByTimeAsync(0);

      expect(diagnosticStarted).toBe(true);
      expect(snapshotStarted).toBe(true);

      await vi.advanceTimersByTimeAsync(TEST_REFRESH_TIMEOUT_MS);
      const result = await diagnosticRequest;
      expect(result.diagnostic).toContain(
        `Error: Timed out collecting Codex diagnostic after ${TEST_REFRESH_TIMEOUT_MS}ms`,
      );
      expect(result.diagnostic).toContain(
        `Status: Error: Timed out refreshing Codex after ${TEST_REFRESH_TIMEOUT_MS}ms`,
      );
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("getProviderDiagnostic reports provider diagnostic timeout while preserving snapshot details", async () => {
    vi.useFakeTimers();
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      refreshTimeoutMs: TEST_REFRESH_TIMEOUT_MS,
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: async () => true,
          fetchCatalog: async () => ({
            models: [{ provider: "codex", id: "gpt-5.4-mini", label: "GPT 5.4 Mini" }],
            modes: [] as AgentMode[],
          }),
          getDiagnostic: async () => new Promise(() => {}),
        }),
      },
    });
    try {
      const diagnosticRequest = manager.getProviderDiagnostic("codex");
      await vi.advanceTimersByTimeAsync(TEST_REFRESH_TIMEOUT_MS);

      const result = await diagnosticRequest;
      expect(result.diagnostic).toContain(
        `Error: Timed out collecting Codex diagnostic after ${TEST_REFRESH_TIMEOUT_MS}ms`,
      );
      expect(result.diagnostic).toContain("Models: 1");
      expect(result.diagnostic).toContain("Status: Ready");
    } finally {
      manager.destroy();
      vi.useRealTimers();
    }
  });

  test("getProviderDiagnostic reports a stuck catalog refresh inside the diagnostic", async () => {
    await withEnv("PASEO_ENABLE_MOCK_SLOW", "true", async () => {
      vi.useFakeTimers();
      const manager = new ProviderSnapshotManager({
        logger: createTestLogger(),
        isDev: true,
        refreshTimeoutMs: TEST_REFRESH_TIMEOUT_MS,
      });
      try {
        const diagnosticRequest = manager.getProviderDiagnostic("mock-slow");
        await vi.advanceTimersByTimeAsync(TEST_REFRESH_TIMEOUT_MS);

        const result = await diagnosticRequest;
        expect(result.provider).toBe("mock-slow");
        expect(result.diagnostic).toContain("Mock slow provider");
        expect(result.diagnostic).toContain("Models: —");
        expect(result.diagnostic).toContain(
          `Status: Error: Timed out refreshing Mock Slow Provider after ${TEST_REFRESH_TIMEOUT_MS}ms`,
        );
      } finally {
        manager.destroy();
        vi.useRealTimers();
      }
    });
  });

  test("getProviderDiagnostic returns an error diagnostic for an unknown provider", async () => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      await expect(manager.getProviderDiagnostic("unknown-provider" as AgentProvider)).resolves
        .toMatchInlineSnapshot(`
          {
            "diagnostic": "unknown-provider
            Error: Provider unknown-provider is not configured",
            "provider": "unknown-provider",
          }
        `);
    } finally {
      manager.destroy();
    }
  });

  test("getAgentManagerProviderState exposes extraClients verbatim", () => {
    const codexClient = createExtraClient("codex");
    const claudeClient = createExtraClient("claude");
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { opencode: { enabled: false }, copilot: { enabled: false } },
      extraClients: { codex: codexClient, claude: claudeClient },
    });
    try {
      const state = manager.getAgentManagerProviderState();
      expect(state.clients.codex).toBe(codexClient);
      expect(state.clients.claude).toBe(claudeClient);
      expect(state.providerDefinitions.opencode).toMatchObject({ enabled: false });
      expect(state.providerDefinitions.codex).toMatchObject({ enabled: true });
    } finally {
      manager.destroy();
    }
  });

  test("agent creation retries a failed workspace catalogue after the provider recovers", async () => {
    let extensionConflict = true;
    let probes = 0;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        pi: createExtraClient("pi", {
          isAvailable: async () => true,
          async fetchCatalog() {
            probes += 1;
            if (extensionConflict) throw new Error("Duplicate extension tool");
            return { models: [], modes: [] };
          },
        }),
      },
    });
    const input = {
      cwd: "/tmp/project",
      provider: "pi",
      requestedMode: undefined,
      providerOptions: undefined,
      parent: null,
      unattended: false,
    };

    try {
      await expect(manager.resolveCreateConfig(input)).rejects.toThrow("Duplicate extension tool");
      const entries = await manager.listProviders({ cwd: input.cwd, wait: true });
      expect(entries).toContainEqual(
        expect.objectContaining({
          provider: "pi",
          status: "error",
          error: "Duplicate extension tool",
        }),
      );
      expect(probes).toBe(1);

      extensionConflict = false;
      await manager.warmUpSnapshotForCwd({ cwd: input.cwd, providers: [input.provider] });
      expect(probes).toBe(1);

      const recovered = await manager.resolveCreateConfig(input);
      expect(probes).toBe(2);
      await expect(manager.resolveCreateConfig(input)).resolves.toEqual(recovered);
      expect(probes).toBe(2);
    } finally {
      manager.destroy();
    }
  });

  test("resolveCreateConfig reduces a managed parent to provider mode and unattended data", async () => {
    const resolverInputs: ResolveAgentCreateConfigInput[] = [];
    const childModes: AgentMode[] = [
      { id: "child-unattended", label: "Child", isUnattended: true },
    ];
    const parentModes: AgentMode[] = [
      { id: "parent-unattended", label: "Parent", isUnattended: true },
    ];
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        codex: createExtraClient("codex", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            return { models: [] as AgentModelDefinition[], modes: childModes };
          },
          resolveCreateConfig(input) {
            resolverInputs.push(input);
            return {
              modeId: input.parent?.isUnattended ? "child-unattended" : undefined,
              providerOptions: undefined,
            };
          },
        }),
        claude: createExtraClient("claude", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            return { models: [] as AgentModelDefinition[], modes: parentModes };
          },
          isCreateConfigUnattended(input) {
            return input.modeId === "parent-unattended";
          },
        }),
      },
    });
    try {
      const parent: ManagedAgent = {
        ...CLOSED_PARENT,
        id: "parent-agent",
        provider: "claude",
        currentModeId: "parent-unattended",
        availableModes: parentModes,
        config: { provider: "claude", cwd: "/tmp/project" },
      };

      const resolved = await manager.resolveCreateConfig({
        cwd: "/tmp/project",
        provider: "codex",
        requestedMode: undefined,
        providerOptions: undefined,
        parent,
        unattended: false,
      });

      expect(resolved).toEqual({ modeId: "child-unattended", providerOptions: undefined });
      expect(resolverInputs).toEqual([
        {
          provider: "codex",
          requestedMode: undefined,
          providerOptions: undefined,
          parent: {
            provider: "claude",
            modeId: "parent-unattended",
            isUnattended: true,
          },
          unattended: true,
          availableModes: childModes,
        },
      ]);
    } finally {
      manager.destroy();
    }
  });

  test("resolveCreateConfig passes explicit unattended intent to provider policy", async () => {
    const resolverInputs: ResolveAgentCreateConfigInput[] = [];
    const modes: AgentMode[] = [{ id: "worker", label: "Worker", isUnattended: true }];
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        codex: createExtraClient("codex", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            return { models: [] as AgentModelDefinition[], modes };
          },
          resolveCreateConfig(input) {
            resolverInputs.push(input);
            return {
              modeId: input.unattended ? "worker" : undefined,
              providerOptions: undefined,
            };
          },
        }),
      },
    });
    try {
      const resolved = await manager.resolveCreateConfig({
        cwd: "/tmp/project",
        provider: "codex",
        requestedMode: undefined,
        providerOptions: { fast_mode: true },
        parent: null,
        unattended: true,
      });

      expect(resolved).toEqual({ modeId: "worker", providerOptions: undefined });
      expect(resolverInputs).toEqual([
        {
          provider: "codex",
          requestedMode: undefined,
          providerOptions: { fast_mode: true },
          parent: null,
          unattended: true,
          availableModes: modes,
        },
      ]);
    } finally {
      manager.destroy();
    }
  });

  test("treats an OpenCode parent with auto accept as unattended when resolving an explicit child mode", async () => {
    const openCode = new OpenCodeAgentClient(createTestLogger());
    const modes: AgentMode[] = [
      { id: "build", label: "Build" },
      { id: "base", label: "Base" },
      { id: "orchestrator", label: "Orchestrator" },
    ];
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        pi: { enabled: false },
      },
      extraClients: {
        opencode: createExtraClient("opencode", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            return { models: [] as AgentModelDefinition[], modes };
          },
          resolveCreateConfig: openCode.resolveCreateConfig.bind(openCode),
          isCreateConfigUnattended: openCode.isCreateConfigUnattended.bind(openCode),
        }),
      },
    });
    try {
      const parent: ManagedAgent = {
        ...CLOSED_PARENT,
        id: "parent-agent",
        provider: "opencode",
        currentModeId: "orchestrator",
        availableModes: modes,
        config: {
          provider: "opencode",
          cwd: "/tmp/project",
          providerOptions: { auto_accept: true },
        },
      };

      const resolved = await manager.resolveCreateConfig({
        cwd: "/tmp/project",
        provider: "opencode",
        requestedMode: "base",
        providerOptions: undefined,
        parent,
        unattended: false,
      });

      expect(resolved).toEqual({ modeId: "base", providerOptions: { auto_accept: true } });

      // A parent whose Auto Accept comes from the provider's config.json default has no own
      // option; it is classified on its effective options.
      const inheriting = await manager.resolveCreateConfig({
        cwd: "/tmp/project",
        provider: "opencode",
        requestedMode: "base",
        providerOptions: undefined,
        parent: {
          ...parent,
          config: { provider: "opencode", cwd: "/tmp/project" },
          effectiveOptions: { auto_accept: true },
        },
        unattended: false,
      });
      expect(inheriting).toEqual({ modeId: "base", providerOptions: { auto_accept: true } });
    } finally {
      manager.destroy();
    }
  });
});

describe("configured provider icons", () => {
  test("publishes the newest icon and clears it when removed", async () => {
    let finishFirst!: (svg: string) => void;
    const first = new Promise<string>((complete) => {
      finishFirst = complete;
    });
    const provider = { extends: "codex", label: "Custom", icon: "first.svg" };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { custom: provider },
      readProviderIcon: (path) =>
        path === "first.svg" ? first : Promise.resolve('<svg id="second" />'),
    });
    const icon = () =>
      manager.getSnapshot("/tmp/icon-test").records.find(({ entry }) => entry.provider === "custom")
        ?.entry.iconSvg;
    try {
      expect(icon()).toBeUndefined();
      manager.applyMutableProviderConfig(
        { custom: { ...provider, icon: "second.svg" } },
        { replace: true },
      );
      await vi.waitFor(() => expect(icon()).toBe('<svg id="second" />'));
      finishFirst('<svg id="first" />');
      await first;
      await Promise.resolve();
      expect(icon()).toBe('<svg id="second" />');
      manager.applyMutableProviderConfig(
        { custom: { extends: "codex", label: "Custom" } },
        { replace: true },
      );
      expect(icon()).toBeUndefined();
    } finally {
      finishFirst('<svg id="first" />');
      manager.destroy();
    }
  });

  test("reads real SVG icon from disk and retries after fixing an initially missing icon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-icon-test-"));
    const iconFile = join(dir, "custom.svg");
    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>';
    const provider = { extends: "codex", label: "Custom", icon: iconFile };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { custom: provider },
    });
    const icon = () =>
      manager.getSnapshot("/tmp/icon-test").records.find(({ entry }) => entry.provider === "custom")
        ?.entry.iconSvg;
    try {
      expect(icon()).toBeUndefined();
      writeFileSync(iconFile, validSvg, "utf8");
      manager.applyMutableProviderConfig({ custom: provider }, { replace: true });
      await vi.waitFor(() => expect(icon()).toBe(validSvg));
    } finally {
      manager.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ProviderSnapshotManager applyMutableProviderConfig", () => {
  test("adds a derived provider and includes it in subsequent reads", async () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      expect(manager.hasProvider("zai-claude")).toBe(false);

      const state = manager.applyMutableProviderConfig({
        "zai-claude": { extends: "claude", label: "ZAI", enabled: true },
      });

      expect(manager.hasProvider("zai-claude")).toBe(true);
      expect(state.providerDefinitions["zai-claude"]).toMatchObject({ enabled: true });
      expect(manager.listRegisteredProviderIds()).toContain("zai-claude");
      expect(
        manager
          .getSnapshot()
          .records.map(({ entry }) => entry)
          .find((entry) => entry.provider === "zai-claude")?.source,
      ).toBe("custom");
    } finally {
      manager.destroy();
    }
  });

  test("removes startup provider overrides from the live registry", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        "zai-claude": { extends: "claude", label: "ZAI", enabled: true },
      },
    });
    try {
      expect(manager.hasProvider("zai-claude")).toBe(true);

      const state = manager.applyMutableProviderConfig({}, { removeProviders: ["zai-claude"] });

      expect(manager.hasProvider("zai-claude")).toBe(false);
      expect(state.providerDefinitions["zai-claude"]).toBeUndefined();
      expect(
        manager
          .getSnapshot()
          .records.map(({ entry }) => entry)
          .some((entry) => entry.provider === "zai-claude"),
      ).toBe(false);

      manager.applyMutableProviderConfig({ codex: { enabled: false } });
      expect(manager.hasProvider("zai-claude")).toBe(false);
    } finally {
      manager.destroy();
    }
  });

  test("drops disabled built-in providers from clients while preserving providerDefinitions", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: true },
        codex: { enabled: true },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const before = manager.getAgentManagerProviderState();
      expect(before.providerDefinitions.copilot).toMatchObject({ enabled: false });
      expect(before.clients.copilot).toBeUndefined();

      const state = manager.applyMutableProviderConfig({ codex: { enabled: false } });
      expect(state.providerDefinitions.codex).toMatchObject({ enabled: false });
      expect(state.clients.codex).toBeUndefined();
      expect(state.providerDefinitions.copilot).toMatchObject({ enabled: false });
      expect(state.clients.copilot).toBeUndefined();
    } finally {
      manager.destroy();
    }
  });

  test("fires a change event on every primed snapshot cwd after applyMutableProviderConfig", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const listener = vi.fn();
      manager.on("change", listener);

      // Prime two distinct cwd snapshots. resolve() makes the keys platform-
      // native so Windows ("D:\\tmp\\...") matches the assertion below.
      const cwdA = resolve("/tmp/project-a");
      const cwdB = resolve("/tmp/project-b");
      manager.getSnapshot(cwdA);
      manager.getSnapshot(cwdB);

      listener.mockClear();
      manager.applyMutableProviderConfig({
        "zai-claude": { extends: "claude", label: "ZAI", enabled: true },
      });

      const cwds = [...new Set(listener.mock.calls.map((call) => call[0].current.cwd))].sort();
      expect(cwds).toEqual([cwdA, cwdB].sort());
    } finally {
      manager.destroy();
    }
  });

  test("changing one provider preserves other catalogs and clients across directories", async () => {
    const calls = { claude: 0, codex: 0 };
    const clients = Object.fromEntries(
      (["claude", "codex"] as const).map((provider) => [
        provider,
        createExtraClient(provider, {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            calls[provider]++;
            return { models: [], modes: [] };
          },
        }),
      ]),
    );
    const config = {
      claude: { enabled: true },
      codex: { enabled: true, command: ["codex"], env: { TEST_SETTING: "same" } },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
    };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: config,
      runtimeSettings: {
        codex: { command: { mode: "replace", argv: ["codex"] }, env: { TEST_SETTING: "same" } },
      },
      extraClients: clients,
    });
    const cwds = [resolve("/tmp/catalog-a"), resolve("/tmp/catalog-b")];
    try {
      for (const cwd of cwds) await manager.warmUpSnapshotForCwd({ cwd });
      const getCodexEntry = (cwd: string) =>
        manager.getSnapshot(cwd).records.find(({ entry }) => entry.provider === "codex")?.entry;
      const before = cwds.map(getCodexEntry);
      const definition = manager.getAgentManagerProviderState().providerDefinitions.codex;
      manager.applyMutableProviderConfig(
        { ...config, claude: { enabled: true, env: { CLAUDE_RELOAD: "1" } } },
        { replace: true },
      );
      expect(cwds.map(getCodexEntry)).toEqual(before);
      expect(manager.getAgentManagerProviderState().providerDefinitions.codex).toEqual(definition);
      for (const cwd of cwds) await manager.warmUpSnapshotForCwd({ cwd });
      expect(calls).toEqual({ claude: 2, codex: 1 });
      const listener = vi.fn();
      manager.on("change", listener);
      manager.applyMutableProviderConfig(
        { ...config, claude: { env: { CLAUDE_RELOAD: "1" }, enabled: true } },
        { replace: true },
      );
      for (const cwd of cwds) await manager.warmUpSnapshotForCwd({ cwd });
      expect(calls).toEqual({ claude: 2, codex: 1 });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  test("shown models reach the snapshot without rediscovering or trimming the catalog", async () => {
    let fetches = 0;
    const models = [
      {
        provider: "codex",
        id: "gpt-5",
        label: "GPT-5",
        thinkingOptions: [{ id: "high", label: "High" }],
      },
      { provider: "codex", id: "gpt-5-mini", label: "GPT-5 mini" },
      { provider: "codex", id: "o3", label: "o3" },
    ];
    const config = {
      claude: { enabled: false },
      codex: { enabled: true },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
    };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: config,
      extraClients: {
        codex: createExtraClient("codex", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            fetches++;
            return { models, modes: [] };
          },
        }),
      },
    });
    const cwd = resolve("/tmp/catalog-shown-models");
    const getCodexEntry = () =>
      manager.getSnapshot(cwd).records.find(({ entry }) => entry.provider === "codex")?.entry;
    try {
      await manager.warmUpSnapshotForCwd({ cwd });
      const listener = vi.fn();
      manager.on("change", listener);

      manager.applyMutableProviderConfig({ codex: { shownModels: ["o3", "gpt-5"] } });
      await manager.warmUpSnapshotForCwd({ cwd });

      expect(getCodexEntry()?.shownModels).toEqual(["o3", "gpt-5"]);
      expect(getCodexEntry()?.models).toEqual(models);
      expect(listener).toHaveBeenCalledTimes(1);

      manager.applyMutableProviderConfig({ codex: { shownModels: [] } });
      await manager.warmUpSnapshotForCwd({ cwd });

      expect(getCodexEntry()).not.toHaveProperty("shownModels");
      expect(getCodexEntry()?.models).toEqual(models);
      expect(fetches).toBe(1);
    } finally {
      manager.destroy();
    }
  });

  test("reload preserves an unchanged lookup in flight through commit and discarded preparation", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((complete) => {
      finish = complete;
    });
    let calls = 0;
    const config = {
      claude: { enabled: false },
      codex: { enabled: true },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
    };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: config,
      extraClients: {
        codex: createExtraClient("codex", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            calls++;
            await gate;
            return { models: [], modes: [] };
          },
        }),
      },
    });
    const cwd = resolve("/tmp/catalog-pending");
    try {
      const pending = manager.warmUpSnapshotForCwd({ cwd });
      await vi.waitFor(() => expect(calls).toBe(1));
      manager.applyMutableProviderConfig(
        { ...config, claude: { enabled: false, label: "Changed" } },
        { replace: true },
      );
      const staged = manager.prepareMutableProviderConfig(
        { ...config, claude: { enabled: false, label: "Rollback" } },
        { replace: true },
      );
      expect(staged.agentManagerState.providerDefinitions.claude?.enabled).toBe(false);
      finish();
      await pending;
      expect(
        manager
          .getSnapshot(cwd)
          .records.map(({ entry }) => entry)
          .find((e) => e.provider === "codex")?.status,
      ).toBe("ready");
      expect(calls).toBe(1);
    } finally {
      finish();
      manager.destroy();
    }
  });

  test("reload replaces derived clients only when their provider configuration changes", async () => {
    const config = {
      claude: { enabled: true },
      codex: { enabled: true },
      "codex-2": { extends: "codex", label: "Codex 2", enabled: true },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
    };
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: config,
    });
    try {
      const before = manager.getAgentManagerProviderState().clients;
      for (const provider of ["codex", "claude", "codex-2"]) {
        expect(
          await before[provider]!.getCatalogCacheKey?.({ scope: "global", force: false }),
        ).toBe("host");
        expect(
          await before[provider]!.getCatalogCacheKey?.({
            scope: "workspace",
            cwd: resolveSnapshotCwd("/project"),
            force: true,
          }),
        ).toBe("host");
      }
      const unchanged = manager.applyMutableProviderConfig(config, { replace: true }).clients;
      expect(unchanged.codex).toBe(before.codex);
      expect(unchanged["codex-2"]).toBe(before["codex-2"]);
      const changed = manager.applyMutableProviderConfig(
        { ...config, codex: { enabled: true, env: { CODEX_HOME: "/tmp/other-codex-home" } } },
        { replace: true },
      ).clients;
      expect(changed.claude).toBe(before.claude);
      expect(changed.codex).not.toBe(before.codex);
      expect(changed["codex-2"]).not.toBe(before["codex-2"]);
      const { "codex-2": _removedProvider, ...withoutDerived } = config;
      const removed = manager.applyMutableProviderConfig(withoutDerived, { replace: true }).clients;
      expect(removed["codex-2"]).toBeUndefined();
      expect(removed.claude).toBe(before.claude);
    } finally {
      manager.destroy();
    }
  });

  test("preparation leaves installed reads untouched and commit installs all target memberships before notification", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: PUBLICATION_PROVIDERS,
      extraClients: { codex: createExtraClient("codex") },
    });
    try {
      const cwds = ["/tmp/install-a", "/tmp/install-b"];
      const previous = cwds.map((cwd) => manager.getSnapshot(cwd));
      const observations: Array<{ current: ProviderSnapshot; reads: ProviderSnapshot[] }> = [];
      manager.on("change", ({ current }) =>
        observations.push({
          current,
          reads: [manager.getSnapshot(cwds[0]), manager.getSnapshot(cwds[1])],
        }),
      );
      const config = {
        ...PUBLICATION_PROVIDERS,
        codex: { enabled: false },
        claude: { enabled: false, label: "Changed" },
        custom: { extends: "codex", label: "Custom", enabled: false },
      };
      const prepared = manager.prepareMutableProviderConfig(config, { replace: true });
      expect(prepared.agentManagerState.providerDefinitions.custom?.enabled).toBe(false);
      expect(manager.hasProvider("custom")).toBe(false);
      expect(manager.listRegisteredProviderIds()).not.toContain("custom");
      expect(manager.getAgentManagerProviderState().providerDefinitions.codex?.enabled).toBe(true);
      expect(cwds.map((cwd) => manager.getSnapshot(cwd))).toEqual(previous);
      expect(manager.getSnapshot(cwds[0])).toBe(previous[0]);
      expect(observations).toEqual([]);
      expect(() =>
        manager.prepareMutableProviderConfig(
          { custom: { extends: "missing-provider" } },
          { replace: true },
        ),
      ).toThrow();
      expect(manager.getSnapshot(cwds[0])).toBe(previous[0]);
      prepared.commit();
      const committed = cwds.map((cwd) => manager.getSnapshot(cwd));
      expect(observations).toHaveLength(2);
      for (const [index, observation] of observations.entries()) {
        expect(observation.current).toBe(committed[index]);
        expect(observation.reads[0]).toBe(committed[0]);
        expect(observation.reads[1]).toBe(committed[1]);
      }
      expect(manager.hasProvider("custom")).toBe(true);
      expect(
        committed[0]!.records.map(({ entry }) => [entry.provider, entry.status, entry.label]),
      ).toContainEqual(["codex", "unavailable", "Codex"]);
      expect(manager.getProviderLabel("claude")).toBe("Changed");
    } finally {
      manager.destroy();
    }
  });

  test("subscriber failures cannot change discovery results, roll back commits or starve another listener", async () => {
    const logs: string[] = [];
    const logger = pino({ level: "warn" }, { write: (line) => logs.push(line) });
    const manager = new ProviderSnapshotManager({
      logger,
      providerOverrides: PUBLICATION_PROVIDERS,
      extraClients: { codex: createExtraClient("codex", { isAvailable: async () => true }) },
    });
    const transitions: ProviderSnapshot[] = [];
    manager.on("change", () => {
      throw new Error("subscriber failed");
    });
    manager.on("change", ({ current }) => transitions.push(current));
    try {
      await manager.warmUpSnapshotForCwd({ cwd: "/tmp/subscribers" });
      expect(
        manager
          .getSnapshot("/tmp/subscribers")
          .records.find(({ entry }) => entry.provider === "codex")!.entry.status,
      ).toBe("ready");
      manager.applyMutableProviderConfig(
        { ...PUBLICATION_PROVIDERS, codex: { enabled: false } },
        { replace: true },
      );
      expect(manager.getAgentManagerProviderState().providerDefinitions.codex?.enabled).toBe(false);
      const statuses = [];
      for (const { records } of transitions) {
        statuses.push(records.find(({ entry }) => entry.provider === "codex")!.entry.status);
      }
      expect(statuses).toEqual(["ready", "unavailable"]);
      expect(logs.map((line) => JSON.parse(line))).toMatchObject([
        { msg: "Provider snapshot subscriber failed", err: { message: "subscriber failed" } },
        { msg: "Provider snapshot subscriber failed", err: { message: "subscriber failed" } },
      ]);
    } finally {
      manager.destroy();
    }
  });
});

describe("ProviderSnapshotManager lifecycle", () => {
  test("owns every materialized client generation until daemon shutdown", async () => {
    const providerConfig = (generation: string) => ({
      claude: { enabled: false },
      codex: { enabled: true, env: { CODEX_GEN: generation } },
      copilot: { enabled: false },
      omp: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: providerConfig("Initial"),
    });
    const shutdowns: Array<ReturnType<typeof vi.fn>> = [];
    const trackShutdown = (client: AgentClient | undefined): AgentClient => {
      if (!client) throw new Error("Expected materialized Codex client");
      const shutdown = vi.fn(async () => undefined);
      client.shutdown = shutdown;
      shutdowns.push(shutdown);
      return client;
    };

    const initialClient = trackShutdown(manager.getAgentManagerProviderState().clients.codex);
    const published = manager.prepareMutableProviderConfig(providerConfig("Published"), {
      replace: true,
    });
    const publishedClient = trackShutdown(published.agentManagerState.clients.codex);
    published.commit();

    const rolledBack = manager.prepareMutableProviderConfig(providerConfig("Rolled back"), {
      replace: true,
    });
    trackShutdown(rolledBack.agentManagerState.clients.codex);

    expect(manager.getAgentManagerProviderState().clients.codex).toBe(publishedClient);

    const newest = manager.prepareMutableProviderConfig(providerConfig("Newest"), {
      replace: true,
    });
    const newestClient = trackShutdown(newest.agentManagerState.clients.codex);
    newest.commit();

    expect(initialClient).not.toBe(publishedClient);
    expect(manager.getAgentManagerProviderState().clients.codex).toBe(newestClient);
    for (const shutdown of shutdowns) expect(shutdown).not.toHaveBeenCalled();

    await manager.shutdown();

    for (const shutdown of shutdowns) expect(shutdown).toHaveBeenCalledTimes(1);
    manager.destroy();
  });

  test("on/off attaches and detaches change listeners", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const listener = vi.fn();
      manager.on("change", listener);
      manager.getSnapshot("/tmp/project");
      manager.applyMutableProviderConfig({ claude: { enabled: false, label: "Changed" } });
      const firstCallCount = listener.mock.calls.length;
      expect(firstCallCount).toBe(1);

      manager.off("change", listener);
      manager.applyMutableProviderConfig({ claude: { enabled: false, label: "Changed again" } });
      expect(listener.mock.calls.length).toBe(firstCallCount);
    } finally {
      manager.destroy();
    }
  });

  test("destroy clears snapshots and prevents further change emissions", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    const listener = vi.fn();
    manager.on("change", listener);
    manager.getSnapshot("/tmp/project");
    manager.destroy();

    listener.mockClear();
    manager.applyMutableProviderConfig({});
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("ProviderSnapshotManager cwd routing", () => {
  test("deduplicates cold global catalogue discovery across concurrent workspace reads", async () => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolvePending) => {
      release = resolvePending;
    });
    const discoveryStarted = new Promise<void>((resolveStarted) => {
      started = resolveStarted;
    });
    const requests: FetchCatalogOptions[] = [];
    let availabilityProbes = 0;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          async getCatalogCacheKey() {
            return "host";
          },
          async isAvailable() {
            availabilityProbes++;
            return true;
          },
          async fetchCatalog(options) {
            requests.push(options);
            started();
            await pending;
            return {
              models: [{ provider: "codex", id: "gpt-6-astra", label: "GPT-6 Astra" }],
              modes: [],
            };
          },
        }),
      },
    });
    try {
      const reads = Promise.all(
        [
          undefined,
          resolveSnapshotCwd("/tmp/concurrent-a"),
          resolveSnapshotCwd("/tmp/concurrent-b"),
        ].map((cwd) => manager.getProvider({ provider: "codex", cwd, wait: true })),
      );
      await discoveryStarted;
      expect(requests).toEqual([{ scope: "global", force: false }]);
      release();
      const entries = await reads;
      expect(entries.map((entry) => entry.models?.[0]?.id)).toEqual([
        "gpt-6-astra",
        "gpt-6-astra",
        "gpt-6-astra",
      ]);
      expect(requests).toHaveLength(1);
      expect(availabilityProbes).toBe(1);
    } finally {
      release();
      await manager.shutdown();
      manager.destroy();
    }
  });

  test.each(["codex", "custom-codex"])(
    "shares %s discovery and refresh recovery across snapshot directories",
    async (provider) => {
      const requests: FetchCatalogOptions[] = [];
      let available = false;
      const manager = new ProviderSnapshotManager({
        logger: createTestLogger(),
        providerOverrides: {
          "custom-codex": { extends: "codex", label: "Custom Codex", enabled: true },
        },
        extraClients: {
          [provider]: createExtraClient(provider, {
            async getCatalogCacheKey() {
              return "host";
            },
            async isAvailable() {
              return available;
            },
            async fetchCatalog(options) {
              requests.push(options);
              return {
                models: [{ provider, id: "gpt-6-astra", label: "GPT-6 Astra" }],
                modes: [],
              };
            },
          }),
        },
      });
      try {
        expect(await manager.getProvider({ provider, wait: true })).toMatchObject({
          status: "unavailable",
        });
        available = true;
        await manager.refreshSnapshotForCwd({
          cwd: resolveSnapshotCwd("/tmp/model-memory-a"),
          providers: [provider],
        });
        expect(await manager.getProvider({ provider, wait: true })).toMatchObject({
          status: "ready",
        });
        await Promise.all([
          manager.getProvider({
            provider,
            cwd: resolveSnapshotCwd("/tmp/model-memory-a"),
            wait: true,
          }),
          manager.getProvider({
            provider,
            cwd: resolveSnapshotCwd("/tmp/model-memory-b"),
            wait: true,
          }),
        ]);
        expect(requests).toEqual([
          { scope: "workspace", cwd: resolveSnapshotCwd("/tmp/model-memory-a"), force: true },
        ]);
      } finally {
        await manager.shutdown();
        manager.destroy();
      }
    },
  );

  test("settings refresh passes the semantic global scope to providers", async () => {
    const fetchCatalog = vi.fn(async (_options: FetchCatalogOptions) => ({
      models: [] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", {
          isAvailable: vi.fn(async () => true),
          fetchCatalog,
        }),
      },
    });
    try {
      await manager.refreshSettingsSnapshot({ providers: ["codex"] });

      expect(fetchCatalog.mock.calls[0]?.[0]).toMatchObject({ scope: "global", force: true });
    } finally {
      manager.destroy();
    }
  });

  test("global snapshot does not satisfy an explicit home workspace read", async () => {
    const fetchCatalog = vi.fn(async (_options: FetchCatalogOptions) => ({
      models: [] as AgentModelDefinition[],
      modes: [] as AgentMode[],
    }));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        pi: createExtraClient("pi", {
          isAvailable: vi.fn(async () => true),
          fetchCatalog,
        }),
      },
    });
    try {
      await manager.refreshSettingsSnapshot({ providers: ["pi"] });
      await manager.listProviders({ cwd: homedir(), providers: ["pi"], wait: true });

      expect(fetchCatalog.mock.calls.map((call) => call[0])).toEqual([
        expect.objectContaining({ scope: "global", force: true }),
        expect.objectContaining({
          scope: "workspace",
          cwd: resolveSnapshotCwd(homedir()),
          force: false,
        }),
      ]);
    } finally {
      manager.destroy();
    }
  });

  test("different cwd keys produce independent snapshots", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const a = manager
        .getSnapshot(resolveSnapshotCwd("/tmp/project-a"))
        .records.map(({ entry }) => entry);
      const b = manager
        .getSnapshot(resolveSnapshotCwd("/tmp/project-b"))
        .records.map(({ entry }) => entry);
      expect(a).not.toBe(b);
      expect(a.map((entry) => entry.provider).sort()).toEqual(
        b.map((entry) => entry.provider).sort(),
      );
    } finally {
      manager.destroy();
    }
  });

  test("getSnapshot called with no cwd resolves to the global snapshot key", () => {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    try {
      const listener = vi.fn();
      manager.on("change", listener);
      manager.getSnapshot();
      manager.applyMutableProviderConfig({ claude: { enabled: false, label: "Changed" } });
      const cwds = listener.mock.calls.map((call) => call[0].current.cwd);
      expect(cwds).toContain(GLOBAL_PROVIDER_SNAPSHOT_KEY);
    } finally {
      manager.destroy();
    }
  });

  test.each([
    { sharing: "shared", expectedCwds: [resolveSnapshotCwd("/tmp/plugin-a")] },
    {
      sharing: "distinct",
      expectedCwds: [
        undefined,
        resolveSnapshotCwd("/tmp/plugin-a"),
        resolveSnapshotCwd("/tmp/plugin-b"),
      ],
    },
    {
      sharing: "absent",
      expectedCwds: [
        undefined,
        resolveSnapshotCwd("/tmp/plugin-a"),
        resolveSnapshotCwd("/tmp/plugin-b"),
      ],
    },
  ])(
    "uses the plugin's provider-owned catalogue key: $sharing",
    async ({ sharing, expectedCwds }) => {
      let listener: ((event: ProviderEvent) => void) | null = null;
      const cwds: Array<string | undefined> = [];
      const registration: ProviderRegistration = {
        id: "scoped-plugin",
        label: "Scoped plugin",
        getCatalogCacheKey:
          sharing === "absent"
            ? undefined
            : async (options) =>
                sharing === "shared"
                  ? "host"
                  : JSON.stringify(options.scope === "workspace" ? options.cwd : null),
        async connect() {
          return {
            version: 1,
            capabilities: [],
            async send(input) {
              if (input.type !== "catalog") return;
              cwds.push(input.cwd);
              listener?.({
                type: "catalog",
                requestId: input.requestId,
                catalog: {
                  models: [{ id: input.cwd ?? "global-model", label: "Model" }],
                  modes: [],
                },
              });
            },
            onEvent(next) {
              listener = next;
              return () => {
                listener = null;
              };
            },
            async close() {},
          };
        },
      };
      const manager = new ProviderSnapshotManager({
        logger: createTestLogger(),
        providerOverrides: {
          codex: { enabled: false },
          claude: { enabled: false },
          copilot: { enabled: false },
          opencode: { enabled: false },
          pi: { enabled: false },
        },
      });
      try {
        // Register after workspace views exist, as happens when reloading a plugin.
        for (const cwd of [
          resolveSnapshotCwd("/tmp/plugin-a"),
          resolveSnapshotCwd("/tmp/plugin-b"),
          undefined,
        ]) {
          await manager.listProviders({ cwd, wait: true });
        }
        const published: ProviderSnapshot[] = [];
        manager.on("change", ({ current }) => published.push(current));
        manager.replacePluginProviders([registration]);
        for (const cwd of [
          undefined,
          resolveSnapshotCwd("/tmp/plugin-a"),
          resolveSnapshotCwd("/tmp/plugin-b"),
        ]) {
          const entry = await manager.getProvider({ provider: registration.id, cwd, wait: true });
          expect(entry.status).toBe("ready");
          expect(entry.models?.[0]?.id).toBe(
            sharing === "shared" ? resolveSnapshotCwd("/tmp/plugin-a") : (cwd ?? "global-model"),
          );
        }
        expect(cwds).toEqual(expect.arrayContaining(expectedCwds));
        expect(cwds).toHaveLength(expectedCwds.length);
        for (const snapshot of published) {
          expect(snapshot.records).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                entry: expect.objectContaining({ provider: registration.id }),
              }),
            ]),
          );
        }
        expect(new Set(published.map((snapshot) => snapshot.cwd))).toEqual(
          new Set([
            GLOBAL_PROVIDER_SNAPSHOT_KEY,
            resolveSnapshotCwd("/tmp/plugin-a"),
            resolveSnapshotCwd("/tmp/plugin-b"),
          ]),
        );
        const lastFetchedAt = manager
          .getSnapshot(resolveSnapshotCwd("/tmp/plugin-a"))
          .records.find(({ entry }) => entry.provider === registration.id)!.entry.fetchedAt!;
        await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(lastFetchedAt)));
        published.length = 0;
        await manager.refreshSnapshotForCwd({
          cwd: resolveSnapshotCwd("/tmp/plugin-a"),
          providers: [registration.id],
        });
        const affectedCwds =
          sharing === "shared"
            ? [
                GLOBAL_PROVIDER_SNAPSHOT_KEY,
                resolveSnapshotCwd("/tmp/plugin-a"),
                resolveSnapshotCwd("/tmp/plugin-b"),
              ]
            : [resolveSnapshotCwd("/tmp/plugin-a")];
        expect(new Set(published.map((snapshot) => snapshot.cwd))).toEqual(new Set(affectedCwds));
        expect(published).toHaveLength(affectedCwds.length);
      } finally {
        await manager.shutdown();
        manager.destroy();
      }
    },
  );

  test("registers and unregisters plugin providers without rebuilding built-in clients", async () => {
    let listener: ((event: ProviderEvent) => void) | null = null;
    const registration: ProviderRegistration = {
      id: "plugin-provider",
      label: "Plugin provider",
      async connect() {
        return {
          version: 1,
          capabilities: [],
          async send(input) {
            if (input.type !== "catalog") return;
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: { models: [{ id: "plugin-model", label: "Plugin model" }], modes: [] },
            });
          },
          onEvent(nextListener) {
            listener = nextListener;
            return () => {
              if (listener === nextListener) listener = null;
            };
          },
          async close() {},
        };
      },
    };
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      const state = manager.replacePluginProviders([registration]);
      expect(state.clients[registration.id]?.provider).toBe(registration.id);
      await expect(
        manager.getProvider({ provider: registration.id, wait: true }),
      ).resolves.toMatchObject({
        provider: registration.id,
        source: "custom",
        status: "ready",
        models: [{ provider: registration.id, id: "plugin-model" }],
      });

      const withoutPlugin = manager.replacePluginProviders([]);
      expect(manager.hasProvider(registration.id)).toBe(false);
      expect(withoutPlugin.clients[registration.id]).toBeUndefined();
      expect(withoutPlugin.retiredProviders).toEqual([registration.id]);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("resolveSnapshotCwd normalizes pure drive letters to append backslash on Windows", () => {
    const resolved = resolveSnapshotCwd("C:");
    if (process.platform === "win32") {
      expect(resolved).toBe("C:\\");
    } else {
      expect(resolved).toBeDefined();
    }
  });
});

describe("provider-owned catalogue identity", () => {
  const disabledProviders = {
    codex: { enabled: false },
    claude: { enabled: false },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
  };

  test("shares effective runtime/configuration keys, preserves targets, and isolates provider identities", async () => {
    const identities = new Map([
      [resolveSnapshotCwd("/a"), "runtime-1/config-1"],
      [resolveSnapshotCwd("/b"), "runtime-1/config-1"],
      [resolveSnapshotCwd("/c"), "runtime-2/config-1"],
    ]);
    const probes: Array<{ provider: string; options: FetchCatalogOptions | undefined }> = [];
    const discoveries: Array<{ provider: string; options: FetchCatalogOptions }> = [];
    const client = (provider: string) =>
      createExtraClient(provider, {
        async getCatalogCacheKey(options) {
          return options.scope === "workspace" ? identities.get(options.cwd) : undefined;
        },
        async isAvailable(_signal, options) {
          probes.push({ provider, options });
          return true;
        },
        async fetchCatalog(options) {
          discoveries.push({ provider, options });
          return {
            models: [{ provider, id: `${provider}-${discoveries.length}`, label: "Model" }],
            modes: [],
          };
        },
      });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        ...disabledProviders,
        first: { extends: "codex", label: "First", enabled: true },
        second: { extends: "codex", label: "Second", enabled: true },
      },
      extraClients: { first: client("first"), second: client("second") },
    });
    try {
      const read = (cwd: string, provider = "first") =>
        manager.getProvider({ provider, cwd, wait: true });
      const [a, b, c] = await Promise.all([
        read(resolveSnapshotCwd("/a")),
        read(resolveSnapshotCwd("/b")),
        read(resolveSnapshotCwd("/c")),
      ]);
      expect(a.models).toEqual(b.models);
      expect(c.models).not.toEqual(a.models);
      expect(discoveries).toHaveLength(2);
      expect(probes).toEqual(discoveries);
      expect(discoveries.map(({ options }) => options)).toEqual([
        { scope: "workspace", cwd: resolveSnapshotCwd("/a"), force: false },
        { scope: "workspace", cwd: resolveSnapshotCwd("/c"), force: false },
      ]);
      await read(resolveSnapshotCwd("/a"), "second");
      expect(discoveries).toHaveLength(3);
      identities.set(resolveSnapshotCwd("/b"), "runtime-2/config-1");
      expect((await read(resolveSnapshotCwd("/b"))).models).toEqual(c.models);
      expect(discoveries).toHaveLength(3);
      identities.set(resolveSnapshotCwd("/a"), "runtime-1/config-2");
      expect((await read(resolveSnapshotCwd("/a"))).models).not.toEqual(a.models);
      expect(discoveries).toHaveLength(4);
      await manager.refreshSnapshotForCwd({ cwd: resolveSnapshotCwd("/b"), providers: ["first"] });
      expect(discoveries).toHaveLength(5);
      expect(discoveries[4]?.options).toEqual({
        scope: "workspace",
        cwd: resolveSnapshotCwd("/b"),
        force: true,
      });
      expect((await read(resolveSnapshotCwd("/c"))).models).toEqual(
        (await read(resolveSnapshotCwd("/b"))).models,
      );
      expect(discoveries).toHaveLength(5);
      expect(probes).toEqual(discoveries);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("a refresh supersedes an older in-flight result for the same provider key", async () => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((finish) => {
      release = finish;
    });
    const began = new Promise<void>((finish) => {
      started = finish;
    });
    let calls = 0;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { ...disabledProviders, codex: { enabled: true } },
      extraClients: {
        codex: createExtraClient("codex", {
          async getCatalogCacheKey() {
            return "runtime/config";
          },
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            const call = ++calls;
            if (call === 1) {
              started();
              await pending;
            }
            return {
              models: [{ provider: "codex", id: `model-${call}`, label: "Model" }],
              modes: [],
            };
          },
        }),
      },
    });
    try {
      const first = manager.getProvider({
        provider: "codex",
        cwd: resolveSnapshotCwd("/a"),
        wait: true,
      });
      await began;
      await manager.refreshSnapshotForCwd({ cwd: resolveSnapshotCwd("/b"), providers: ["codex"] });
      release();
      await first;
      for (const cwd of [resolveSnapshotCwd("/a"), resolveSnapshotCwd("/b")]) {
        expect(
          (await manager.getProvider({ provider: "codex", cwd, wait: true })).models?.[0]?.id,
        ).toBe("model-2");
      }
      expect(calls).toBe(2);
    } finally {
      release();
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("key lookup failure detaches a view from its previous shared catalogue", async () => {
    let broken = false;
    let calls = 0;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { ...disabledProviders, codex: { enabled: true } },
      extraClients: {
        codex: createExtraClient("codex", {
          async getCatalogCacheKey(options) {
            if (broken && options.scope === "workspace" && options.cwd === resolveSnapshotCwd("/a"))
              throw new Error("configuration unreadable");
            return "runtime/config";
          },
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            calls++;
            return {
              models: [{ provider: "codex", id: `model-${calls}`, label: "Model" }],
              modes: [],
            };
          },
        }),
      },
    });
    try {
      for (const cwd of [resolveSnapshotCwd("/a"), resolveSnapshotCwd("/b")])
        await manager.getProvider({ provider: "codex", cwd, wait: true });
      broken = true;
      expect(
        await manager.getProvider({ provider: "codex", cwd: resolveSnapshotCwd("/a"), wait: true }),
      ).toMatchObject({ status: "error", error: "configuration unreadable" });
      const published: string[] = [];
      manager.on("change", ({ current }) => published.push(current.cwd));
      await manager.refreshSnapshotForCwd({ cwd: resolveSnapshotCwd("/b"), providers: ["codex"] });
      expect(published).toEqual([resolveSnapshotCwd("/b")]);
      expect(calls).toBe(2);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });
});

test("late key resolution cannot restore an old identity and concurrent readers wait for discovery", async () => {
  let releaseKey!: () => void;
  let releaseCatalog!: () => void;
  let catalogStarted!: () => void;
  const keyPending = new Promise<void>((finish) => {
    releaseKey = finish;
  });
  const catalogPending = new Promise<void>((finish) => {
    releaseCatalog = finish;
  });
  const began = new Promise<void>((finish) => {
    catalogStarted = finish;
  });
  let keyCalls = 0;
  let probes = 0;
  const targets: FetchCatalogOptions[] = [];
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        async getCatalogCacheKey() {
          if (++keyCalls === 1) {
            await keyPending;
            return "old-runtime";
          }
          return "current-runtime";
        },
        async isAvailable() {
          probes++;
          return true;
        },
        async fetchCatalog(options) {
          targets.push(options);
          catalogStarted();
          await catalogPending;
          return { models: [{ provider: "codex", id: "current", label: "Current" }], modes: [] };
        },
      }),
    },
  });
  try {
    const first = manager.getProvider({
      provider: "codex",
      cwd: resolveSnapshotCwd("/project"),
      wait: true,
    });
    const second = manager.getProvider({
      provider: "codex",
      cwd: resolveSnapshotCwd("/project"),
      wait: true,
    });
    await began;
    const third = manager.getProvider({
      provider: "codex",
      cwd: resolveSnapshotCwd("/project"),
      wait: true,
    });
    releaseKey();
    releaseCatalog();
    const results = await Promise.all([first, second, third]);
    expect(results.map((result) => result.models?.[0]?.id)).toEqual([
      "current",
      "current",
      "current",
    ]);
    expect(targets).toEqual([
      { scope: "workspace", cwd: resolveSnapshotCwd("/project"), force: false },
    ]);
    expect(probes).toBe(1);
  } finally {
    releaseKey();
    releaseCatalog();
    await manager.shutdown();
    manager.destroy();
  }
});

test("settings refresh starts independent workspace discoveries together and shares equivalent catalogues", async () => {
  let release!: () => void;
  const pending = new Promise<void>((finish) => {
    release = finish;
  });
  let refreshing = false;
  const started: string[] = [];
  let sharedFetches = 0;
  const cwds = createWorkspaceDirectories(2, "refresh");
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      pi: createExtraClient("pi", {
        async isAvailable() {
          return true;
        },
        async fetchCatalog(options) {
          if (refreshing && options.scope === "workspace") {
            started.push(options.cwd);
            await pending;
          }
          return { models: [], modes: [] };
        },
      }),
      codex: createExtraClient("codex", {
        async isAvailable() {
          return true;
        },
        async fetchCatalog() {
          sharedFetches++;
          return { models: [], modes: [] };
        },
      }),
    },
  });
  let refresh: Promise<void> | undefined;
  try {
    await Promise.all(
      cwds.map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi", "codex"] })),
    );
    expect(sharedFetches).toBe(1);
    refreshing = true;
    refresh = manager.refreshSettingsSnapshot({ providers: ["pi", "codex"] });
    await expect.poll(() => [...started].sort()).toEqual([...cwds].sort());
    expect(sharedFetches).toBe(2);
    release();
    await refresh;
  } finally {
    release();
    await refresh;
    await manager.shutdown();
    manager.destroy();
  }
});

test("bounds each provider across workspaces without blocking another provider", async () => {
  let release!: () => void;
  const pending = new Promise<void>((finish) => {
    release = finish;
  });
  let refreshing = false;
  let peerFetches = 0;
  let active = 0;
  let peak = 0;
  const started = new Set<string>();
  const updated = new Set<string>();
  const cwds = createWorkspaceDirectories(16, "bounded");
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        async isAvailable() {
          return true;
        },
        async fetchCatalog() {
          peerFetches++;
          return { models: [], modes: [] };
        },
      }),
      pi: createExtraClient("pi", {
        async isAvailable(_signal, options) {
          if (refreshing && options?.scope === "workspace") {
            started.add(options.cwd);
            peak = Math.max(peak, ++active);
            await pending;
            active--;
          }
          return true;
        },
        async fetchCatalog() {
          return {
            models: [{ provider: "pi", id: refreshing ? "new" : "old", label: "Model" }],
            modes: [],
          };
        },
      }),
    },
  });
  const requests: Promise<void>[] = [];
  try {
    await Promise.all(cwds.map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi"] })));
    manager.on("change", ({ current }) => {
      if (
        current.records.find((record) => record.entry.provider === "pi")?.entry.models?.[0]?.id ===
        "new"
      ) {
        updated.add(current.cwd);
      }
    });
    refreshing = true;
    requests.push(manager.refreshSettingsSnapshot({ providers: ["pi"] }));
    await expect.poll(() => started.size).toBeGreaterThanOrEqual(4);
    requests.push(manager.warmUpSnapshotForCwd({ cwd: "/concurrent-read", providers: ["pi"] }));
    expect(peak).toBe(4);
    requests.push(
      manager.warmUpSnapshotForCwd({ cwd: "/independent-provider", providers: ["codex"] }),
    );
    await expect.poll(() => peerFetches).toBe(1);
    release();
    await Promise.all(requests);
    expect(started.size).toBe(cwds.length + 1);
    expect(peak).toBe(4);
    // Other sessions receive refreshed views without initiating a scoped read.
    expect(cwds.every((cwd) => updated.has(cwd))).toBe(true);
  } finally {
    release();
    await Promise.all(requests);
    await manager.shutdown();
    manager.destroy();
  }
});

describe("workspace targets whose directory is gone", () => {
  function createWorkspaceProbeManager(
    statWorkspaceDirectory: (cwd: string) => Promise<unknown> = stat,
  ) {
    const probes: string[] = [];
    let release!: () => void;
    const missingDirectoryHold = new Promise<void>((finish) => {
      release = finish;
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      statWorkspaceDirectory,
      extraClients: {
        pi: createExtraClient("pi", {
          async isAvailable(_signal, options) {
            if (options?.scope !== "workspace") return true;
            probes.push(options.cwd);
            // A provider launched in a missing directory only ever runs into its ready timeout.
            if (!existsSync(options.cwd)) await missingDirectoryHold;
            return true;
          },
          async fetchCatalog() {
            return { models: [{ provider: "pi", id: "pi-1", label: "pi-1" }], modes: [] };
          },
        }),
        // A second provider whose refresh prunes targets while a pi read is still waiting.
        claude: createExtraClient("claude", {
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            return { models: [], modes: [] };
          },
        }),
      },
    });
    return { manager, probes, release };
  }

  test("a settings refresh neither probes them nor keeps them registered", async () => {
    const [live, removed] = createWorkspaceDirectories(2, "stale-targets");
    const { manager, probes, release } = createWorkspaceProbeManager();
    try {
      await Promise.all(
        [live, removed].map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi"] })),
      );
      rmSync(removed, { recursive: true });
      probes.length = 0;
      // This test counts probes; letting them finish keeps a failing run from waiting on a timeout.
      release();

      await manager.refreshSettingsSnapshot({ providers: ["pi"] });
      expect(probes).toEqual([live]);

      // The removed target was forgotten, so it stays quiet even if the directory returns.
      mkdirSync(removed);
      probes.length = 0;
      await manager.refreshSettingsSnapshot({ providers: ["pi"] });
      expect(probes).toEqual([live]);
    } finally {
      release();
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("an agent's provider check for a fresh workspace does not queue behind them", async () => {
    const [fresh, ...stale] = createWorkspaceDirectories(9, "stale-queue");
    const { manager, probes, release } = createWorkspaceProbeManager();
    let refresh: Promise<void> | undefined;
    try {
      await Promise.all(
        stale.map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi"] })),
      );
      for (const cwd of stale) rmSync(cwd, { recursive: true });
      probes.length = 0;
      refresh = manager.refreshSettingsSnapshot({ providers: ["pi"] });
      // Let any stale probes take the provider's discovery slots before the agent asks.
      await new Promise((finish) => setImmediate(finish));

      let status: string | undefined;
      void manager
        .getProvider({ provider: "pi", cwd: fresh, wait: true })
        .then((entry) => (status = entry.status));
      await expect.poll(() => status).toBe("ready");
      expect(probes.filter((cwd) => stale.includes(cwd))).toEqual([]);
    } finally {
      release();
      await refresh;
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("a read waiting on one of them still gets its own probe's result", async () => {
    const [missing] = createWorkspaceDirectories(1, "stale-reader");
    rmSync(missing, { recursive: true });
    const { manager, probes, release } = createWorkspaceProbeManager();
    try {
      const read = manager.getProvider({ provider: "pi", cwd: missing, wait: true });
      await expect.poll(() => probes).toEqual([missing]);

      // Refreshing another provider prunes every missing target, but leaves pi's load running.
      await manager.refreshSettingsSnapshot({ providers: ["claude"] });
      release();

      expect((await read).status).toBe("ready");
      expect(probes).toEqual([missing]);
    } finally {
      release();
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("a directory check that never answers doesn't hold up the refresh", async () => {
    const [live, stalled] = createWorkspaceDirectories(2, "stalled-mount");
    let stalledChecks = 0;
    const { manager, probes, release } = createWorkspaceProbeManager(async (cwd: string) => {
      if (cwd !== stalled) return stat(cwd);
      stalledChecks++;
      return new Promise(() => {});
    });
    release();
    try {
      await Promise.all(
        [live, stalled].map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi"] })),
      );
      probes.length = 0;

      await manager.refreshSettingsSnapshot({ providers: ["pi"] });
      await manager.refreshSettingsSnapshot({ providers: ["pi"] });

      // Treated as present, so its target stays and is refreshed like the live one.
      expect(probes.toSorted()).toEqual([live, live, stalled, stalled].toSorted());
      // The second refresh reuses the stalled check instead of stacking another blocked stat.
      expect(stalledChecks).toBe(1);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });
});

test.each(["configuration", "shutdown", "destroy"])(
  "discards queued discovery after %s",
  async (action) => {
    let release!: () => void;
    const pending = new Promise<void>((finish) => {
      release = finish;
    });
    const calls: string[] = [];
    let keys = 0;
    const cwds = Array.from({ length: 5 }, (_, index) => resolveSnapshotCwd(`/queued-${index}`));
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { ...PUBLICATION_PROVIDERS, pi: { enabled: true, label: "Initial" } },
      extraClients: {
        pi: createExtraClient("pi", {
          async getCatalogCacheKey() {
            keys++;
            return undefined;
          },
          async isAvailable() {
            return true;
          },
          async fetchCatalog(options, context) {
            if (options.scope === "workspace") calls.push(options.cwd);
            await raceProviderRefreshAbort(context?.signal, pending);
            return { models: [], modes: [] };
          },
        }),
      },
    });
    const requests = cwds.map((cwd) => manager.warmUpSnapshotForCwd({ cwd, providers: ["pi"] }));
    let transitions = 0;
    manager.on("change", () => {
      transitions++;
    });
    try {
      await expect.poll(() => keys).toBe(5);
      await expect.poll(() => calls.length).toBeGreaterThanOrEqual(4);
      expect(calls).toEqual(cwds.slice(0, 4));
      let queuedSettled = false;
      void requests[4]!.then(() => {
        queuedSettled = true;
        return undefined;
      });
      if (action === "configuration") {
        manager.applyMutableProviderConfig({
          ...PUBLICATION_PROVIDERS,
          pi: { enabled: true, env: { PI_RELOAD: "1" } },
        });
        await expect.poll(() => queuedSettled).toBe(true);
        // Replacing configuration must not reset the budget for still-active probes.
        expect(calls).toEqual(cwds.slice(0, 4));
        release();
        await manager.warmUpSnapshotForCwd({ cwd: cwds[4], providers: ["pi"] });
        await Promise.all(requests);
        expect(calls.filter((cwd) => cwd === cwds[4])).toHaveLength(1);
      } else {
        const beforeStop = transitions;
        if (action === "shutdown") await manager.shutdown();
        else manager.destroy();
        await expect.poll(() => queuedSettled).toBe(true);
        release();
        await Promise.all(requests);
        expect(calls).toEqual(cwds.slice(0, 4));
        expect(transitions).toBe(beforeStop);
      }
    } finally {
      release();
      await Promise.all(requests);
      await manager.shutdown();
      manager.destroy();
    }
  },
);

test("settings invalidation discards pending discovery even when the provider returns the same key", async () => {
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((finish) => {
    release = finish;
  });
  const began = new Promise<void>((finish) => {
    started = finish;
  });
  let calls = 0;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        async getCatalogCacheKey() {
          return "host";
        },
        async isAvailable() {
          return true;
        },
        async fetchCatalog() {
          const call = ++calls;
          if (call === 1) {
            started();
            await pending;
          }
          return {
            models: [{ provider: "codex", id: `model-${call}`, label: "Model" }],
            modes: [],
          };
        },
      }),
    },
  });
  try {
    const old = manager.getProvider({
      provider: "codex",
      cwd: resolveSnapshotCwd("/project"),
      wait: true,
    });
    await began;
    await manager.refreshSettingsSnapshot({ providers: ["codex"] });
    release();
    await old;
    expect(
      (
        await manager.getProvider({
          provider: "codex",
          cwd: resolveSnapshotCwd("/project"),
          wait: true,
        })
      ).models?.[0]?.id,
    ).toBe("model-2");
    expect(calls).toBe(2);
  } finally {
    release();
    await manager.shutdown();
    manager.destroy();
  }
});

test("an unchanged provider publishes a pending key failure after an unrelated config reload", async () => {
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((finish) => {
    release = finish;
  });
  const began = new Promise<void>((finish) => {
    started = finish;
  });
  const config = {
    codex: { enabled: true },
    claude: { enabled: false },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
    omp: { enabled: false },
  };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: config,
    extraClients: {
      codex: createExtraClient("codex", {
        async getCatalogCacheKey() {
          started();
          await pending;
          throw new Error("unreadable config");
        },
      }),
    },
  });
  try {
    const read = manager.getProvider({
      provider: "codex",
      cwd: resolveSnapshotCwd("/project"),
      wait: true,
    });
    await began;
    manager.applyMutableProviderConfig(
      { ...config, claude: { enabled: false, label: "Changed" } },
      { replace: true },
    );
    release();
    expect(await read).toMatchObject({ status: "error", error: "unreadable config" });
  } finally {
    release();
    await manager.shutdown();
    manager.destroy();
  }
});

test("a concurrent cached read cannot swallow a force refresh while its key is resolving", async () => {
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((finish) => {
    release = finish;
  });
  const began = new Promise<void>((finish) => {
    started = finish;
  });
  let keyCalls = 0;
  let calls = 0;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        async getCatalogCacheKey() {
          if (++keyCalls === 2) {
            started();
            await pending;
          }
          return "host";
        },
        async isAvailable() {
          return true;
        },
        async fetchCatalog() {
          return {
            models: [{ provider: "codex", id: `model-${++calls}`, label: "Model" }],
            modes: [],
          };
        },
      }),
    },
  });
  const cwd = resolveSnapshotCwd("/project");
  try {
    await manager.getProvider({ provider: "codex", cwd, wait: true });
    const refresh = manager.refreshSnapshotForCwd({ providers: ["codex"], cwd });
    await began;
    const read = manager.getProvider({ provider: "codex", cwd, wait: true });
    release();
    await refresh;
    expect((await read).models?.[0]?.id).toBe("model-2");
    expect(calls).toBe(2);
  } finally {
    release();
    await manager.shutdown();
    manager.destroy();
  }
});

test.each(["workspace", "settings"])(
  "%s refresh retains the settled catalogue and publishes only the next result",
  async (scope) => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((finish) => {
      release = finish;
    });
    const began = new Promise<void>((finish) => {
      started = finish;
    });
    let calls = 0;
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: PUBLICATION_PROVIDERS,
      extraClients: {
        codex: createExtraClient("codex", {
          getCatalogCacheKey: async () => "shared",
          async isAvailable() {
            return true;
          },
          async fetchCatalog() {
            if (++calls === 2) {
              started();
              await pending;
            }
            return {
              models: [{ provider: "codex", id: "astra", label: `Astra ${calls}` }],
              modes: [],
            };
          },
        }),
      },
    });
    try {
      await manager.getProvider({ provider: "codex", cwd: "/project", wait: true });
      const before = manager.getSnapshot("/project");
      await manager.warmUpSnapshotForCwd({ cwd: "/project", providers: ["codex"] });
      const statuses: string[] = [];
      manager.on("change", ({ current }) => {
        if (current.cwd !== resolveSnapshotCwd("/project")) return;
        statuses.push(
          current.records.find(({ entry }) => entry.provider === "codex")!.entry.status,
        );
      });
      const refresh =
        scope === "workspace"
          ? manager.refreshSnapshotForCwd({ cwd: "/project", providers: ["codex"] })
          : manager.refreshSettingsSnapshot({ providers: ["codex"] });
      await began;
      expect(statuses).toEqual([]);
      expect(manager.getSnapshot("/project")).toBe(before);
      expect(
        await manager.getProvider({ provider: "codex", cwd: "/project", wait: false }),
      ).toMatchObject({ status: "ready", models: [{ id: "astra", label: "Astra 1" }] });
      release();
      await refresh;
      expect(statuses).toEqual(["ready"]);
      expect(
        await manager.getProvider({ provider: "codex", cwd: "/project", wait: true }),
      ).toMatchObject({ status: "ready", models: [{ id: "astra", label: "Astra 2" }] });
      expect(calls).toBe(2);
    } finally {
      release();
      manager.destroy();
    }
  },
);

test("publication detaches provider-retained arrays, thinking options and nested metadata", async () => {
  const models: AgentModelDefinition[] = [
    {
      provider: "codex",
      id: "astra",
      label: "Astra",
      thinkingOptions: [{ id: "high", label: "High" }],
      metadata: { nested: { label: "original" } },
    },
  ];
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        isAvailable: async () => true,
        fetchCatalog: async () => ({ models, modes: [] }),
      }),
    },
  });
  try {
    const published = await manager.getProvider({ provider: "codex", wait: true });
    const record = manager.getSnapshot().records.find(({ entry }) => entry.provider === "codex")!;
    const originalRecord = structuredClone(record);
    const original = structuredClone(published);
    models.push({ provider: "codex", id: "late", label: "Late" });
    models[0]!.thinkingOptions![0]!.label = "mutated";
    (models[0]!.metadata!.nested as { label: string }).label = "mutated";
    expect(record).toEqual(originalRecord);
    expect(published).toBe(record.entry);
    expect(published).toEqual(original);
    expect(await manager.getProvider({ provider: "codex" })).toEqual(original);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("snapshot records share provider results across targets while retaining target-specific catalogues", async () => {
  const calls = { codex: 0, opencode: 0 };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: Object.fromEntries(
      (["codex", "opencode"] as const).map((provider) => [
        provider,
        createExtraClient(provider, {
          isAvailable: async () => true,
          fetchCatalog: async (options) => {
            calls[provider]++;
            const target = options.scope === "workspace" ? options.cwd : "global";
            const id = provider === "codex" ? "shared" : target;
            return { models: [{ provider, id, label: id }], modes: [] };
          },
        }),
      ]),
    ),
  });
  try {
    const targets = [undefined, "/tmp/identity-a", "/tmp/identity-b"];
    await Promise.all(
      targets.map((cwd) =>
        manager.listProviders({ cwd, providers: ["codex", "opencode"], wait: true }),
      ),
    );
    const snapshots = targets.map((cwd) => manager.getSnapshot(cwd));
    const shared = snapshots.map(
      ({ records }) => records.find(({ entry }) => entry.provider === "codex")!,
    );
    expect(shared[0]).toBe(shared[1]);
    expect(shared[1]).toBe(shared[2]);
    expect(
      new Set(
        snapshots.map(
          ({ records }) => records.find(({ entry }) => entry.provider === "opencode")!.contentHash,
        ),
      ).size,
    ).toBe(3);
    expect(calls).toEqual({ codex: 1, opencode: 3 });
    expect(await manager.getProvider({ provider: "codex", cwd: targets[1] })).toBe(
      shared[0]!.entry,
    );
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("result identity covers content, metadata and status while unchanged refresh advances only freshness", async () => {
  const model: AgentModelDefinition = {
    provider: "codex",
    id: "astra",
    label: "Astra",
    metadata: { revision: 1 },
  };
  let available = true;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        isAvailable: async () => available,
        fetchCatalog: async () => ({ models: [model], modes: [] }),
      }),
    },
  });
  const read = () => manager.getSnapshot().records.find(({ entry }) => entry.provider === "codex")!;
  const refresh = () => manager.refreshSettingsSnapshot({ providers: ["codex"] });
  try {
    await manager.getProvider({ provider: "codex", wait: true });
    const first = read();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(first.entry.fetchedAt!)));
    await refresh();
    const fresh = read();
    expect(fresh).not.toBe(first);
    expect(fresh.contentHash).toBe(first.contentHash);
    expect(Date.parse(fresh.entry.fetchedAt!)).toBeGreaterThan(Date.parse(first.entry.fetchedAt!));
    model.label = "Astra updated";
    await refresh();
    const content = read();
    expect(content.contentHash).not.toBe(fresh.contentHash);
    model.metadata!.revision = 2;
    await refresh();
    const metadata = read();
    expect(metadata.contentHash).not.toBe(content.contentHash);
    available = false;
    await refresh();
    const unavailable = read();
    expect(unavailable.entry.status).toBe("unavailable");
    expect(unavailable.contentHash).not.toBe(metadata.contentHash);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
const NO_BUILTINS = onlyEnabledProviders([]);
const PUBLICATION_PROVIDERS = onlyEnabledProviders(["codex"]);

test("reads retain the target snapshot and cold binding publishes only the resolved transition", async () => {
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: { codex: createExtraClient("codex", { isAvailable: async () => true }) },
  });
  const changes: unknown[] = [];
  manager.on("change", (change) => changes.push(change));
  try {
    const initial = manager.getSnapshot("/tmp/published");
    expect(manager.getSnapshot("/tmp/published")).toBe(initial);
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/published" });
    const ready = manager.getSnapshot("/tmp/published");
    expect(ready).not.toBe(initial);
    expect(manager.getSnapshot("/tmp/published")).toBe(ready);
    expect(changes).toEqual([{ previous: initial, current: ready }]);
  } finally {
    manager.destroy();
  }
});

test("identical key failures and unavailable results complete without duplicate transitions", async () => {
  let keyFails = true;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: {
      codex: createExtraClient("codex", {
        getCatalogCacheKey: async () => {
          if (keyFails) throw new Error("same key failure");
          return "host";
        },
      }),
    },
  });
  const changes: unknown[] = [];
  manager.on("change", (change) => changes.push(change));
  try {
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/failure" });
    const failed = manager.getSnapshot("/tmp/failure");
    changes.length = 0;
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/failure" });
    expect(changes).toEqual([]);
    expect(manager.getSnapshot("/tmp/failure")).toBe(failed);
    keyFails = false;
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/failure" });
    const unavailable = manager.getSnapshot("/tmp/failure");
    changes.length = 0;
    await manager.refreshSnapshotForCwd({ cwd: "/tmp/failure", providers: ["codex"] });
    expect(changes).toEqual([]);
    expect(manager.getSnapshot("/tmp/failure")).toBe(unavailable);
  } finally {
    manager.destroy();
  }
});

test("shared result publication installs every target before notifying the first subscriber", async () => {
  let label = "before";
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: {
      codex: createExtraClient("codex", {
        isAvailable: async () => true,
        fetchCatalog: async () => ({
          models: [{ provider: "codex", id: "astra", label }],
          modes: [],
        }),
      }),
    },
  });
  const targets = ["/tmp/atomic-a", "/tmp/atomic-b"];
  try {
    await Promise.all(targets.map((cwd) => manager.warmUpSnapshotForCwd({ cwd })));
    const observed: ProviderSnapshot[][] = [];
    manager.on("change", () => observed.push(targets.map((cwd) => manager.getSnapshot(cwd))));
    label = "after";
    await manager.refreshSnapshotForCwd({ cwd: targets[0]!, providers: ["codex"] });
    expect(observed).toHaveLength(2);
    for (const snapshots of observed) {
      expect(snapshots).toHaveLength(2);
      for (const snapshot of snapshots) {
        expect(
          snapshot.records.find(({ entry }) => entry.provider === "codex")!.entry.models![0]!.label,
        ).toBe("after");
      }
    }
  } finally {
    manager.destroy();
  }
});

test("plugin runtime replacement invalidates only changed registrations and commits all targets together", async () => {
  const calls: string[] = [];
  const closed: string[] = [];
  function registration(id: string, model: string): ProviderRegistration {
    return {
      id,
      label: id,
      getCatalogCacheKey: async () => "host",
      connect: catalogConnection({
        model,
        onCatalog: () => calls.push(model),
        onClose: () => closed.push(model),
      }),
    };
  }
  const first = registration("first-plugin", "first");
  const second = registration("second-plugin", "second");
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: {
      codex: createExtraClient("codex", {
        isAvailable: async () => true,
        fetchCatalog: async () => {
          calls.push("codex");
          return { models: [], modes: [] };
        },
      }),
    },
  });
  const cwds = ["/tmp/plugin-install-a", "/tmp/plugin-install-b"];
  const warm = () => Promise.all(cwds.map((cwd) => manager.warmUpSnapshotForCwd({ cwd })));
  try {
    manager.replacePluginProviders([first, second]);
    await warm();
    const clients = manager.getAgentManagerProviderState().clients;
    const snapshots = cwds.map((cwd) => manager.getSnapshot(cwd));
    const observed: ProviderSnapshot[][] = [];
    manager.on("change", () => observed.push(cwds.map((cwd) => manager.getSnapshot(cwd))));
    manager.replacePluginProviders([first, second]);
    await warm();
    expect(calls.toSorted()).toEqual(["codex", "first", "second"]);
    expect(manager.getSnapshot(cwds[0])).toBe(snapshots[0]);
    expect(observed).toEqual([]);
    manager.replacePluginProviders([registration("first-plugin", "restarted"), second]);
    const loading = cwds.map((cwd) => manager.getSnapshot(cwd));
    expect(observed).toHaveLength(2);
    for (const reads of observed) {
      expect(reads[0]).toBe(loading[0]);
      expect(reads[1]).toBe(loading[1]);
    }
    const nextClients = manager.getAgentManagerProviderState().clients;
    expect(nextClients.codex).toBe(clients.codex);
    expect(nextClients["second-plugin"]).toBe(clients["second-plugin"]);
    expect(nextClients["first-plugin"]).not.toBe(clients["first-plugin"]);
    expect(loading[0]!.records.find(({ entry }) => entry.provider === "codex")).toBe(
      snapshots[0]!.records.find(({ entry }) => entry.provider === "codex"),
    );
    expect(loading[0]!.records.find(({ entry }) => entry.provider === "second-plugin")).toBe(
      snapshots[0]!.records.find(({ entry }) => entry.provider === "second-plugin"),
    );
    expect(
      loading[0]!.records.find(({ entry }) => entry.provider === "first-plugin")!.entry.status,
    ).toBe("loading");
    await warm();
    expect(calls.toSorted()).toEqual(["codex", "first", "restarted", "second"]);
    expect(
      manager.getSnapshot(cwds[0]).records.find(({ entry }) => entry.provider === "first-plugin")!
        .entry.models![0]!.id,
    ).toBe("restarted");
    manager.replacePluginProviders([second]);
    await warm();
    expect(manager.hasProvider("first-plugin")).toBe(false);
    expect(closed.toSorted()).toEqual(["first", "restarted"]);
    await manager.shutdown();
    expect(closed.toSorted()).toEqual(["first", "restarted", "second"]);
    expect(calls.toSorted()).toEqual(["codex", "first", "restarted", "second"]);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("binding a settled catalogue publishes once and rebinding an equal settled result publishes nothing", async () => {
  let key = "first";
  let probes = 0;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: {
      codex: createExtraClient("codex", {
        getCatalogCacheKey: async () => key,
        isAvailable: async () => {
          probes++;
          return false;
        },
      }),
    },
  });
  const transitions: unknown[] = [];
  manager.on("change", (transition) => transitions.push(transition));
  try {
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/bind-a" });
    transitions.length = 0;
    const initial = manager.getSnapshot("/tmp/bind-b");
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/bind-b" });
    expect(transitions).toEqual([
      { previous: initial, current: manager.getSnapshot("/tmp/bind-b") },
    ]);
    expect(probes).toBe(1);
    key = "second";
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/bind-b" });
    const retained = manager.getSnapshot("/tmp/bind-a");
    transitions.length = 0;
    await manager.warmUpSnapshotForCwd({ cwd: "/tmp/bind-a" });
    expect(transitions).toEqual([]);
    expect(manager.getSnapshot("/tmp/bind-a")).toBe(retained);
    expect(probes).toBe(2);
  } finally {
    manager.destroy();
  }
});

describe("plugin provider overrides and launch", () => {
  function provider() {
    const launches: Array<ProviderLaunch | undefined> = [];
    const registration: ProviderRegistration = {
      id: "launch-plugin",
      label: "Launch plugin",
      command: [process.execPath, "default.js"],
      async status({ launch }) {
        if (launch?.env.PLUGIN_LOGIN !== "yes") {
          return { available: false, diagnostic: "Sign in to the provider" };
        }
        return { available: true };
      },
      async connect(request) {
        launches.push(request.launch);
        let listener: ((event: ProviderEvent) => void) | undefined;
        return {
          version: 1,
          capabilities: ["session.persistence"],
          async send(input) {
            if (input.type !== "catalog") return;
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: { models: [{ id: "runtime", label: "Runtime" }], modes: [] },
            });
          },
          onEvent(next) {
            listener = next;
            return () => {
              listener = undefined;
            };
          },
          async close() {},
        };
      },
    };
    return { registration, launches };
  }

  test("reports plugin status diagnostics without connecting", async () => {
    const { registration, launches } = provider();
    const manager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      manager.replacePluginProviders([registration]);
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        status: "error",
        error: "Sign in to the provider",
      });
      expect((await manager.getProviderDiagnostic(registration.id)).diagnostic).toContain(
        "Sign in to the provider",
      );
      expect(launches).toEqual([]);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("applies plugin overrides and refreshes the resolved launch on config edits", async () => {
    const { registration, launches } = provider();
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        [registration.id]: {
          enabled: false,
          label: "Configured plugin",
          models: [{ id: "configured", label: "Configured" }],
          additionalModels: [{ id: "extra", label: "Extra" }],
          command: [process.execPath, "override.js"],
          env: { PLUGIN_LOGIN: "yes", CLAUDECODE: "parent" },
        },
      },
    });
    try {
      manager.replacePluginProviders([registration]);
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        enabled: false,
        status: "unavailable",
        label: "Configured plugin",
      });
      expect(launches).toEqual([]);
      manager.applyMutableProviderConfig({ [registration.id]: { enabled: true } });
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        status: "ready",
      });
      expect(
        (await manager.getProvider({ provider: registration.id })).models?.map((model) => model.id),
      ).toEqual(["configured", "extra"]);
      expect(launches[0]).toMatchObject({
        command: process.execPath,
        args: ["override.js"],
        env: { PLUGIN_LOGIN: "yes" },
      });
      expect(launches[0]!.env).not.toHaveProperty("CLAUDECODE");
      const previous = manager.getAgentManagerProviderState().clients[registration.id];
      manager.applyMutableProviderConfig({
        [registration.id]: {
          enabled: true,
          command: [process.execPath, "edited.js"],
          env: { PLUGIN_LOGIN: "no" },
        },
      });
      expect(manager.getAgentManagerProviderState().clients[registration.id]).not.toBe(previous);
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        status: "error",
        error: "Sign in to the provider",
      });
      manager.applyMutableProviderConfig({
        [registration.id]: {
          enabled: true,
          command: [process.execPath, "edited.js"],
          env: { PLUGIN_LOGIN: "yes" },
        },
      });
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        status: "ready",
      });
      expect(launches.at(-1)).toMatchObject({ args: ["edited.js"] });
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("does not warn for a plugin override during startup before provider registration settles", async () => {
    const { registration } = provider();
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write(line: string) {
          warnings.push(line);
        },
      },
    );
    const manager = new ProviderSnapshotManager({
      logger,
      providerOverrides: {
        [registration.id]: { command: [process.execPath], env: { PLUGIN_LOGIN: "yes" } },
      },
    });
    try {
      expect(warnings).toEqual([]);
      manager.replacePluginProviders([]);
      expect(warnings).toEqual([]);
      manager.replacePluginProviders([registration]);
      manager.settlePluginProviders();
      expect(warnings).toEqual([]);
      expect(await manager.getProvider({ provider: registration.id, wait: true })).toMatchObject({
        status: "ready",
      });
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("warns for unknown overrides when plugin startup settles without registered plugins", async () => {
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write(line: string) {
          warnings.push(line);
        },
      },
    );
    const manager = new ProviderSnapshotManager({
      logger,
      providerOverrides: { "typo-provider": { enabled: false } },
    });
    try {
      expect(warnings).toEqual([]);
      manager.settlePluginProviders();
      manager.settlePluginProviders();
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(warnings[0]!)).toMatchObject({
        provider: "typo-provider",
        msg: "Provider override matches no registered provider",
      });
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("warns once for unknown overrides after plugin startup settles without warning for known providers", async () => {
    const { registration } = provider();
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write(line: string) {
          warnings.push(line);
        },
      },
    );
    const manager = new ProviderSnapshotManager({
      logger,
      providerOverrides: {
        "typo-provider": { enabled: false },
        [registration.id]: { enabled: false },
        codex: { enabled: false },
      },
    });
    try {
      expect(warnings).toEqual([]);
      manager.replacePluginProviders([registration]);
      expect(warnings).toEqual([]);
      manager.settlePluginProviders();
      manager.settlePluginProviders();
      const unknown = warnings.map((line) => JSON.parse(line) as { provider: string; msg: string });
      expect(unknown).toEqual([
        expect.objectContaining({
          provider: "typo-provider",
          msg: "Provider override matches no registered provider",
        }),
      ]);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("a same-ID extends entry shadows the plugin without throwing", async () => {
    const { registration, launches } = provider();
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write(line: string) {
          warnings.push(line);
        },
      },
    );
    const manager = new ProviderSnapshotManager({
      logger,
      providerOverrides: {
        [registration.id]: {
          extends: "acp",
          label: "Own provider",
          command: [process.execPath],
          enabled: true,
        },
      },
    });
    try {
      const previous = manager.getAgentManagerProviderState().clients[registration.id];
      manager.replacePluginProviders([registration]);
      expect(manager.getAgentManagerProviderState().clients[registration.id]).toBe(previous);
      expect(manager.getProviderLabel(registration.id)).toBe("Own provider");
      expect(
        manager.getAgentManagerProviderState().providerDefinitions[registration.id],
      ).toMatchObject({ enabled: true });
      expect(warnings.join("\n")).toContain("shadowed");
      expect(launches).toEqual([]);
      manager.replacePluginProviders([]);
      expect(manager.hasProvider(registration.id)).toBe(true);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });
});

test("model overrides preserve negotiated plugin capabilities and connection shutdown", async () => {
  let closed = 0;
  const registration: ProviderRegistration = {
    id: "model-plugin",
    label: "Model plugin",
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: ["session.persistence"],
        async send(input) {
          if (input.type === "catalog")
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: { models: [], modes: [] },
            });
        },
        onEvent(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        async close() {
          closed += 1;
        },
      };
    },
  };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: {
      [registration.id]: { models: [{ id: "configured", label: "Configured" }] },
    },
  });
  try {
    manager.replacePluginProviders([registration]);
    await manager.getProvider({ provider: registration.id, wait: true });
    const client = manager.getAgentManagerProviderState().clients[registration.id]!;
    expect(client.capabilities.supportsSessionPersistence).toBe(true);
    await manager.shutdown();
    expect(closed).toBe(1);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("isProviderActiveForUsage rechecks on forceRefresh and enforces a real timeout deadline", async () => {
  let codexAvailable = false;
  let codexChecks = 0;
  let copilotSignalAborted = false;
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: {
      codex: createExtraClient("codex", {
        async isAvailable() {
          codexChecks += 1;
          return codexAvailable;
        },
      }),
      copilot: createExtraClient("copilot", {
        isAvailable(signal) {
          signal?.addEventListener("abort", () => {
            copilotSignalAborted = true;
          });
          // Simulate a plugin provider RPC that ignores AbortSignal and hangs indefinitely.
          return new Promise<boolean>(() => {});
        },
      }),
    },
  });
  try {
    // Prime the global snapshot while codex is unavailable.
    await manager.getProvider({ provider: "codex", wait: true });
    expect(await manager.isProviderActiveForUsage("codex")).toBe(false);
    const checksAfterSnapshot = codexChecks;

    // Install codex externally; a forced Usage refresh re-probes and persists the fresh result.
    codexAvailable = true;
    expect(await manager.isProviderActiveForUsage("codex", { forceRefresh: true })).toBe(true);
    expect(codexChecks).toBeGreaterThan(checksAfterSnapshot);

    // Subsequent non-forced reads keep the fresher probe result instead of falling back to the
    // older unavailable snapshot.
    const checksAfterForce = codexChecks;
    expect(await manager.isProviderActiveForUsage("codex")).toBe(true);
    expect(codexChecks).toBe(checksAfterForce);

    // Refreshing Providers after uninstalling codex updates the shared availability reading even
    // though an unavailable snapshot entry carries no fetchedAt.
    codexAvailable = false;
    await manager.refreshSettingsSnapshot({ providers: ["codex"] });
    const checksAfterSettingsRefresh = codexChecks;
    expect(await manager.isProviderActiveForUsage("codex")).toBe(false);
    expect(codexChecks).toBe(checksAfterSettingsRefresh);

    // Once the TTL elapses, a normal read re-probes automatically.
    codexAvailable = true;
    expect(await manager.isProviderActiveForUsage("codex", { ttlMs: 0 })).toBe(true);
    expect(codexChecks).toBeGreaterThan(checksAfterSettingsRefresh);

    // A hung non-abortable provider check resolves at the deadline instead of blocking callers.
    const started = Date.now();
    expect(await manager.isProviderActiveForUsage("copilot", { timeoutMs: 30 })).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(copilotSignalAborted).toBe(true);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("listUsageProviders returns enabled env-configured providers with base ID and configuredEnvKeys", async () => {
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: {
      "claude-work": {
        extends: "claude",
        label: "Claude (Work)",
        env: {
          CLAUDE_CONFIG_DIR: "/tmp/claude-work",
          CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/claude-work-secure",
        },
      },
      "claude-disabled": {
        extends: "claude",
        label: "Claude (Disabled)",
        enabled: false,
        env: {
          CLAUDE_CONFIG_DIR: "/tmp/claude-disabled",
        },
      },
      "codex-work": {
        extends: "codex",
        label: "Codex (Work)",
        env: {
          CODEX_HOME: "/tmp/codex-work",
        },
      },
      "codex-wrapper": {
        extends: "codex",
        label: "Codex (Wrapper)",
        command: ["/opt/homebrew/bin/teamcodex", "run", "--"],
        env: {
          CODEX_HOME: "/tmp/codex-wrapper",
        },
      },
      "codex-no-env": {
        extends: "codex",
        label: "Codex (No Env)",
      },
      "omp-command-only": {
        extends: "omp",
        label: "OMP (Custom Command)",
        command: ["/opt/omp/bin/omp", "--profile", "team"],
      },
      "omp-broker": {
        extends: "omp",
        label: "OMP (Broker)",
        env: {
          OMP_AUTH_BROKER_URL: "http://127.0.0.1:4321",
          OMP_AUTH_BROKER_TOKEN: "broker-token",
        },
      },
    },
  });
  try {
    const envs = (await manager.listUsageProviders()).environments;
    expect(
      envs.map(({ provider, label, configuredEnvKeys, launch }) => ({
        provider,
        label,
        configuredEnvKeys,
        launch,
      })),
    ).toEqual([
      {
        provider: "claude",
        label: "Claude (Work)",
        configuredEnvKeys: ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
        launch: { command: "claude", args: [] },
      },
      {
        provider: "codex",
        label: "Codex (Work)",
        configuredEnvKeys: ["CODEX_HOME"],
        launch: { command: "codex", args: [] },
      },
      {
        provider: "codex",
        label: "Codex (Wrapper)",
        configuredEnvKeys: ["CODEX_HOME"],
        launch: { command: "/opt/homebrew/bin/teamcodex", args: ["run", "--"] },
      },
      {
        provider: "omp",
        label: "OMP (Custom Command)",
        configuredEnvKeys: [],
        launch: { command: "/opt/omp/bin/omp", args: ["--profile", "team"] },
      },
      {
        provider: "omp",
        label: "OMP (Broker)",
        configuredEnvKeys: ["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"],
        launch: { command: "omp", args: [] },
      },
    ]);
    expect(envs[0]!.env.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-work");
    expect(envs[0]!.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("/tmp/claude-work-secure");
    expect(envs[1]!.env.CODEX_HOME).toBe("/tmp/codex-work");
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("listUsageProviders resolves registration.command asynchronously for plugin providers without override.command", async () => {
  const probeDir = mkdtempSync(join(tmpdir(), "paseo-usage-no-probe-"));
  const probeMarker = join(probeDir, "probed.marker");
  const unprobedCli = join(probeDir, isPlatform("win32") ? "plugin-cli.cmd" : "plugin-cli");
  writeFileSync(
    unprobedCli,
    isPlatform("win32")
      ? `@echo off\r\necho invoked>"${probeMarker}"\r\nexit /b 1\r\n`
      : `#!/bin/sh\ntouch "${probeMarker}"\nexit 1\n`,
  );
  chmodSync(unprobedCli, 0o755);

  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: {
      "resolved-plugin": {
        env: { HOME: "/tmp/resolved-plugin" },
      },
      "missing-plugin": {
        env: { HOME: "/tmp/missing-plugin" },
      },
    },
  });
  try {
    manager.replacePluginProviders([
      {
        id: "resolved-plugin",
        label: "Resolved Plugin",
        command: [unprobedCli, "acp"],
        async connect() {
          throw new Error("must not connect");
        },
      },
      {
        id: "missing-plugin",
        label: "Missing Plugin",
        command: ["paseo-nonexistent-plugin-cli-binary", "acp"],
        async connect() {
          throw new Error("must not connect");
        },
      },
    ]);
    const envs = (await manager.listUsageProviders()).environments;
    expect(
      envs.map(({ provider, label, configuredEnvKeys, launch }) => ({
        provider,
        label,
        configuredEnvKeys,
        launch,
      })),
    ).toEqual([
      {
        provider: "resolved-plugin",
        label: "Resolved Plugin",
        configuredEnvKeys: ["HOME"],
        launch: { command: unprobedCli, args: ["acp"] },
      },
      {
        provider: "missing-plugin",
        label: "Missing Plugin",
        configuredEnvKeys: ["HOME"],
        launch: undefined,
      },
    ]);
    expect(envs[0]!.launch!.command).not.toBe("resolved-plugin");
    expect(existsSync(probeMarker)).toBe(false);
  } finally {
    await manager.shutdown();
    manager.destroy();
    rmSync(probeDir, { recursive: true, force: true });
  }
});

test("listUsageProviders reads an empty env as no launch settings of the provider's own", async () => {
  const usageEnvironments = async (
    providerOverrides: ConstructorParameters<
      typeof ProviderSnapshotManager
    >[0]["providerOverrides"],
  ) => {
    const manager = new ProviderSnapshotManager({ logger: createTestLogger(), providerOverrides });
    try {
      return (await manager.listUsageProviders()).environments.map(({ id }) => id);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  };

  // What removing a provider's last variable in Settings leaves in config.json.
  await expect(usageEnvironments({ copilot: { env: {} }, opencode: { env: {} } })).resolves.toEqual(
    await usageEnvironments({}),
  );
});

test("listUsageProviders isolates per-provider resolveUsageLaunch failures", async () => {
  const logger = createTestLogger();
  const warn = vi.spyOn(logger, "warn");
  const manager = new ProviderSnapshotManager({
    logger,
    providerOverrides: {
      claude: { env: { CLAUDE_CONFIG_DIR: "/tmp/claude-healthy" } },
      codex: { env: { CODEX_HOME: "/tmp/codex-broken" } },
    },
    extraClients: {
      codex: createExtraClient("codex", {
        async resolveUsageLaunch() {
          throw new Error("boom resolving codex launch");
        },
      }),
    },
  });
  try {
    const envs = (await manager.listUsageProviders()).environments;
    expect(envs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "claude",
          launch: { command: "claude", args: [] },
        }),
        expect.objectContaining({
          provider: "codex",
          configuredEnvKeys: ["CODEX_HOME"],
        }),
      ]),
    );
    const codexEnv = envs.find((entry) => entry.provider === "codex");
    expect(codexEnv?.launch).toBeUndefined();
    expect(codexEnv?.env.CODEX_HOME).toBe("/tmp/codex-broken");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex" }),
      "Failed to resolve provider launch for usage discovery",
    );
  } finally {
    warn.mockRestore();
    await manager.shutdown();
    manager.destroy();
  }
});

test("unknown extends target reports error on that instance while all other providers load normally", async () => {
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: {
      ...PUBLICATION_PROVIDERS,
      "broken-derived": {
        extends: "unregistered-plugin",
        label: "Broken Derived",
        enabled: true,
      },
    },
    extraClients: {
      codex: createExtraClient("codex", {
        isAvailable: async () => true,
        fetchCatalog: async () => ({
          models: [{ provider: "codex", id: "gpt-5", label: "GPT-5" }],
          modes: [],
        }),
      }),
    },
  });

  try {
    const broken = await manager.getProvider({ provider: "broken-derived", wait: true });
    expect(broken).toMatchObject({
      provider: "broken-derived",
      status: "error",
      enabled: true,
      label: "Broken Derived",
      error: expect.stringContaining("unregistered-plugin"),
    });

    const codex = await manager.getProvider({ provider: "codex", wait: true });
    expect(codex).toMatchObject({
      provider: "codex",
      status: "ready",
      models: [{ id: "gpt-5", label: "GPT-5" }],
    });

    manager.replacePluginProviders([
      {
        id: "unregistered-plugin",
        label: "Registered Later",
        async connect() {
          let emit: ((event: ProviderEvent) => void) | undefined;
          return {
            version: 1,
            capabilities: ["prompt.message"],
            async send(input) {
              if (input.type === "catalog") {
                emit?.({
                  type: "catalog",
                  requestId: input.requestId,
                  catalog: { models: [], modes: [] },
                });
              }
            },
            onEvent: (listener) => {
              emit = listener;
              return () => {
                emit = undefined;
              };
            },
            async close() {},
          };
        },
      },
    ]);
    const recovered = await manager.getProvider({ provider: "broken-derived", wait: true });
    expect(recovered).toMatchObject({
      provider: "broken-derived",
      status: "ready",
      label: "Broken Derived",
    });
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("authentication invalidation waits for use and keeps provider sessions", async () => {
  let checks = 0;
  const client = createExtraClient("codex", {
    isAvailable: async () => {
      checks++;
      return false;
    },
  });
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    extraClients: { codex: client },
    providerOverrides: PUBLICATION_PROVIDERS,
  });
  let invalidations = 0;
  manager.on("change", (transition) => {
    if (transition.invalidatedProviders?.includes("codex")) invalidations++;
  });
  try {
    await manager.warmUpSnapshotForCwd({ providers: ["codex"] });
    expect(checks).toBe(1);
    const before = manager.getAgentManagerProviderState().clients.codex;
    manager.invalidateProviders(["codex"]);
    await Promise.resolve();
    expect(checks).toBe(1);
    manager.invalidateProviders(["codex"]);
    expect(invalidations).toBe(2);
    expect(manager.getAgentManagerProviderState().clients.codex).toBe(before);
    await manager.warmUpSnapshotForCwd({ providers: ["codex"] });
    expect(checks).toBe(2);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("renaming a provider label preserves its model catalog and does not re-run discovery", async () => {
  let fetches = 0;
  const models: AgentModelDefinition[] = [
    { provider: "codex", id: "gpt-5", label: "GPT-5" },
    { provider: "codex", id: "gpt-5-mini", label: "GPT-5 Mini" },
  ];
  const baseOverrides = {
    claude: { enabled: false },
    codex: { enabled: true, label: "Codex Initial" },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
    omp: { enabled: false },
  };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: baseOverrides,
    extraClients: {
      codex: createExtraClient("codex", {
        async isAvailable() {
          return true;
        },
        async fetchCatalog() {
          fetches++;
          return { models, modes: [] };
        },
      }),
    },
  });

  try {
    const cwd = resolve("/tmp/rename-preserves-catalog");
    await manager.warmUpSnapshotForCwd({ cwd, providers: ["codex"] });
    const beforeEntry = await manager.getProvider({ cwd, provider: "codex", wait: false });
    const beforeClient = manager.getAgentManagerProviderState().clients.codex;
    expect(fetches).toBe(1);
    expect(beforeEntry).toMatchObject({ status: "ready", label: "Codex Initial", models });

    manager.applyMutableProviderConfig(
      { ...baseOverrides, codex: { enabled: true, label: "Codex Renamed" } },
      { replace: true },
    );

    const afterEntry = await manager.getProvider({ cwd, provider: "codex", wait: true });
    expect(afterEntry).toMatchObject({
      status: "ready",
      label: "Codex Renamed",
      models,
      fetchedAt: beforeEntry.fetchedAt,
    });
    expect(fetches).toBe(1);
    expect(manager.getAgentManagerProviderState().clients.codex).toBe(beforeClient);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
/** An on-demand plugin whose catalog is one model, so persistence and reloads can be observed. */
function createOnDemandCatalogPlugin(input: {
  id: string;
  modelId: string;
  onCatalogRequest?: () => void;
  onClose?: () => void;
}): ProviderRegistration {
  return {
    id: input.id,
    label: input.id,
    catalogRefresh: "on_demand",
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: [],
        async send(request) {
          if (request.type !== "catalog") return;
          input.onCatalogRequest?.();
          listener?.({
            type: "catalog",
            requestId: request.requestId,
            catalog: { models: [{ id: input.modelId, label: input.modelId }], modes: [] },
          });
        },
        onEvent(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        async close() {
          input.onClose?.();
        },
      };
    },
  };
}

/** One daemon lifetime. It shuts down once, which also flushes the saved catalog. */
async function runCachingDaemon(
  input: {
    cacheDir: string;
    registration?: ProviderRegistration;
    extraClients?: Partial<Record<AgentProvider, AgentClient>>;
  },
  run: (manager: ProviderSnapshotManager) => Promise<void>,
): Promise<void> {
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    catalogCachePath: join(input.cacheDir, "catalog.json"),
    providerOverrides: PUBLICATION_PROVIDERS,
    extraClients: input.extraClients,
  });
  try {
    if (input.registration) manager.replacePluginProviders([input.registration]);
    await run(manager);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
}

test("a plugin registered after a restart hydrates its saved catalog instead of fetching again", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "paseo-plugin-restart-catalog-"));
  let catalogRequests = 0;
  const registration = createOnDemandCatalogPlugin({
    id: "restart-plugin",
    modelId: "saved-model",
    onCatalogRequest: () => (catalogRequests += 1),
  });
  const runDaemon = (run: (manager: ProviderSnapshotManager) => Promise<void>) =>
    runCachingDaemon({ cacheDir, registration }, run);
  const cwd = resolve("/tmp/plugin-restart-catalog");

  try {
    await runDaemon(async (firstRun) => {
      await firstRun.warmUpSnapshotForCwd({ cwd });
      expect(catalogRequests).toBe(1);
    });
    await runDaemon(async (secondRun) => {
      await secondRun.warmUpSnapshotForCwd({ cwd });
      const entry = await secondRun.getProvider({ cwd, provider: "restart-plugin", wait: false });
      expect(entry.models?.map((model) => model.id)).toEqual(["saved-model"]);
      expect(catalogRequests).toBe(1);
    });
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test.skipIf(isPlatform("win32"))(
  "an upgrade that leaves an on-demand catalog unchanged is saved, so a restart does not fetch again",
  async () => {
    const dir = await createTempDir("paseo-plugin-upgrade-catalog-");
    const executable = join(dir, "harness");
    writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
    let catalogRequests = 0;
    const registration: ProviderRegistration = {
      ...createOnDemandCatalogPlugin({
        id: "upgrade-plugin",
        modelId: "same-model",
        onCatalogRequest: () => (catalogRequests += 1),
      }),
      command: [executable],
    };
    const runDaemon = (run: (read: () => Promise<unknown>) => Promise<void>) =>
      runCachingDaemon({ cacheDir: dir, registration }, (manager) =>
        run(() => manager.getProvider({ provider: "upgrade-plugin", wait: true })),
      );

    await runDaemon(async (read) => {
      await read();
      writeFileSync(executable, "#!/bin/sh\n# upgraded\n");
      await read();
      expect(catalogRequests).toBe(2);
    });
    await runDaemon(async (read) => {
      await read();
      expect(catalogRequests).toBe(2);
    });
  },
);

test("a saved catalog with no fingerprint is fetched again once one can be read", async () => {
  const cacheDir = await createTempDir("paseo-unstamped-catalog-");
  let fingerprint: string | undefined;
  let catalogRequests = 0;
  const client = createExtraClient("codex", {
    catalogRefresh: "on_demand",
    isAvailable: async () => true,
    getCatalogBinaryFingerprint: async () => fingerprint,
    async fetchCatalog() {
      catalogRequests += 1;
      return { models: [{ provider: "codex", id: "saved-model", label: "Saved" }], modes: [] };
    },
  });
  const readAfterRestart = () =>
    runCachingDaemon({ cacheDir, extraClients: { codex: client } }, async (manager) => {
      await manager.getProvider({ provider: "codex", wait: true });
    });

  // Saved while the fingerprint could not be read.
  await readAfterRestart();
  fingerprint = "installed";
  await readAfterRestart();
  expect(catalogRequests).toBe(2);
  await readAfterRestart();
  expect(catalogRequests).toBe(2);
});

test("replacing a plugin registration replaces clients and refreshes catalogs for derived providers", async () => {
  const closed: string[] = [];
  const cacheDir = mkdtempSync(join(tmpdir(), "paseo-derived-plugin-catalog-"));
  const createPluginRegistration = (generation: string): ProviderRegistration =>
    createOnDemandCatalogPlugin({
      id: "base-plugin",
      modelId: `${generation}-model`,
      onClose: () => closed.push(generation),
    });

  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    catalogCachePath: join(cacheDir, "catalog.json"),
    providerOverrides: {
      claude: { enabled: false },
      codex: { enabled: false },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
      "derived-plugin": {
        extends: "base-plugin",
        label: "Derived Plugin",
      },
    },
  });

  try {
    const cwd = resolve("/tmp/derived-plugin-replace");
    manager.replacePluginProviders([createPluginRegistration("v1")]);
    await manager.warmUpSnapshotForCwd({ cwd });
    const firstClient = manager.getAgentManagerProviderState().clients["derived-plugin"];
    const firstEntry = await manager.getProvider({ cwd, provider: "derived-plugin", wait: false });
    expect(firstEntry.models?.map((m) => m.id)).toEqual(["v1-model"]);

    const state = manager.replacePluginProviders([createPluginRegistration("v2")]);
    expect(state.retiredProviders).toContain("base-plugin");
    expect(state.retiredProviders).toContain("derived-plugin");
    expect(manager.getAgentManagerProviderState().clients["derived-plugin"]).not.toBe(firstClient);

    await manager.warmUpSnapshotForCwd({ cwd });
    const nextEntry = await manager.getProvider({ cwd, provider: "derived-plugin", wait: false });
    expect(nextEntry.models?.map((m) => m.id)).toEqual(["v2-model"]);
    expect(closed).toContain("v1");
  } finally {
    await manager.shutdown();
    manager.destroy();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("authentication invalidation clears persisted on_demand catalog cache", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "paseo-auth-cache-"));
  const cachePath = join(cacheDir, "provider-catalogs.json");
  let accountModel = "account-a-model";
  const createRegistration = (): ProviderRegistration => ({
    id: "on-demand-auth-plugin",
    label: "On-demand auth plugin",
    catalogRefresh: "on_demand",
    getCatalogCacheKey: async () => "host",
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: [],
        onEvent(fn) {
          listener = fn;
          return () => {
            if (listener === fn) listener = undefined;
          };
        },
        async send(input) {
          if (input.type === "catalog") {
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [{ id: accountModel, label: accountModel }],
                modes: [],
              },
            });
          }
        },
        async close() {},
      };
    },
  });
  const overrides = {
    codex: { enabled: false },
    claude: { enabled: false },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
  };
  const manager1 = new ProviderSnapshotManager({
    logger: createTestLogger(),
    catalogCachePath: cachePath,
    providerOverrides: overrides,
  });
  let manager2: ProviderSnapshotManager | undefined;
  try {
    manager1.replacePluginProviders([createRegistration()]);
    const entry1 = await manager1.getProvider({ provider: "on-demand-auth-plugin", wait: true });
    expect(entry1).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "account-a-model" })],
    });

    accountModel = "account-b-model";
    manager1.invalidateProviders(["on-demand-auth-plugin"]);
    await manager1.shutdown();
    manager1.destroy();

    manager2 = new ProviderSnapshotManager({
      logger: createTestLogger(),
      catalogCachePath: cachePath,
      providerOverrides: overrides,
    });
    manager2.replacePluginProviders([createRegistration()]);
    const entry2 = await manager2.getProvider({ provider: "on-demand-auth-plugin", wait: true });
    expect(entry2).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "account-b-model" })],
    });
  } finally {
    await manager2?.shutdown();
    manager2?.destroy();
    await manager1.shutdown();
    manager1.destroy();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("invalidated in-flight on_demand discovery does not overwrite persisted catalog cache", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "paseo-auth-cache-race-"));
  const cachePath = join(cacheDir, "provider-catalogs.json");
  let accountModel = "account-a-model";
  const { promise: catalogStarted, resolve: enteredCatalog } = Promise.withResolvers<void>();
  const { promise: catalogGate, resolve: releaseCatalog } = Promise.withResolvers<void>();
  let pauseNextCatalog = true;
  const createRegistration = (): ProviderRegistration => ({
    id: "on-demand-auth-plugin",
    label: "On-demand auth plugin",
    catalogRefresh: "on_demand",
    getCatalogCacheKey: async () => "host",
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: [],
        onEvent(fn) {
          listener = fn;
          return () => {
            if (listener === fn) listener = undefined;
          };
        },
        async send(input) {
          if (input.type === "catalog") {
            const capturedModel = accountModel;
            if (pauseNextCatalog) {
              pauseNextCatalog = false;
              enteredCatalog();
              await catalogGate;
            }
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [{ id: capturedModel, label: capturedModel }],
                modes: [],
              },
            });
          }
        },
        async close() {},
      };
    },
  });
  const overrides = {
    codex: { enabled: false },
    claude: { enabled: false },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
  };
  const manager1 = new ProviderSnapshotManager({
    logger: createTestLogger(),
    catalogCachePath: cachePath,
    providerOverrides: overrides,
  });
  let manager2: ProviderSnapshotManager | undefined;
  try {
    manager1.replacePluginProviders([createRegistration()]);
    const inFlightRead = manager1.getProvider({ provider: "on-demand-auth-plugin", wait: true });
    await catalogStarted;

    manager1.invalidateProviders(["on-demand-auth-plugin"]);
    accountModel = "account-b-model";
    releaseCatalog();
    await inFlightRead.catch(() => undefined);
    await manager1.shutdown();
    manager1.destroy();

    manager2 = new ProviderSnapshotManager({
      logger: createTestLogger(),
      catalogCachePath: cachePath,
      providerOverrides: overrides,
    });
    manager2.replacePluginProviders([createRegistration()]);
    const entry2 = await manager2.getProvider({ provider: "on-demand-auth-plugin", wait: true });
    expect(entry2).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "account-b-model" })],
    });
  } finally {
    releaseCatalog();
    await manager2?.shutdown();
    manager2?.destroy();
    await manager1.shutdown();
    manager1.destroy();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("invalidateAuthenticationSource refreshes all providers linked to sourceId and leaves others warm", async () => {
  let accountModel = "account-a-model";
  const createPlugin = (id: string, sourceId: string): ProviderRegistration => ({
    id,
    label: id,
    catalogRefresh: "on_demand",
    authentication: { sourceId },
    async connect() {
      let listener: ((event: ProviderEvent) => void) | undefined;
      return {
        version: 1,
        capabilities: [],
        onEvent(fn) {
          listener = fn;
          return () => {
            if (listener === fn) listener = undefined;
          };
        },
        async send(input) {
          if (input.type === "catalog") {
            listener?.({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [{ id: `${id}:${accountModel}`, label: `${id}:${accountModel}` }],
                modes: [],
              },
            });
          }
        },
        async close() {},
      };
    },
  });

  const overrides = {
    codex: { enabled: false },
    claude: { enabled: false },
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
  };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: overrides,
  });

  try {
    manager.replacePluginProviders([
      createPlugin("shared-provider-a", "shared-source"),
      createPlugin("shared-provider-b", "shared-source"),
      createPlugin("unrelated-provider", "other-source"),
    ]);

    const initialA = await manager.getProvider({ provider: "shared-provider-a", wait: true });
    const initialB = await manager.getProvider({ provider: "shared-provider-b", wait: true });
    const initialOther = await manager.getProvider({ provider: "unrelated-provider", wait: true });

    expect(initialA).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "shared-provider-a:account-a-model" })],
    });
    expect(initialB).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "shared-provider-b:account-a-model" })],
    });
    expect(initialOther).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "unrelated-provider:account-a-model" })],
    });

    accountModel = "account-b-model";
    manager.invalidateAuthenticationSource("shared-source");

    const updatedA = await manager.getProvider({ provider: "shared-provider-a", wait: true });
    const updatedB = await manager.getProvider({ provider: "shared-provider-b", wait: true });
    const updatedOther = await manager.getProvider({ provider: "unrelated-provider", wait: true });

    expect(updatedA).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "shared-provider-a:account-b-model" })],
    });
    expect(updatedB).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "shared-provider-b:account-b-model" })],
    });
    // Unrelated provider keeps its cached catalog.
    expect(updatedOther).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ id: "unrelated-provider:account-a-model" })],
    });
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});
test("invalidateAuthenticationSource drops cached usage activity and ignores a probe started before it", async () => {
  let available = true;
  let releaseProbe: (() => void) | undefined;
  let holdNextProbe = false;
  let probes = 0;
  const registration: ProviderRegistration = {
    id: "usage-auth-provider",
    label: "Usage auth provider",
    authentication: { sourceId: "usage-source" },
    async status() {
      probes += 1;
      const result = { available };
      if (holdNextProbe) {
        holdNextProbe = false;
        await new Promise<void>((release) => {
          releaseProbe = release;
        });
      }
      return result;
    },
    async connect() {
      throw new Error("not used");
    },
  };
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: {
      codex: { enabled: false },
      claude: { enabled: false },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
    },
  });
  try {
    manager.replacePluginProviders([registration]);

    // The probe result is cached until the account changes.
    expect(await manager.isProviderActiveForUsage("usage-auth-provider")).toBe(true);
    const probesAfterFirst = probes;
    expect(await manager.isProviderActiveForUsage("usage-auth-provider")).toBe(true);
    expect(probes).toBe(probesAfterFirst);
    expect(manager.invalidateAuthenticationSource("usage-source")).toEqual(["usage-auth-provider"]);
    available = false;
    expect(await manager.isProviderActiveForUsage("usage-auth-provider")).toBe(false);

    // A probe that began before the account changed must not repopulate the cache.
    available = true;
    holdNextProbe = true;
    const stale = manager.isProviderActiveForUsage("usage-auth-provider", { forceRefresh: true });
    await vi.waitFor(() => expect(releaseProbe).toBeDefined(), { timeout: 2_000 });
    manager.invalidateAuthenticationSource("usage-source");
    releaseProbe?.();
    expect(await stale).toBe(true);
    available = false;
    expect(await manager.isProviderActiveForUsage("usage-auth-provider")).toBe(false);
    expect(manager.invalidateAuthenticationSource("unknown-source")).toEqual([]);
  } finally {
    await manager.shutdown();
    manager.destroy();
  }
});

describe("peek", () => {
  test("reads static definition modes without registering the cwd or running probes", async () => {
    const fetchCatalog = vi.fn(async (_options: FetchCatalogOptions) => ({
      models: [] as AgentModelDefinition[],
      modes: [{ id: "discovered", label: "Discovered" }],
    }));
    const isAvailable = vi.fn(async () => true);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        codex: createExtraClient("codex", { fetchCatalog, isAvailable }),
      },
      providerOverrides: {
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
      },
    });
    const [cwd] = createWorkspaceDirectories(1, "peek-static");
    try {
      const result = manager.peek(cwd, "codex");

      expect(result.modes.length).toBeGreaterThan(0);
      expect(fetchCatalog).not.toHaveBeenCalled();
      expect(isAvailable).not.toHaveBeenCalled();

      // Returned modes are detached copies.
      result.modes[0]!.label = "Mutated";
      expect(manager.peek(cwd, "codex").modes[0]!.label).not.toBe("Mutated");

      // Refreshing settings warms every registered workspace target; cwd must not be one of them.
      await manager.refreshSettingsSnapshot({ providers: ["codex"] });
      expect(
        fetchCatalog.mock.calls.some(
          ([options]) => options.scope === "workspace" && options.cwd === cwd,
        ),
      ).toBe(false);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });

  test("prefers ready workspace snapshot modes, falls back to ready global modes, then static modes", async () => {
    const [cwdReady, cwdCold] = createWorkspaceDirectories(2, "peek-precedence");
    const fetchCatalog = vi.fn(async (options: FetchCatalogOptions) => {
      if (options.scope === "workspace" && options.cwd === cwdReady) {
        return {
          models: [] as AgentModelDefinition[],
          modes: [{ id: "ws-mode", label: "Workspace Mode" }],
        };
      }
      return {
        models: [] as AgentModelDefinition[],
        modes: [{ id: "global-mode", label: "Global Mode" }],
      };
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: {
        pi: createExtraClient("pi", {
          fetchCatalog,
          isAvailable: async () => true,
        }),
      },
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
      },
    });
    try {
      await manager.refreshSnapshotForCwd({ cwd: cwdReady, providers: ["pi"] });
      expect(manager.peek(cwdReady, "pi").modes).toEqual([
        { id: "ws-mode", label: "Workspace Mode" },
      ]);

      // Cold workspace has no target and global is not ready yet; static pi modes are [].
      const probesBeforeColdPeek = fetchCatalog.mock.calls.length;
      expect(manager.peek(cwdCold, "pi").modes).toEqual([]);
      expect(fetchCatalog).toHaveBeenCalledTimes(probesBeforeColdPeek);

      // Populate global snapshot; refreshSettingsSnapshot must NOT probe cwdCold as a registered target.
      await manager.refreshSettingsSnapshot({ providers: ["pi"] });
      expect(
        fetchCatalog.mock.calls.some(
          ([options]) => options.scope === "workspace" && options.cwd === cwdCold,
        ),
      ).toBe(false);

      // Cold workspace now falls back to ready global modes without triggering any probe,
      // while the ready workspace continues preferring its workspace-specific modes.
      const probesAfterGlobal = fetchCatalog.mock.calls.length;
      expect(manager.peek(cwdCold, "pi").modes).toEqual([
        { id: "global-mode", label: "Global Mode" },
      ]);
      expect(manager.peek(cwdReady, "pi").modes).toEqual([
        { id: "ws-mode", label: "Workspace Mode" },
      ]);
      expect(fetchCatalog).toHaveBeenCalledTimes(probesAfterGlobal);
    } finally {
      await manager.shutdown();
      manager.destroy();
    }
  });
});

// The fake claude is a shebang script.
describe.skipIf(isPlatform("win32"))("Claude catalog freshness", () => {
  function stopAfterTest(manager: ProviderSnapshotManager): void {
    onTestFinished(async () => {
      await manager.shutdown();
      manager.destroy();
    });
  }

  /** What a Claude client offers a draft, and what a session opened from it changes. */
  function claudeSessionReads(
    client: () => AgentClient,
    draft: (model: string) => AgentSessionConfig,
  ) {
    return {
      async controlKeys(model: string) {
        const { controls } = await client().listControls!(draft(model));
        return controls.map((control) => control.key);
      },
      /** What a new session changes about a requested Fast Mode. */
      async fastModeSessionPatch(model: string) {
        const session = await client().createSession({
          ...draft(model),
          providerOptions: { fast_mode: true },
        });
        await session.close();
        return session.openOptionsPatch;
      },
    };
  }

  /** A registered Claude profile, read the way the app reads it. */
  async function claudeProfile() {
    const configDir = await createTempDir("claude-profile-");
    const claude = await createFakeClaudeExecutable(configDir, ["claude-opus-5-9"]);
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: {
        ...NO_BUILTINS,
        "claude-work": {
          extends: "claude",
          label: "Claude Work",
          command: [claude.path],
          env: { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: "" },
        },
      },
    });
    stopAfterTest(manager);
    const draft = (model: string) => ({ provider: "claude-work", cwd: configDir, model });
    const client = () => manager.getAgentManagerProviderState().clients["claude-work"]!;
    const profileModelIds = (records: ProviderSnapshot["records"]) =>
      records
        .find(({ entry }) => entry.provider === "claude-work")
        ?.entry.models?.map((model) => model.id);
    return {
      claude,
      /** What the app's snapshot request answers, without waiting for discovery. */
      snapshotModelIds: () => profileModelIds(manager.getSnapshot().records),
      nextPushedModelIds() {
        return new Promise<string[] | undefined>((resolvePush) => {
          const listener = ({ current }: { current: ProviderSnapshot }) => {
            manager.off("change", listener);
            resolvePush(profileModelIds(current.records));
          };
          manager.on("change", listener);
        });
      },
      async pickerModelIds() {
        const entry = await manager.getProvider({ provider: "claude-work", wait: true });
        return entry.models?.map((model) => model.id);
      },
      ...claudeSessionReads(client, draft),
      editSettings: (settings: object) =>
        writeFileSync(join(configDir, "settings.json"), JSON.stringify(settings)),
    };
  }

  function claudeModel(
    claudeCodeVersion: string,
    supportsFastMode: boolean,
  ): ClaudeDiscoveryResult {
    return {
      claudeCodeVersion,
      apiProvider: "firstParty",
      models: [
        {
          value: "default",
          resolvedModel: "claude-opus-5-9",
          displayName: "Opus 5.9",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh"],
          supportsFastMode,
        },
      ],
    };
  }

  /** The built-in Claude client with discovery answered by the test. */
  async function scriptedClaude(discoverModels: () => Promise<ClaudeDiscoveryResult>) {
    const configDir = await createTempDir("claude-scripted-");
    const claude = await createFakeClaudeExecutable(configDir, []);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: {
        command: { mode: "replace", argv: [claude.path] },
        env: { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: "" },
      },
      discoverModels,
    });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { ...NO_BUILTINS, claude: { enabled: true } },
      extraClients: { claude: client },
    });
    stopAfterTest(manager);
    return {
      client,
      manager,
      configDir,
      async pickerSupportsFastMode() {
        const entry = await manager.getProvider({ provider: "claude", wait: true });
        const row = entry.models?.find((model) => model.id === "claude-opus-5-9");
        expect(row).toBeDefined();
        return row?.metadata?.supportsFastMode === true;
      },
      ...claudeSessionReads(
        () => client,
        (model) => ({ provider: "claude", cwd: configDir, model }),
      ),
    };
  }

  test("a snapshot read answers from memory and pushes the upgraded catalogue to observers", async () => {
    const profile = await claudeProfile();
    await profile.pickerModelIds();
    await profile.claude.install(["claude-opus-6-0"]);
    const pushed = profile.nextPushedModelIds();

    expect(profile.snapshotModelIds()).toContain("claude-opus-5-9");

    expect(await pushed).toContain("claude-opus-6-0");
  });

  test("a direct catalogue read does not move session controls away from the picker", async () => {
    let discovery = claudeModel("2.1.200", true);
    const claude = await scriptedClaude(async () => discovery);
    expect(await claude.pickerSupportsFastMode()).toBe(true);

    // Default-model selection reads the client directly, without the snapshot manager.
    discovery = claudeModel("2.1.400", false);
    await claude.client.fetchCatalog({ scope: "workspace", cwd: claude.configDir, force: false });

    expect(await claude.pickerSupportsFastMode()).toBe(true);
    expect(await claude.controlKeys("claude-opus-5-9")).toContain("fast_mode");
  });

  test("an upgraded claude reaches the picker, controls and new sessions on the next read", async () => {
    const profile = await claudeProfile();
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.claude.probeCount()).toBe(1);

    await profile.claude.install(["claude-opus-6-0"]);

    expect(await profile.pickerModelIds()).toContain("claude-opus-6-0");
    // The bundled manifest does not know this model, so Fast Mode can only come from discovery.
    expect(await profile.controlKeys("claude-opus-6-0")).toContain("fast_mode");
    expect(await profile.fastModeSessionPatch("claude-opus-6-0")).toEqual({});
  });

  test("a failed probe waits for the next settings edit, and an unchanged catalogue is not re-probed", async () => {
    const profile = await claudeProfile();
    await profile.pickerModelIds();

    await profile.claude.setBroken(true);
    profile.editSettings({ theme: "dark" });
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.claude.probeCount()).toBe(2);
    expect(await profile.controlKeys("claude-opus-5-9")).toContain("fast_mode");

    await profile.claude.setBroken(false);
    profile.editSettings({ theme: "light", verbose: true });
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.pickerModelIds()).toContain("claude-opus-5-9");
    expect(await profile.claude.probeCount()).toBe(3);
  });

  test("an older probe that finishes last changes neither the picker nor the session controls", async () => {
    const older = Promise.withResolvers<void>();
    const olderStarted = Promise.withResolvers<void>();
    let calls = 0;
    const claude = await scriptedClaude(async () => {
      calls += 1;
      // The first probe answers last, with an older version that still had Fast Mode.
      if (calls > 1) return claudeModel("2.1.400", false);
      olderStarted.resolve();
      await older.promise;
      return claudeModel("2.1.200", true);
    });

    const olderRead = claude.manager.getProvider({ provider: "claude", wait: true });
    await olderStarted.promise;
    await claude.manager.refreshSettingsSnapshot({ providers: ["claude"] });
    older.resolve();
    await olderRead;

    expect(await claude.pickerSupportsFastMode()).toBe(false);
    const controlKeys = await claude.controlKeys("claude-opus-5-9");
    expect(controlKeys).toContain("ultracode");
    expect(controlKeys).not.toContain("fast_mode");
    expect(await claude.fastModeSessionPatch("claude-opus-5-9")).toEqual({ fast_mode: false });
  });
});

describe("change notification coalescing", () => {
  const providerOverrides = onlyEnabledProviders(["claude", "codex", "copilot", "pi"]);

  /** A provider whose catalogue arrives after `delayMs`, or never. */
  function catalogAfter(provider: AgentProvider, delayMs: number | "never"): AgentClient {
    return createExtraClient(provider, {
      isAvailable: async () => true,
      fetchCatalog: async () => {
        await (delayMs === "never" ? new Promise(() => {}) : waitForDelay(delayMs));
        return { models: [], modes: [] };
      },
    });
  }

  function createManager(extraClients: Partial<Record<AgentProvider, AgentClient>>) {
    vi.useFakeTimers();
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides,
      extraClients,
    });
    onTestFinished(() => {
      manager.destroy();
      vi.useRealTimers();
    });
    const changes: ProviderSnapshotTransition[] = [];
    manager.on("change", (change) => changes.push(change));
    return { manager, changes };
  }

  function ready(snapshot: ProviderSnapshot): AgentProvider[] {
    return snapshot.records.flatMap(({ entry }) =>
      entry.status === "ready" ? [entry.provider] : [],
    );
  }

  function summarize(changes: ProviderSnapshotTransition[]) {
    return changes.map(({ current }) => ({ cwd: current.cwd, ready: ready(current) }));
  }

  test("notifies once for providers settling together and again for a later one", async () => {
    const { manager, changes } = createManager({
      claude: catalogAfter("claude", 1),
      codex: catalogAfter("codex", 8),
      copilot: catalogAfter("copilot", 15),
      pi: catalogAfter("pi", 1_000),
    });
    const cwd = resolveSnapshotCwd("/tmp/coalesce");
    manager.getSnapshot(cwd);
    await vi.advanceTimersByTimeAsync(40);
    expect(summarize(changes)).toEqual([{ cwd, ready: ["claude", "codex", "copilot"] }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(summarize(changes.slice(1))).toEqual([
      { cwd, ready: ["claude", "codex", "copilot", "pi"] },
    ]);
    expect(changes[1]!.previous).toBe(changes[0]!.current);
  });

  test("gives each target its own window", async () => {
    const { manager, changes } = createManager({
      claude: catalogAfter("claude", "never"),
      codex: catalogAfter("codex", "never"),
      copilot: catalogAfter("copilot", 10),
      pi: catalogAfter("pi", 20),
    });
    const first = resolveSnapshotCwd("/tmp/coalesce-first");
    const second = resolveSnapshotCwd("/tmp/coalesce-second");
    manager.getSnapshot(first);
    await vi.advanceTimersByTimeAsync(20);
    manager.getSnapshot(second);
    // The first window has closed and the second is still open.
    await vi.advanceTimersByTimeAsync(16);
    expect(summarize(changes)).toEqual([{ cwd: first, ready: ["copilot", "pi"] }]);

    await vi.advanceTimersByTimeAsync(20);
    expect(summarize(changes.slice(1))).toEqual([{ cwd: second, ready: ["copilot", "pi"] }]);
  });

  /** Codex is published as ready. `failOnce` then leaves an unpublished error behind. */
  async function publishCodexWithUnstableKey(cwd: string) {
    let keyFails = false;
    const { manager, changes } = createManager({
      claude: catalogAfter("claude", "never"),
      codex: createExtraClient("codex", {
        isAvailable: async () => true,
        getCatalogCacheKey: async () => {
          if (keyFails) throw new Error("key unavailable");
          return "host";
        },
      }),
      copilot: catalogAfter("copilot", "never"),
      pi: catalogAfter("pi", "never"),
    });
    // The other providers never settle, so only the window can publish.
    void manager.warmUpSnapshotForCwd({ cwd });
    await vi.advanceTimersByTimeAsync(25);
    expect(summarize(changes)).toEqual([{ cwd, ready: ["codex"] }]);
    changes.length = 0;
    const failOnce = async () => {
      keyFails = true;
      void manager.warmUpSnapshotForCwd({ cwd });
      await vi.advanceTimersByTimeAsync(0);
      keyFails = false;
    };
    return { manager, changes, failOnce };
  }

  test("skips a change reverted within the window", async () => {
    const cwd = resolveSnapshotCwd("/tmp/coalesce-revert");
    const { manager, changes, failOnce } = await publishCodexWithUnstableKey(cwd);
    await failOnce();
    void manager.warmUpSnapshotForCwd({ cwd });
    await vi.advanceTimersByTimeAsync(25);

    expect(changes).toEqual([]);
  });

  test("publishes a change before a read returns it, so a revert reaches that reader", async () => {
    const cwd = resolveSnapshotCwd("/tmp/coalesce-read");
    const { manager, changes, failOnce } = await publishCodexWithUnstableKey(cwd);
    await failOnce();
    // This read also reloads, which brings codex back.
    const seen = manager.getSnapshot(cwd);
    expect(summarize(changes)).toEqual([{ cwd, ready: [] }]);
    expect(changes[0]!.current).toBe(seen);

    await vi.advanceTimersByTimeAsync(25);
    expect(summarize(changes.slice(1))).toEqual([{ cwd, ready: ["codex"] }]);
    expect(changes[1]!.previous).toBe(seen);
  });

  test("notifies an invalidation at once, carrying the pending change", async () => {
    const { manager, changes } = createManager({
      claude: catalogAfter("claude", "never"),
      codex: catalogAfter("codex", 1),
      copilot: catalogAfter("copilot", "never"),
      pi: catalogAfter("pi", "never"),
    });
    const cwd = resolveSnapshotCwd("/tmp/coalesce-invalidate");
    const initial = manager.getSnapshot(cwd);
    await vi.advanceTimersByTimeAsync(1);
    expect(changes).toEqual([]);

    manager.invalidateProviders(["claude"]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual({
      previous: initial,
      current: manager.getSnapshot(cwd),
      invalidatedProviders: ["claude"],
    });
    expect(ready(changes[0]!.current)).toEqual(["codex"]);

    await vi.advanceTimersByTimeAsync(100);
    expect(changes).toHaveLength(1);
  });

  test("shutdown cancels a pending notification", async () => {
    const { manager, changes } = createManager({
      claude: catalogAfter("claude", "never"),
      codex: catalogAfter("codex", 1),
      copilot: catalogAfter("copilot", "never"),
      pi: catalogAfter("pi", "never"),
    });
    manager.getSnapshot("/tmp/coalesce-shutdown");
    await vi.advanceTimersByTimeAsync(1);

    const stopped = manager.shutdown();
    // Past the window and the grace shutdown gives probes that ignore the abort.
    await vi.advanceTimersByTimeAsync(10_000);
    await stopped;
    expect(changes).toEqual([]);
  });
});

describe("ProviderSnapshotManager provider order", () => {
  const duplicate = (base: string, order?: number) => ({
    extends: base,
    label: `Another ${base}`,
    enabled: false,
    ...(order === undefined ? {} : { order }),
  });

  /** Every provider is off unless a test turns it on, so listing probes nothing. */
  function createManager(
    providerOverrides: ConstructorParameters<
      typeof ProviderSnapshotManager
    >[0]["providerOverrides"] = {},
    extraClients: ConstructorParameters<typeof ProviderSnapshotManager>[0]["extraClients"] = {},
  ): ProviderSnapshotManager {
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { ...onlyEnabledProviders([]), ...providerOverrides },
      extraClients,
    });
    onTestFinished(() => manager.destroy());
    return manager;
  }

  /** The built-ins as listed, each given duplicate directly after its original. */
  function builtinsWith(duplicates: Record<string, string[]>): string[] {
    return BUILTIN_PROVIDER_IDS.flatMap((id) => [id, ...(duplicates[id] ?? [])]);
  }

  function builtinsWithout(...moved: string[]): string[] {
    return BUILTIN_PROVIDER_IDS.filter((id) => !moved.includes(id));
  }

  async function listedIds(manager: ProviderSnapshotManager): Promise<string[]> {
    const entries = await manager.listProviders({ cwd: "/tmp/project", wait: true });
    return entries.map((entry) => entry.provider);
  }

  function haikuClient(provider: string) {
    const fetches = { count: 0 };
    const client = createExtraClient(provider, {
      isAvailable: async () => true,
      fetchCatalog: async () => {
        fetches.count += 1;
        return {
          models: [{ provider, id: "claude-haiku-test", label: "Haiku", isDefault: true }],
          modes: [],
        };
      },
    });
    return { client, fetches };
  }

  test("a list with no order and no duplicate keeps built-ins first, then config file order", async () => {
    const manager = createManager({
      zed: { extends: "acp", label: "Zed", command: ["zed"], enabled: false },
      aardvark: { extends: "acp", label: "Aardvark", command: ["aardvark"], enabled: false },
    });

    expect(await listedIds(manager)).toEqual([...BUILTIN_PROVIDER_IDS, "zed", "aardvark"]);
  });

  test("lists providers that have an order first, by that order", async () => {
    const manager = createManager({
      copilot: { enabled: false, order: 1 },
      codex: { enabled: false, order: 2 },
      zed: { extends: "acp", label: "Zed", command: ["zed"], enabled: false, order: 2 },
    });

    expect(await listedIds(manager)).toEqual([
      "copilot",
      "codex",
      "zed",
      ...builtinsWithout("copilot", "codex"),
    ]);
  });

  test("lists a duplicate directly after its original", async () => {
    const manager = createManager({
      "claude-work": duplicate("claude"),
      "my-agent": { extends: "acp", label: "Mine", command: ["mine"], enabled: false },
      "codex-work": duplicate("codex"),
      "claude-home": duplicate("claude"),
    });

    expect(await listedIds(manager)).toEqual([
      ...builtinsWith({ claude: ["claude-work", "claude-home"], codex: ["codex-work"] }),
      "my-agent",
    ]);
  });

  test("an order places a duplicate, and one without an order still follows the original", async () => {
    const manager = createManager({
      codex: { enabled: false, order: 1 },
      "claude-first": duplicate("claude", 0),
      "claude-work": duplicate("claude"),
      "codex-work": duplicate("codex"),
    });

    const unordered = builtinsWith({ claude: ["claude-work"], codex: ["codex-work"] }).filter(
      (id) => id !== "codex" && id !== "codex-work",
    );
    expect(await listedIds(manager)).toEqual(["claude-first", "codex", "codex-work", ...unordered]);
  });

  // The id a lookup past the end of the list would read.
  test("lists a duplicate named `undefined` after an original that is listed last", async () => {
    const last = BUILTIN_PROVIDER_IDS.at(-1)!;
    const manager = createManager({ undefined: duplicate(last) });

    expect(await listedIds(manager)).toEqual(builtinsWith({ [last]: ["undefined"] }));
  });

  test("lists a plugin provider's duplicate after it once the plugin registers", async () => {
    const manager = createManager({
      "my-agent": { extends: "acp", label: "Mine", command: ["mine"], enabled: false },
      "studio-work": duplicate("studio"),
    });

    manager.replacePluginProviders([
      {
        id: "studio",
        label: "Studio",
        async connect() {
          throw new Error("not opened by this test");
        },
      },
    ]);
    const entries = manager.getSnapshot("/tmp/project").records.map(({ entry }) => entry.provider);

    expect(entries).toEqual([...BUILTIN_PROVIDER_IDS, "studio", "studio-work", "my-agent"]);
  });

  test("a new order applies to every list without reloading a provider", async () => {
    const claude = haikuClient("claude");
    const codex = haikuClient("codex");
    const manager = createManager(
      { claude: { enabled: true }, codex: { enabled: true } },
      { claude: claude.client, codex: codex.client },
    );
    await listedIds(manager);

    const agentProviders = manager.applyMutableProviderConfig({
      codex: { enabled: true, order: 0 },
      claude: { enabled: true, order: 1 },
    });

    expect((await listedIds(manager)).slice(0, 2)).toEqual(["codex", "claude"]);
    expect(Object.keys(agentProviders.clients)).toEqual(["codex", "claude"]);
    expect([claude.fetches.count, codex.fetches.count]).toEqual([1, 1]);
  });

  test("automatic metadata generation stays on the same provider after a reorder", async () => {
    const manager = createManager(
      { claude: { enabled: true }, "claude-work": { ...duplicate("claude", 0), enabled: true } },
      {
        claude: haikuClient("claude").client,
        "claude-work": haikuClient("claude-work").client,
      },
    );

    const choices = await resolveStructuredGenerationProviders({
      cwd: "/tmp/project",
      providerSnapshotManager: manager,
    });

    expect((await listedIds(manager))[0]).toBe("claude-work");
    expect(choices[0]).toEqual({ provider: "claude", model: "claude-haiku-test" });
  });

  test("automatic metadata generation stays on its provider when a duplicate lists before it", async () => {
    const manager = createManager(
      { copilot: { enabled: true }, "claude-work": { ...duplicate("claude"), enabled: true } },
      {
        copilot: haikuClient("copilot").client,
        "claude-work": haikuClient("claude-work").client,
      },
    );

    const choices = await resolveStructuredGenerationProviders({
      cwd: "/tmp/project",
      providerSnapshotManager: manager,
    });

    expect(choices[0]).toEqual({ provider: "copilot", model: "claude-haiku-test" });
  });
});
