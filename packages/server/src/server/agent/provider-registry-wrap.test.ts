import { describe, expect, test } from "vitest";

import type {
  AgentCapabilityFlags,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentRuntimeInfo,
  SteerActiveTurnOptions,
  SteerResult,
  ImportedTimelineEntry,
} from "./agent-sdk-types.js";
import { buildProviderRegistry, wrapSessionProvider } from "./provider-registry.js";
import type { AgentClient } from "./agent-sdk-types.js";
import { createTestLogger } from "../../test-utils/test-logger.js";

type OptionalAgentSessionMethodName = {
  [K in keyof AgentSession]-?: undefined extends AgentSession[K]
    ? NonNullable<AgentSession[K]> extends (...args: never[]) => unknown
      ? K
      : never
    : never;
}[keyof AgentSession];

const OPTIONAL_AGENT_SESSION_METHOD_NAMES = [
  "steerActiveTurn",
  "listCommands",
  "setModel",
  "setThinkingOption",
  "applyOptions",
  "revertConversation",
  "revertFiles",
  "revertBoth",
  "tryHandleOutOfBand",
] as const satisfies readonly OptionalAgentSessionMethodName[];

type MissingOptionalAgentSessionMethod = Exclude<
  OptionalAgentSessionMethodName,
  (typeof OPTIONAL_AGENT_SESSION_METHOD_NAMES)[number]
>;

const _allOptionalAgentSessionMethodsAreCovered: MissingOptionalAgentSessionMethod extends never
  ? true
  : never = true;

const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: true,
};

const RUNTIME_INFO: AgentRuntimeInfo = {
  provider: "claude",
  sessionId: "session-1",
};

class FakeSession implements AgentSession {
  readonly provider = "claude";
  id = "session-1";
  capabilities = CAPABILITIES;
  initialTimeline: ImportedTimelineEntry[] = [
    { item: { type: "assistant_message", id: "initial", text: "Provider setup" } },
  ];
  readonly steers: Array<{ prompt: AgentPromptInput; options: SteerActiveTurnOptions }> = [];
  readonly features = [];
  readonly recordedCalls: string[] = [];

  async run() {
    this.recordedCalls.push("run");
    return { timeline: [] };
  }

  async startTurn() {
    this.recordedCalls.push("startTurn");
    return { turnId: "turn-1" };
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    this.recordedCalls.push("steerActiveTurn");
    this.steers.push({ prompt, options });
    return { status: "accepted" };
  }

  subscribe(_callback: (event: AgentStreamEvent) => void) {
    this.recordedCalls.push("subscribe");
    return () => {};
  }

  async *streamHistory() {
    this.recordedCalls.push("streamHistory");
    yield* emptyHistory();
  }

  async getRuntimeInfo() {
    this.recordedCalls.push("getRuntimeInfo");
    return RUNTIME_INFO;
  }

  async getAvailableModes() {
    this.recordedCalls.push("getAvailableModes");
    return [];
  }

  async getCurrentMode() {
    this.recordedCalls.push("getCurrentMode");
    return null;
  }

  async setMode(_modeId: string) {
    this.recordedCalls.push("setMode");
  }

  getPendingPermissions() {
    this.recordedCalls.push("getPendingPermissions");
    return [];
  }

  async respondToPermission() {
    this.recordedCalls.push("respondToPermission");
  }

  describePersistence() {
    this.recordedCalls.push("describePersistence");
    return null;
  }

  async interrupt() {
    this.recordedCalls.push("interrupt");
  }

  async close() {
    this.recordedCalls.push("close");
  }

  async listCommands() {
    this.recordedCalls.push("listCommands");
    return [];
  }

  async setModel() {
    this.recordedCalls.push("setModel");
  }

  async setThinkingOption() {
    this.recordedCalls.push("setThinkingOption");
  }

  async applyOptions() {
    this.recordedCalls.push("applyOptions");
  }

  async revertConversation() {
    this.recordedCalls.push("revertConversation");
  }

  async revertFiles() {
    this.recordedCalls.push("revertFiles");
  }

  async revertBoth() {
    this.recordedCalls.push("revertBoth");
  }

  tryHandleOutOfBand(_prompt: AgentPromptInput) {
    this.recordedCalls.push("tryHandleOutOfBand");
    return {
      run: async () => {
        this.recordedCalls.push("tryHandleOutOfBand.run");
      },
    };
  }
}

async function* emptyHistory(): AsyncGenerator<AgentStreamEvent> {
  for (const event of [] as AgentStreamEvent[]) {
    yield event;
  }
}

describe("wrapSessionProvider", () => {
  test("forwards every optional AgentSession method", async () => {
    const session = new FakeSession();
    const wrapped = wrapSessionProvider("custom-claude", session);

    await wrapped.steerActiveTurn?.("follow-up", { expectedTurnId: "turn-1" });
    await wrapped.listCommands?.();
    await wrapped.setModel?.("sonnet");
    await wrapped.setThinkingOption?.("high");
    await wrapped.applyOptions?.({ "feature-1": true });
    await wrapped.revertConversation?.({ messageId: "message-1" });
    await wrapped.revertFiles?.({ messageId: "message-1" });
    await wrapped.revertBoth?.({ messageId: "message-1" });
    const handler = wrapped.tryHandleOutOfBand?.("/compact");
    await handler?.run({ emit: () => {} });

    expect(session.steers).toEqual([
      { prompt: "follow-up", options: { expectedTurnId: "turn-1" } },
    ]);
    expect(session.recordedCalls).toEqual([
      "steerActiveTurn",
      "listCommands",
      "setModel",
      "setThinkingOption",
      "applyOptions",
      "revertConversation",
      "revertFiles",
      "revertBoth",
      "tryHandleOutOfBand",
      "tryHandleOutOfBand.run",
    ]);
  });
  test("keeps provider-owned session values live", () => {
    const session = new FakeSession();
    const wrapped = wrapSessionProvider("custom-claude", session);
    session.id = "session-2";
    session.capabilities = { ...CAPABILITIES, supportsMcpServers: false };
    expect(wrapped.id).toBe("session-2");
    expect(wrapped.capabilities).toEqual(session.capabilities);
    expect(wrapped.initialTimeline).toEqual(session.initialTimeline);
    session.steerActiveTurn = undefined;
    expect(wrapped.steerActiveTurn).toBeUndefined();
  });

  test("reports the derived provider inside model_changed runtime info", () => {
    class ModelChangingSession extends FakeSession {
      override subscribe(callback: (event: AgentStreamEvent) => void) {
        callback({
          type: "model_changed",
          provider: "claude",
          runtimeInfo: { ...RUNTIME_INFO, provider: "claude", model: "sonnet" },
        });
        return () => {};
      }
    }
    const events: AgentStreamEvent[] = [];

    wrapSessionProvider("custom-claude", new ModelChangingSession()).subscribe((event) =>
      events.push(event),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: "model_changed",
        provider: "custom-claude",
        runtimeInfo: expect.objectContaining({ provider: "custom-claude", model: "sonnet" }),
      }),
    ]);
  });

  test("propagates steering failure without interrupting or replacing the turn", async () => {
    const error = new Error("Provider steer transport failed");
    class RejectingSession extends FakeSession {
      override async steerActiveTurn(): Promise<SteerResult> {
        throw error;
      }
    }
    const session = new RejectingSession();
    const wrapped = wrapSessionProvider("custom-claude", session);
    await expect(wrapped.steerActiveTurn!("follow-up", { expectedTurnId: "turn-1" })).rejects.toBe(
      error,
    );
    expect(session.recordedCalls).toEqual([]);
  });

  test("leaves steering unavailable when the provider has no implementation", () => {
    const session: AgentSession = new FakeSession();
    session.steerActiveTurn = undefined;
    expect(wrapSessionProvider("custom-claude", session).steerActiveTurn).toBeUndefined();
  });
});

describe("wrapClientProvider", () => {
  test("forwards listCommands with inner provider identity and merged defaults", async () => {
    const seenConfigs: AgentSessionConfig[] = [];
    const inner: AgentClient = {
      provider: "opencode",
      capabilities: CAPABILITIES,
      async isAvailable() {
        return true;
      },
      async createSession() {
        throw new Error("unexpected createSession fallback");
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listCommands(config) {
        seenConfigs.push(config);
        return [{ name: "status", description: "Show status" }];
      },
    };

    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: {
        "custom-opencode": {
          id: "custom-opencode",
          label: "Custom OpenCode",
          description: "Wrapped test client",
          docsUrl: null,
          requiresConfiguration: false,
          supportsLaunchWrap: false,
          modes: [],
          capabilities: CAPABILITIES,
          createClient: () => inner,
          fetchCatalog: async () => ({
            provider: "custom-opencode",
            label: "Custom OpenCode",
            capabilities: CAPABILITIES,
            models: [],
          }),
        } as never,
      },
      providerOverrides: {
        "custom-opencode": {
          options: { model: "default-model" },
        } as never,
      },
    });

    const wrapped = registry["custom-opencode"]!.createClient(createTestLogger());
    expect(wrapped.listCommands).toBeDefined();
    await expect(
      wrapped.listCommands!({ provider: "custom-opencode", cwd: "/tmp/repo" }),
    ).resolves.toEqual([{ name: "status", description: "Show status" }]);
    expect(seenConfigs).toEqual([
      {
        provider: "opencode",
        cwd: "/tmp/repo",
        providerOptions: { model: "default-model" },
      },
    ]);
  });

  test("forwards getCatalogCacheKey without adding providerOptions when unset and merges defaults when configured", async () => {
    const seenOptions: Array<Record<string, unknown>> = [];
    const createInner = (): AgentClient => ({
      provider: "acp-custom",
      capabilities: CAPABILITIES,
      async isAvailable() {
        return true;
      },
      async createSession() {
        throw new Error("unexpected createSession fallback");
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async fetchCatalog() {
        return { models: [], modes: [] };
      },
      async getCatalogCacheKey(options) {
        seenOptions.push({ ...options });
        return "cache-key";
      },
    });

    const pluginProvider = {
      id: "custom-acp",
      label: "Custom ACP",
      description: "Wrapped test client",
      docsUrl: null,
      requiresConfiguration: false,
      supportsLaunchWrap: false,
      modes: [],
      capabilities: CAPABILITIES,
      createClient: createInner,
    } as never;

    const plainRegistry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { "custom-acp": pluginProvider },
    });
    const plainWrapped = plainRegistry["custom-acp"]!.createClient(createTestLogger());
    await expect(plainWrapped.getCatalogCacheKey!({ scope: "global", force: false })).resolves.toBe(
      "cache-key",
    );
    expect(seenOptions[0]).toEqual({ scope: "global", force: false });
    expect("providerOptions" in seenOptions[0]!).toBe(false);

    const configuredRegistry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { "custom-acp": pluginProvider },
      providerOverrides: {
        "custom-acp": {
          options: { probeModelThinking: true, supportsMcpServers: false },
        } as never,
      },
    });
    const configuredWrapped = configuredRegistry["custom-acp"]!.createClient(createTestLogger());
    await expect(
      configuredWrapped.getCatalogCacheKey!({ scope: "global", force: false }),
    ).resolves.toBe("cache-key");
    expect(seenOptions[1]).toEqual({
      scope: "global",
      force: false,
      providerOptions: { probeModelThinking: true, supportsMcpServers: false },
    });

    await expect(
      configuredWrapped.getCatalogCacheKey!({
        scope: "global",
        force: false,
        providerOptions: { probeModelThinking: false },
      }),
    ).resolves.toBe("cache-key");
    expect(seenOptions[2]).toEqual({
      scope: "global",
      force: false,
      providerOptions: { probeModelThinking: false, supportsMcpServers: false },
    });
  });
});
