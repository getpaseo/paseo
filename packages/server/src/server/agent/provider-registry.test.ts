import { beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type {
  AgentClient,
  AgentDraftControls,
  AgentModelDefinition,
  AgentMode,
  AgentSessionConfig,
  ProviderCatalog,
} from "./agent-sdk-types.js";

const CLAUDE_CUSTOM_THINKING_FIELDS = {
  thinkingOptions: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High", isDefault: true },
    { id: "max", label: "Max" },
  ],
  defaultThinkingOptionId: "high",
} satisfies Partial<AgentModelDefinition>;

const mockState = vi.hoisted(() => {
  interface ConstructorEntry {
    runtimeSettings?: unknown;
    workspaceGitService?: unknown;
    providerInstance?: unknown;
    commandsRpcType?: unknown;
  }

  return {
    constructorArgs: {
      claude: [] as ConstructorEntry[],
      codex: [] as ConstructorEntry[],
      copilot: [] as ConstructorEntry[],
      cursor: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      trae: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      kimi: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      pi: [] as ConstructorEntry[],
      genericAcp: [] as Array<{
        command: string[];
        env?: Record<string, string>;
        providerId?: string;
        label?: string;
      }>,
    },
    isCommandAvailable: vi.fn(async (_command: string) => false),
    runtimeModels: new Map<string, AgentModelDefinition[]>(),
    cursorListFeaturesConfigs: [] as AgentSessionConfig[],
    codexNativeArchiveCalls: [] as Array<{ state: "archive" | "restore"; handle: unknown }>,
    reset() {
      this.constructorArgs.claude = [];
      this.constructorArgs.codex = [];
      this.constructorArgs.copilot = [];
      this.constructorArgs.cursor = [];
      this.constructorArgs.trae = [];
      this.constructorArgs.kimi = [];
      this.constructorArgs.pi = [];
      this.constructorArgs.genericAcp = [];
      this.isCommandAvailable.mockReset();
      this.isCommandAvailable.mockImplementation(async (_command: string) => false);
      this.runtimeModels.clear();
      this.cursorListFeaturesConfigs = [];
      this.codexNativeArchiveCalls = [];
    },
  };
});

vi.mock("../../executable-resolution/executable-resolution.js", () => ({
  isCommandAvailable: mockState.isCommandAvailable,
}));

vi.mock("./providers/claude/agent.js", async () => {
  const { resolveConfiguredClaudeModel } = await import("./providers/claude/models.js");
  return {
    ClaudeAgentClient: class ClaudeAgentClient {
      readonly capabilities = {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      };
      readonly provider = "claude";
      readonly runtimeSettings?: unknown;
      // Stands in for the real login command, which resolves from these runtime settings.
      readonly login = { resolve: async () => this.runtimeSettings };

      constructor(options: { runtimeSettings?: unknown }) {
        this.runtimeSettings = options.runtimeSettings;
        mockState.constructorArgs.claude.push({
          runtimeSettings: options.runtimeSettings,
        });
      }

      async createSession(): Promise<never> {
        throw new Error("not implemented");
      }

      async resumeSession(): Promise<never> {
        throw new Error("not implemented");
      }

      async fetchCatalog(): Promise<ProviderCatalog> {
        return {
          models: mockState.runtimeModels.get(this.provider) ?? [],
          modes: [],
        };
      }

      resolveConfiguredModel(model: AgentModelDefinition): AgentModelDefinition {
        return resolveConfiguredClaudeModel(model);
      }

      async isAvailable(): Promise<boolean> {
        const command: { mode?: string; argv?: string[] } | undefined =
          typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
            ? Reflect.get(this.runtimeSettings, "command")
            : undefined;
        if (command?.mode === "replace") {
          const { isCommandAvailable } =
            await import("../../executable-resolution/executable-resolution.js");
          return await isCommandAvailable(command.argv?.[0] ?? "");
        }
        return true;
      }
    },
  };
});

vi.mock("./providers/codex-app-server-agent.js", () => ({
  CodexAppServerAgentClient: class CodexAppServerAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "codex";
    readonly runtimeSettings?: unknown;

    constructor(
      _logger: unknown,
      runtimeSettings?: unknown,
      deps?: { workspaceGitService?: unknown; providerInstance?: unknown },
    ) {
      this.runtimeSettings = runtimeSettings;
      mockState.constructorArgs.codex.push({
        runtimeSettings,
        workspaceGitService: deps?.workspaceGitService,
        providerInstance: deps?.providerInstance,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async archiveNativeSession(handle: unknown): Promise<void> {
      mockState.codexNativeArchiveCalls.push({ state: "archive", handle });
    }

    async unarchiveNativeSession(handle: unknown): Promise<void> {
      mockState.codexNativeArchiveCalls.push({ state: "restore", handle });
    }

    async isAvailable(): Promise<boolean> {
      const command: { mode?: string; argv?: string[] } | undefined =
        typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
          ? Reflect.get(this.runtimeSettings, "command")
          : undefined;
      if (command?.mode === "replace") {
        const { isCommandAvailable } =
          await import("../../executable-resolution/executable-resolution.js");
        return await isCommandAvailable(command.argv?.[0] ?? "");
      }
      return true;
    }
  },
}));

vi.mock("./providers/copilot-acp-agent.js", () => ({
  CopilotACPAgentClient: class CopilotACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "copilot";
    readonly runtimeSettings?: unknown;

    constructor(options: { runtimeSettings?: unknown }) {
      this.runtimeSettings = options.runtimeSettings;
      mockState.constructorArgs.copilot.push({
        runtimeSettings: options.runtimeSettings,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      const command: { mode?: string; argv?: string[] } | undefined =
        typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
          ? Reflect.get(this.runtimeSettings, "command")
          : undefined;
      if (command?.mode === "replace") {
        const { isCommandAvailable } =
          await import("../../executable-resolution/executable-resolution.js");
        return await isCommandAvailable(command.argv?.[0] ?? "");
      }
      return true;
    }
  },
}));

vi.mock("./providers/pi/agent.js", () => ({
  PiRpcAgentClient: class PiRpcAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "pi";
    readonly runtimeSettings?: unknown;

    constructor(options: {
      runtimeSettings?: unknown;

      commandsRpcType?: unknown;
    }) {
      this.runtimeSettings = options.runtimeSettings;
      const entry: ConstructorEntry = {
        runtimeSettings: options.runtimeSettings,
      };
      if (options.commandsRpcType !== undefined) {
        entry.commandsRpcType = options.commandsRpcType;
      }
      mockState.constructorArgs.pi.push(entry);
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/generic-acp-agent.js", () => ({
  GenericACPAgentClient: class GenericACPAgentClient {
    capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: {
      command: string[];
      env?: Record<string, string>;
      providerId?: string;
      label?: string;
    }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.genericAcp.push({
        command: options.command,
        env: options.env,
        providerId: options.providerId,
        label: options.label,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/cursor-acp-agent.js", () => ({
  CursorACPAgentClient: class CursorACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.cursor.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
      mockState.cursorListFeaturesConfigs.push(config);
      return {
        options: config.providerOptions ?? {},
        controls: [
          {
            type: "select",
            key: "fast",
            label: "Fast",
            defaultValue: "false",
            choices: [{ value: "false", label: "Off" }],
          },
        ],
      };
    }
  },
}));

vi.mock("./providers/trae-acp-agent.js", () => ({
  TraeACPAgentClient: class TraeACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.trae.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/kimi-acp-agent.js", () => ({
  KimiACPAgentClient: class KimiACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.kimi.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

import { ProviderOverridesSchema } from "@getpaseo/protocol/provider-config";
import {
  AGENT_PROVIDER_DEFINITIONS,
  buildProviderRegistry,
  createAllClients,
} from "./provider-registry.js";
import { FakeOmp } from "./providers/omp/test-utils/fake-omp.js";

const logger = createTestLogger();

beforeEach(() => {
  mockState.reset();
});

test("builds registry with no overrides — same as built-in count", () => {
  const registry = buildProviderRegistry(logger);

  expect(Object.keys(registry)).toHaveLength(AGENT_PROVIDER_DEFINITIONS.length);
});

test("includes mock provider only for development builds", () => {
  expect(buildProviderRegistry(logger).mock).toBeUndefined();
  expect(buildProviderRegistry(logger, { isDev: false }).mock).toBeUndefined();

  const registry = buildProviderRegistry(logger, { isDev: true });

  expect(registry.mock).toMatchObject({
    id: "mock",
    label: "Mock Load Test",
    defaultModeId: "load-test",
  });
});

test("built-in override applies command", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["/opt/custom-claude", "--verbose"],
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: {
        mode: "replace",
        argv: ["/opt/custom-claude", "--verbose"],
      },
      env: undefined,
    },
  });
});

test("built-in override applies env", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        env: {
          CLAUDE_CONFIG_DIR: "/tmp/claude",
        },
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: undefined,
      env: {
        CLAUDE_CONFIG_DIR: "/tmp/claude",
      },
    },
  });
});

test("OMP is a disabled built-in backed by the real OMP adapter", async () => {
  const omp = new FakeOmp();
  const registry = buildProviderRegistry(logger, { ompRuntime: omp });

  expect(registry.omp).toMatchObject({
    id: "omp",
    label: "Oh My Pi",
    enabled: false,
    derivedFromProviderId: null,
  });
  const client = registry.omp.createClient(logger);
  expect(client.provider).toBe("omp");
  const session = await client.createSession({ provider: "omp", cwd: "/tmp/registry-omp" });
  expect(omp.recordedLaunches).toEqual([
    expect.objectContaining({
      cwd: "/tmp/registry-omp",
      protocolMode: "rpc-ui",
      argv: ["omp", "--mode", "rpc-ui", "--approval-mode", "yolo"],
    }),
  ]);
  await session.close();
});

test("OMP can be enabled without custom provider boilerplate", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      omp: { enabled: true },
    },
  });

  expect(registry.omp.enabled).toBe(true);
});

test("new provider extending claude appears in registry", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      zai: {
        extends: "claude",
        label: "ZAI",
        description: "Claude with ZAI defaults",
      },
    },
  });

  expect(registry.zai).toBeDefined();
  expect(registry.zai.label).toBe("ZAI");
  expect(registry.zai.description).toBe("Claude with ZAI defaults");
  expect(registry.zai.createClient(logger).provider).toBe("zai");
});

test("a profile extending claude logs in with the profile's environment", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "claude-work": {
        extends: "claude",
        label: "Claude Work",
        env: { CLAUDE_CONFIG_DIR: "/tmp/claude-work" },
      },
    },
  });

  const client = registry["claude-work"].createClient(logger);

  await expect(client.login?.resolve()).resolves.toMatchObject({
    env: { CLAUDE_CONFIG_DIR: "/tmp/claude-work" },
  });
});

test("new provider extending codex archives and unarchives its native sessions", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: { "my-codex": { extends: "codex", label: "My Codex" } },
  });
  const client = registry["my-codex"].createClient(logger);
  const handle = { provider: "my-codex", sessionId: "thread-1", nativeHandle: "thread-1" };

  await client.archiveNativeSession?.(handle);
  await client.unarchiveNativeSession?.(handle);

  expect(mockState.codexNativeArchiveCalls).toEqual([
    { state: "archive", handle: { ...handle, provider: "codex" } },
    { state: "restore", handle: { ...handle, provider: "codex" } },
  ]);
});

test("launch-wrap support comes from the provider contract and follows extends", () => {
  const registry = buildProviderRegistry(logger, {
    isDev: true,
    providerOverrides: {
      "my-claude": { extends: "claude", label: "My Claude" },
      "my-acp": { extends: "acp", label: "My ACP", command: ["my-acp", "--acp"] },
    },
  });

  const support = Object.fromEntries(
    Object.keys(registry).map((id) => [id, registry[id].createClient(logger).supportsLaunchWrap]),
  );
  expect(support).toEqual({
    claude: true,
    codex: true,
    copilot: true,
    opencode: true,
    pi: true,
    omp: true,
    mock: false,
    "mock-slow": false,
    "my-claude": true,
    "my-acp": true,
  });
});

test("built-in OMP override keeps the real OMP adapter enabled and launchable", async () => {
  const omp = new FakeOmp(["custom-omp"]);
  const registry = buildProviderRegistry(logger, {
    ompRuntime: omp,
    providerOverrides: {
      omp: {
        label: "OMP",
        command: ["omp"],
        params: {
          sessionDir: "~/.omp/agent/sessions",
        },
      },
    },
  });

  const client = registry.omp.createClient(logger);
  const session = await client.createSession({ provider: "omp", cwd: "/tmp/registry-override" });
  expect(client.provider).toBe("omp");
  expect(omp.recordedLaunches[0]?.argv).toEqual([
    "custom-omp",
    "--mode",
    "rpc-ui",
    "--approval-mode",
    "yolo",
  ]);
  await session.close();
});

test("new provider extending acp uses GenericACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "my-agent": {
        extends: "acp",
        label: "My Agent",
        command: ["my-agent", "--acp"],
        env: {
          ACP_TOKEN: "secret",
        },
      },
    },
  });

  expect(registry["my-agent"].createClient(logger).provider).toBe("my-agent");
  expect(mockState.constructorArgs.genericAcp).toEqual([
    {
      command: ["my-agent", "--acp"],
      env: {
        ACP_TOKEN: "secret",
      },
      providerId: "my-agent",
      label: "My Agent",
    },
    {
      command: ["my-agent", "--acp"],
      env: {
        ACP_TOKEN: "secret",
      },
      providerId: "my-agent",
      label: "My Agent",
    },
  ]);
});

test("ACP provider configuration retains opaque options", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "no-mcp-acp": {
        extends: "acp",
        label: "No MCP ACP",
        command: ["no-mcp-acp", "serve"],
        options: { supportsMcpServers: false },
      },
    },
  });
  expect(registry["no-mcp-acp"].configuration?.providerOptions).toEqual({
    supportsMcpServers: false,
  });
});

test("a saved legacy Codex Fast preference wins over a configured service_tier default", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: { codex: { options: { service_tier: "default", plan_mode: false } } },
  });
  const client = registry.codex.createClient(logger);

  // The manager hands the registry a pre-v0.10 record's `fast_mode` already converted.
  expect(client.effectiveOptions?.({ service_tier: "fast" })).toEqual({
    service_tier: "fast",
    plan_mode: false,
  });
  expect(client.effectiveOptions?.({})).toEqual({ service_tier: "default", plan_mode: false });
});

test("a configured legacy Codex Fast default supplies the service_tier default", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: { codex: { options: { fast_mode: true } } },
  });
  const client = registry.codex.createClient(logger);

  // Removing an agent's own speed falls back to the configured Fast.
  expect(client.effectiveOptions?.({})).toEqual({ service_tier: "fast" });
  expect(client.effectiveOptions?.({ service_tier: "default" })).toEqual({
    service_tier: "default",
  });
});

test("cursor provider extending acp uses CursorACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      cursor: {
        extends: "acp",
        label: "Cursor",
        command: ["cursor-agent", "acp"],
        env: {
          CURSOR_AGENT_LOG: "debug",
        },
      },
    },
  });

  expect(registry.cursor.createClient(logger).provider).toBe("cursor");
  expect(mockState.constructorArgs.cursor).toEqual([
    {
      command: ["cursor-agent", "acp"],
      env: {
        CURSOR_AGENT_LOG: "debug",
      },
    },
    {
      command: ["cursor-agent", "acp"],
      env: {
        CURSOR_AGENT_LOG: "debug",
      },
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test("wrapped cursor client lists ACP controls through the inner provider", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      cursor: {
        extends: "acp",
        label: "Cursor",
        command: ["cursor-agent", "acp"],
      },
    },
  });

  const client = registry.cursor.createClient(logger);

  await expect(
    client.listControls?.({
      provider: "cursor",
      cwd: "/tmp/cursor",
    }),
  ).resolves.toEqual({
    controls: [
      {
        type: "select",
        key: "fast",
        label: "Fast",
        defaultValue: "false",
        choices: [{ value: "false", label: "Off" }],
      },
    ],
    options: {},
  });
  expect(mockState.cursorListFeaturesConfigs).toEqual([
    {
      provider: "acp",
      cwd: "/tmp/cursor",
    },
  ]);
});

test("traecli provider extending acp uses TraeACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      traecli: {
        extends: "acp",
        label: "TRAE CLI",
        command: ["traecli", "acp", "serve"],
      },
    },
  });

  expect(registry.traecli.createClient(logger).provider).toBe("traecli");
  expect(mockState.constructorArgs.trae).toEqual([
    {
      command: ["traecli", "acp", "serve"],
      env: undefined,
    },
    {
      command: ["traecli", "acp", "serve"],
      env: undefined,
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test("kimi provider extending acp uses KimiACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      kimi: {
        extends: "acp",
        label: "Kimi Code CLI",
        command: ["kimi", "acp"],
      },
    },
  });

  expect(registry.kimi.createClient(logger).provider).toBe("kimi");
  expect(mockState.constructorArgs.kimi).toEqual([
    {
      command: ["kimi", "acp"],
      env: undefined,
    },
    {
      command: ["kimi", "acp"],
      env: undefined,
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test('extends: "acp" without command throws', () => {
  expect(() =>
    buildProviderRegistry(logger, {
      providerOverrides: {
        "my-agent": {
          extends: "acp",
          label: "My Agent",
        },
      },
    }),
  ).toThrowError("ACP provider 'my-agent' requires a command");
});

test("custom provider without label throws", () => {
  expect(() =>
    buildProviderRegistry(logger, {
      providerOverrides: {
        zai: {
          extends: "claude",
        },
      },
    }),
  ).toThrowError("Custom provider 'zai' requires a label");
});

test("enabled: false keeps provider metadata in registry", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        enabled: false,
      },
    },
  });

  expect(registry.claude).toMatchObject({
    id: "claude",
    label: "Claude",
    description: "Anthropic's multi-tool assistant with MCP support, streaming, and deep reasoning",
    defaultModeId: "auto",
    enabled: false,
  });
  expect(registry.claude.modes).toEqual(
    AGENT_PROVIDER_DEFINITIONS.find((definition) => definition.id === "claude")?.modes,
  );
  expect(registry.codex.enabled).toBe(true);
});

test("enabled: false still produces a client (enabled gate is enforced elsewhere)", () => {
  const clients = createAllClients(logger, {
    providerOverrides: {
      claude: {
        enabled: false,
      },
    },
  });

  expect(clients.claude).toBeDefined();
  expect(mockState.constructorArgs.claude.length).toBeGreaterThan(0);
  expect(clients.codex).toBeDefined();
});

test("provider override command can be PATH-resolved and still report available", async () => {
  mockState.isCommandAvailable.mockResolvedValue(true);

  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["claude", "--flag"],
      },
    },
  });

  await expect(registry.claude.createClient(logger).isAvailable()).resolves.toBe(true);
  expect(mockState.isCommandAvailable).toHaveBeenCalledWith("claude");
});

test("disallowedTools flows through to runtime settings", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        disallowedTools: ["WebSearch", "WebFetch"],
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: undefined,
      env: undefined,
      disallowedTools: ["WebSearch", "WebFetch"],
    },
  });
});

test("derived provider inherits and merges disallowedTools from base", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        disallowedTools: ["WebSearch"],
      },
      zai: {
        extends: "claude",
        label: "ZAI",
        disallowedTools: ["ComputerUse"],
      },
    },
  });

  const zaiArgs = mockState.constructorArgs.claude.find((entry) => {
    const disallowedTools: string[] | undefined =
      typeof entry.runtimeSettings === "object" && entry.runtimeSettings !== null
        ? Reflect.get(entry.runtimeSettings, "disallowedTools")
        : undefined;
    return Array.isArray(disallowedTools) && disallowedTools.includes("ComputerUse");
  });
  expect(zaiArgs).toBeDefined();
  const zaiDisallowedTools: string[] =
    typeof zaiArgs!.runtimeSettings === "object" && zaiArgs!.runtimeSettings !== null
      ? Reflect.get(zaiArgs!.runtimeSettings, "disallowedTools")
      : [];
  expect(zaiDisallowedTools).toEqual(["WebSearch", "ComputerUse"]);
});

test("extension inherits base override — override claude command, zai extends claude gets overridden command", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["/opt/custom-claude"],
      },
      zai: {
        extends: "claude",
        label: "ZAI",
      },
    },
  });

  expect(mockState.constructorArgs.claude).toHaveLength(2);
  expect(
    mockState.constructorArgs.claude.every((entry) => {
      const command: { argv?: string[] } | undefined =
        typeof entry.runtimeSettings === "object" && entry.runtimeSettings !== null
          ? Reflect.get(entry.runtimeSettings, "command")
          : undefined;
      return command?.argv?.[0] === "/opt/custom-claude";
    }),
  ).toBe(true);
});

describe("model merging", () => {
  test("profile models replace runtime models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-fast",
              label: "Profile Fast",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["profile-fast"]);
  });

  test("profile models exclude runtime models entirely", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "shared-model",
        label: "Runtime Label",
      },
      {
        provider: "codex",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "shared-model",
        label: "Profile Label",
      },
    ]);
  });

  test("profile isDefault preserved without runtime models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
      },
    ]);
  });

  test("profile thinking option default is normalized onto the model", async () => {
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
              thinkingOptions: [
                { id: "off", label: "Off" },
                { id: "max", label: "Max", isDefault: true },
              ],
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
        thinkingOptions: [
          { id: "off", label: "Off" },
          { id: "max", label: "Max", isDefault: true },
        ],
        defaultThinkingOptionId: "max",
      },
    ]);
  });

  test("additional models append to runtime models", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-fast",
              label: "Profile Fast",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
      {
        provider: "claude",
        id: "profile-fast",
        label: "Profile Fast",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("built-in Claude profile models replace runtime models (issue #1299)", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-model",
        label: "Runtime Model",
      },
      {
        provider: "claude",
        id: "shared-model",
        label: "Runtime Label",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
            {
              id: "profile-model",
              label: "Profile Model",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "shared-model",
        label: "Profile Label",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
      {
        provider: "claude",
        id: "profile-model",
        label: "Profile Model",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("additional models merge onto profile replacement models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-curated",
              label: "Profile Curated",
            },
          ],
          additionalModels: [
            {
              id: "profile-extra",
              label: "Profile Extra",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["profile-curated", "profile-extra"]);
  });

  test("additional models override matching runtime models in place", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "shared-model",
        label: "Runtime Label",
        description: "Runtime description",
        metadata: {
          source: "runtime",
        },
      },
      {
        provider: "claude",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "shared-model",
        label: "Profile Label",
        description: "Runtime description",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
        metadata: {
          source: "runtime",
        },
      },
      {
        provider: "claude",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);
  });

  test("additional model default overrides runtime default", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
      {
        provider: "claude",
        id: "runtime-other",
        label: "Runtime Other",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: false,
      },
      {
        provider: "claude",
        id: "runtime-other",
        label: "Runtime Other",
        isDefault: false,
      },
      {
        provider: "claude",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("no profile models — runtime models returned as-is", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger);
    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);
  });

  test("Claude configured models can override or disable inferred thinking options", async () => {
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            { id: "custom-defaults", label: "Defaults" },
            { id: "claude-sonnet-5", label: "Known" },
            { id: "claude-opus-5", label: "Disabled", thinkingOptions: [] },
            {
              id: "custom-explicit",
              label: "Explicit",
              thinkingOptions: [{ id: "bespoke", label: "Bespoke", isDefault: true }],
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.find((model) => model.id === "custom-defaults")).toMatchObject(
      CLAUDE_CUSTOM_THINKING_FIELDS,
    );
    expect(
      models
        .find((model) => model.id === "claude-sonnet-5")
        ?.thinkingOptions?.map((option) => option.id),
    ).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    expect(models.find((model) => model.id === "claude-opus-5")?.thinkingOptions).toEqual([]);
    expect(models.find((model) => model.id === "custom-explicit")).toMatchObject({
      thinkingOptions: [{ id: "bespoke", label: "Bespoke", isDefault: true }],
      defaultThinkingOptionId: "bespoke",
    });
  });

  test("built-in createClient().fetchCatalog() honors profile model replacement (issue #579)", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-fast",
              label: "Profile Fast",
              isDefault: true,
            },
          ],
        },
      },
    });

    const client = registry.codex.createClient(logger);
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["profile-fast"]);
    expect(catalog.models.find((model) => model.isDefault)?.id).toBe("profile-fast");
  });

  test("built-in createClient().fetchCatalog() honors additionalModels default (issue #579)", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const client = registry.claude.createClient(logger);
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    const defaultModel = catalog.models.find((model) => model.isDefault) ?? catalog.models[0];
    expect(defaultModel?.id).toBe("profile-default");
  });

  test("explicit additional models override hidden compatibility entries", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "claude-fable-5[1m]",
        label: "Fable 5",
        isSelectable: false,
      },
    ]);
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [{ id: "claude-fable-5[1m]", label: "Gateway Fable 5" }],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      expect.objectContaining({
        id: "claude-fable-5[1m]",
        label: "Gateway Fable 5",
        isSelectable: true,
        defaultThinkingOptionId: "high",
      }),
    ]);
  });

  test("built-in Claude models override replaces hardcoded first-party models (issue #1299)", async () => {
    mockState.runtimeModels.set("claude", [
      { provider: "claude", id: "claude-opus-4-8", label: "Opus 4.8", isDefault: true },
      { provider: "claude", id: "claude-opus-4-7", label: "Opus 4.7" },
      { provider: "claude", id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
      { provider: "claude", id: "claude-haiku-4-5", label: "Haiku 4.5" },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            { id: "MiniMax-M2.7", label: "MiniMax-M2.7" },
            { id: "MiniMax-M3", label: "MiniMax-M3", isDefault: true },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["MiniMax-M2.7", "MiniMax-M3"]);
    expect(models.find((model) => model.isDefault)?.id).toBe("MiniMax-M3");
  });
});

describe("fetchCatalog", () => {
  test("returns merged models and modes from fetchCatalog", async () => {
    mockState.runtimeModels.set("codex", [
      { provider: "codex", id: "codex-runtime", label: "Codex Runtime" },
    ]);

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["codex-runtime"]);
    expect(catalog.modes).toEqual([]);
  });

  test("replacement models skip runtime model discovery but preserve additionalModels", async () => {
    mockState.runtimeModels.set("codex", [
      { provider: "codex", id: "codex-runtime", label: "Codex Runtime" },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [{ id: "profile-model", label: "Profile Model" }],
          additionalModels: [{ id: "extra-model", label: "Extra Model" }],
        },
      },
    });

    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["profile-model", "extra-model"]);
  });

  test("replacement models still resolve the provider's capability-aware default mode", async () => {
    const resolveDefaultModeId = vi.fn(async () => "default");
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      resolveDefaultModeId,
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: { models: [{ id: "profile-model", label: "Profile Model" }] },
      },
    });

    const catalog = await registry.codex.fetchCatalog(
      { scope: "workspace", cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(catalog.defaultModeId).toBe("default");
    expect(resolveDefaultModeId).toHaveBeenCalledWith({
      config: { provider: "codex", cwd: "/tmp/catalog" },
    });
  });

  test("additionalModels can override replacement model fields", async () => {
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [{ id: "shared-model", label: "Profile Label" }],
          additionalModels: [{ id: "shared-model", label: "Additional Label" }],
        },
      },
    });

    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models).toEqual([
      {
        provider: "codex",
        id: "shared-model",
        label: "Additional Label",
      },
    ]);
  });

  test("uses injected client instead of base client when provided", async () => {
    const injectedModels: AgentModelDefinition[] = [
      { provider: "codex", id: "injected-model", label: "Injected Model" },
    ];
    const injectedModes: AgentMode[] = [{ id: "agent", label: "Agent" }];
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      fetchCatalog: vi.fn(async () => ({ models: injectedModels, modes: injectedModes })),
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog(
      { cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(injectedClient.fetchCatalog).toHaveBeenCalledTimes(1);
    expect(catalog.models.map((model) => model.id)).toEqual(["injected-model"]);
    expect(catalog.modes).toEqual(injectedModes);
  });

  test("uses injected client fetchCatalog when available", async () => {
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      fetchCatalog: vi.fn(async () => ({
        models: [{ provider: "codex", id: "catalog-model", label: "Catalog Model" }],
        modes: [{ id: "ask", label: "Ask" }],
      })),
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog(
      { cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(injectedClient.fetchCatalog).toHaveBeenCalledTimes(1);
    expect(catalog.models.map((model) => model.id)).toEqual(["catalog-model"]);
    expect(catalog.modes.map((mode) => mode.id)).toEqual(["ask"]);
  });

  test("preserves OpenCode runtime hex colorTier while inheriting static permissionTier", async () => {
    const injectedClient = {
      provider: "opencode",
      capabilities: {},
      fetchCatalog: vi.fn(async () => ({
        models: [{ provider: "opencode", id: "model-1", label: "Model 1" }],
        modes: [
          { id: "plan", label: "Plan", icon: "Bot", colorTier: "#ff6b6b" },
          { id: "build", label: "Build", icon: "Bot", colorTier: "#4ecdc4" },
          { id: "review", label: "Review", icon: "Bot", colorTier: "#ffd166" },
        ],
      })),
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.opencode.fetchCatalog(
      { cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(catalog.modes).toEqual([
      {
        id: "plan",
        label: "Plan",
        icon: "Bot",
        colorTier: "#ff6b6b",
        permissionTier: "planning",
      },
      {
        id: "build",
        label: "Build",
        icon: "Bot",
        colorTier: "#4ecdc4",
        permissionTier: "moderate",
      },
      {
        id: "review",
        label: "Review",
        icon: "Bot",
        colorTier: "#ffd166",
      },
    ]);
  });
});

test("derived omp provider receives ompRuntime with the same runtime behavior as omp", async () => {
  const omp = new FakeOmp();
  const registry = buildProviderRegistry(logger, {
    ompRuntime: omp,
    providerOverrides: {
      "omp-work": {
        extends: "omp",
        label: "OMP Work",
        env: { XDG_STATE_HOME: "/tmp/omp-work-state" },
      },
    },
  });

  const client = registry["omp-work"].createClient(logger);
  expect(client.provider).toBe("omp-work");
  const session = await client.createSession({
    provider: "omp-work",
    cwd: "/tmp/registry-omp-work",
  });
  expect(omp.recordedLaunches).toEqual([
    expect.objectContaining({
      cwd: "/tmp/registry-omp-work",
      protocolMode: "rpc-ui",
      argv: ["omp", "--mode", "rpc-ui", "--approval-mode", "yolo"],
    }),
  ]);
  await expect(client.resolveUsageLaunch?.()).resolves.toMatchObject({
    env: expect.objectContaining({ XDG_STATE_HOME: "/tmp/omp-work-state" }),
  });
  await session.close();
});

test("docs/custom-providers.md built-in and derived examples resolve to the expected launches and options", () => {
  const providerOverrides = {
    claude: {
      command: ["/usr/local/bin/my-claude-wrapper", "--verbose"],
    },
    copilot: { enabled: false },
    omp: { enabled: true },
    opencode: {
      env: {
        PASEO_OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
        PASEO_OPENCODE_SERVER_PASSWORD: "secret-password",
      },
    },
    "my-claude": {
      extends: "claude",
      label: "My Claude",
      description: "Claude with custom API endpoint",
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test",
        ANTHROPIC_BASE_URL: "https://my-proxy.example.com/v1",
      },
    },
    "claude-work": {
      extends: "claude",
      label: "Claude (Work)",
      description: "Work Anthropic account",
      env: { ANTHROPIC_API_KEY: "sk-ant-work-test" },
    },
    "claude-fast": {
      extends: "claude",
      label: "Claude (Fast)",
      models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", isDefault: true }],
    },
    zai: {
      extends: "claude",
      label: "ZAI",
      env: {
        ANTHROPIC_AUTH_TOKEN: "zai-key",
        ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
        API_TIMEOUT_MS: "3000000",
      },
      disallowedTools: ["WebSearch"],
      models: [
        { id: "glm-4.5-air", label: "GLM 4.5 Air" },
        { id: "glm-5-turbo", label: "GLM 5 Turbo", isDefault: true },
        { id: "glm-5.1", label: "GLM 5.1" },
      ],
    },
    qwen: {
      extends: "claude",
      label: "Qwen (Alibaba)",
      env: {
        ANTHROPIC_AUTH_TOKEN: "sk-sp-test",
        ANTHROPIC_BASE_URL: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
      },
      disallowedTools: ["WebSearch"],
      models: [
        { id: "qwen3.5-plus", label: "Qwen 3.5 Plus", isDefault: true },
        { id: "qwen3-coder-next", label: "Qwen 3 Coder Next" },
      ],
    },
    "my-codex": {
      extends: "codex",
      label: "My Codex",
      description: "Codex via custom OpenAI-compatible endpoint",
      env: {
        OPENAI_API_KEY: "sk-test",
        OPENAI_BASE_URL: "https://custom-relay.example.com",
      },
      models: [{ id: "custom-model", label: "Custom Model", isDefault: true }],
    },
    "my-codex-bin": {
      extends: "codex",
      label: "Codex (Custom Build)",
      command: ["/home/user/codex-dev/target/release/codex"],
    },
    "omp-work": {
      extends: "omp",
      label: "Oh My Pi (Work)",
      command: ["omp"],
      env: {
        XDG_CONFIG_HOME: "~/.config/omp-work",
        XDG_STATE_HOME: "~/.local/state/omp-work",
      },
      options: {
        sessionDir: "~/.local/state/omp-work/omp/agent/sessions",
        rpcTimeoutMs: 60000,
        smolModel: "openai/gpt-5-mini",
        slowModel: "anthropic/claude-opus-4-1",
        planModel: "openai/o3",
      },
    },
    "my-pi-fork": {
      extends: "pi",
      label: "My Pi Fork",
      command: ["my-pi-fork"],
      options: {
        sessionDir: "~/.my-pi-fork/sessions",
        rpcTimeoutMs: 60000,
      },
    },
  };
  expect(ProviderOverridesSchema.safeParse(providerOverrides).success).toBe(true);
  const registry = buildProviderRegistry(logger, { providerOverrides });

  expect(registry.claude.configuration?.runtimeSettings?.command).toEqual({
    mode: "replace",
    argv: ["/usr/local/bin/my-claude-wrapper", "--verbose"],
  });
  expect(registry.copilot.enabled).toBe(false);
  expect(registry.omp.enabled).toBe(true);
  expect(registry.opencode.configuration?.runtimeSettings?.env).toEqual({
    PASEO_OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
    PASEO_OPENCODE_SERVER_PASSWORD: "secret-password",
  });
  // Extending claude inherits claude's base command override too.
  expect(registry["my-claude"].configuration?.runtimeSettings).toEqual({
    command: { mode: "replace", argv: ["/usr/local/bin/my-claude-wrapper", "--verbose"] },
    env: {
      ANTHROPIC_API_KEY: "sk-ant-test",
      ANTHROPIC_BASE_URL: "https://my-proxy.example.com/v1",
    },
    disallowedTools: undefined,
  });
  expect(registry["claude-work"].configuration?.runtimeSettings?.env).toEqual({
    ANTHROPIC_API_KEY: "sk-ant-work-test",
  });
  expect(registry["claude-fast"].configuration?.profileModels).toEqual([
    { id: "claude-sonnet-4-6", label: "Sonnet 4.6", isDefault: true },
  ]);
  expect(registry.zai.configuration?.runtimeSettings?.disallowedTools).toEqual(["WebSearch"]);
  expect(registry.qwen.derivedFromProviderId).toBe("claude");
  expect(registry["my-codex"].derivedFromProviderId).toBe("codex");
  expect(registry["my-codex-bin"].configuration?.runtimeSettings?.command).toEqual({
    mode: "replace",
    argv: ["/home/user/codex-dev/target/release/codex"],
  });
  expect(registry["omp-work"].configuration?.providerOptions).toMatchObject({
    sessionDir: "~/.local/state/omp-work/omp/agent/sessions",
    rpcTimeoutMs: 60000,
  });
  expect(registry["my-pi-fork"].configuration?.runtimeSettings?.command).toEqual({
    mode: "replace",
    argv: ["my-pi-fork"],
  });
});

test("a derived codex profile's explicit fast_mode beats the base's service_tier", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      codex: { options: { service_tier: "fast" } },
      "codex-work": {
        extends: "codex",
        label: "Codex Work",
        options: { fast_mode: false },
      },
    },
  });

  expect(registry["codex-work"].configuration?.providerOptions).toEqual({
    service_tier: "default",
  });
});

test("a derived codex profile and its base both using fast_mode resolve to one service_tier", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      codex: { options: { fast_mode: true } },
      "codex-work": {
        extends: "codex",
        label: "Codex Work",
        options: { fast_mode: false },
      },
    },
  });

  expect(registry["codex-work"].configuration?.providerOptions).toEqual({
    service_tier: "default",
  });
});

test("docs/custom-providers.md ACP examples resolve to the expected launches and options", () => {
  const providerOverrides = {
    "my-agent": {
      extends: "acp",
      label: "My Agent",
      command: ["my-agent-binary", "--acp"],
      env: { MY_API_KEY: "secret" },
      additionalModels: [{ id: "experimental-model", label: "Experimental", isDefault: true }],
    },
    "my-agent-no-mcp": {
      extends: "acp",
      label: "My Agent No MCP",
      command: ["my-agent", "acp"],
      options: { supportsMcpServers: false },
    },
    "container-agent": {
      extends: "acp",
      label: "Container Agent",
      command: ["container-agent", "acp"],
      options: {
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
    },
    gemini: {
      extends: "acp",
      label: "Google Gemini",
      command: ["gemini", "--acp"],
    },
  };
  expect(ProviderOverridesSchema.safeParse(providerOverrides).success).toBe(true);
  const registry = buildProviderRegistry(logger, { providerOverrides });

  expect(registry["my-agent"].configuration?.runtimeSettings).toEqual({
    command: { mode: "replace", argv: ["my-agent-binary", "--acp"] },
    env: { MY_API_KEY: "secret" },
    disallowedTools: undefined,
  });
  expect(registry["my-agent-no-mcp"].configuration?.providerOptions).toEqual({
    supportsMcpServers: false,
  });
  expect(registry["container-agent"].configuration?.providerOptions).toEqual({
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  expect(registry.gemini.configuration?.runtimeSettings?.command).toEqual({
    mode: "replace",
    argv: ["gemini", "--acp"],
  });
});
