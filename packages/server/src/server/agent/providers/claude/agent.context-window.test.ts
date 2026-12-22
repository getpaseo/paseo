import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { buildProviderRegistry } from "../../provider-registry.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

// A query dependency that speaks the same stream interface as Claude Code.
// Each request repeats init so a second turn exercises runtime-limit retention.
function contextQuery({
  runtimeModel,
  reportedLimit,
  modelWindowsByTurn,
  onFlagSettings,
}: {
  runtimeModel: string;
  reportedLimit: number;
  modelWindowsByTurn?: Array<Record<string, number>>;
  onFlagSettings?: (settings: Record<string, unknown>) => void;
}): ClaudeQueryFactory {
  return ({ prompt }) => {
    let model = runtimeModel;
    let turn = 0;
    const messages = (async function* () {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      for await (const _message of prompt) {
        const modelWindows = modelWindowsByTurn?.[turn] ?? { [model]: reportedLimit };
        turn += 1;
        const usageEntries = Object.entries(modelWindows).map(([id, contextWindow]) => [
          id,
          { contextWindow },
        ]);
        const modelUsage = Object.fromEntries(usageEntries);
        yield {
          type: "system",
          subtype: "init",
          session_id: "context-session",
          permissionMode: "default",
          model,
        };
        yield {
          type: "stream_event",
          session_id: "context-session",
          event: { type: "message_start", message: { usage: { input_tokens: 249_950 } } },
        };
        yield {
          type: "stream_event",
          session_id: "context-session",
          event: { type: "message_delta", usage: { output_tokens: 50 } },
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: "context-session",
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: "done",
          stop_reason: null,
          total_cost_usd: 0,
          usage: { input_tokens: 249_950, output_tokens: 50, cache_read_input_tokens: 0 },
          modelUsage,
          permission_denials: [],
          uuid: "context-result",
        };
      }
    })();
    return Object.assign(messages, {
      close: () => {
        void messages.return();
      },
      interrupt: async () => undefined,
      setModel: async (value: string) => {
        model = value;
      },
      setPermissionMode: async () => undefined,
      applyFlagSettings: async (settings: Record<string, unknown>) => {
        onFlagSettings?.(settings);
      },
      supportedModels: async () => [],
      supportedCommands: async () => [],
    }) as ReturnType<ClaudeQueryFactory>;
  };
}

test.each([
  { selected: "glm-5.2[1m]", runtime: "glm-5.2[1m]", expected: 1_000_000 },
  { selected: "sonnet", runtime: "glm-5.2[1m]", expected: 1_000_000 },
  { selected: "glm-5.2", runtime: "glm-5.2", expected: undefined },
])(
  "streams the context limit for $selected resolved as $runtime",
  async ({ selected, runtime, expected }) => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: contextQuery({ runtimeModel: runtime, reportedLimit: 800_000 }),
      resolveBinary: async () => process.execPath,
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: selected,
    });
    try {
      const first = await collectSessionTurnEvents(session, "first turn");
      const live = first.filter((event) => event.type === "usage_updated");
      expect(live.map((event) => event.usage.contextWindowMaxTokens)).toEqual([expected, expected]);
      expect(live.map((event) => event.usage.contextWindowUsedTokens)).toEqual([249_950, 250_000]);
      expect(first).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({ contextWindowMaxTokens: 800_000 }),
        }),
      );

      const second = await collectSessionTurnEvents(session, "second turn");
      expect(
        second
          .filter((event) => event.type === "usage_updated")
          .map((event) => event.usage.contextWindowMaxTokens),
      ).toEqual([800_000, 800_000]);

      await session.setModel?.("another-custom-model");
      const switched = await collectSessionTurnEvents(session, "after model switch");
      expect(
        switched
          .filter((event) => event.type === "usage_updated")
          .map((event) => event.usage.contextWindowMaxTokens),
      ).toEqual([undefined, undefined]);
    } finally {
      await session.close();
    }
  },
);

test("completed turns use the active model's window after switching both ways", async () => {
  const haiku = "claude-haiku-4-5";
  const opus = "claude-opus-5-5";
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => process.execPath,
    queryFactory: contextQuery({
      runtimeModel: haiku,
      reportedLimit: 200_000,
      modelWindowsByTurn: [
        { [haiku]: 200_000 },
        { [haiku]: 200_000, [opus]: 1_000_000 },
        { [haiku]: 200_000, [opus]: 1_000_000 },
      ],
    }),
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    model: haiku,
  });
  try {
    for (const [model, limit] of [
      [haiku, 200_000],
      [opus, 1_000_000],
      [haiku, 200_000],
    ] as const) {
      await session.setModel(model);
      const events = await collectSessionTurnEvents(session, "OK");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          usage: expect.objectContaining({ contextWindowMaxTokens: limit }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({ contextWindowMaxTokens: limit }),
        }),
      );
    }
  } finally {
    await session.close();
  }
});

test.each([
  {
    name: "runtime-reported custom limit",
    model: "custom-model",
    windows: { "custom-model": 400_000, "prior-model": 1_000_000 },
    expected: 400_000,
  },
  {
    name: "missing active model entry",
    model: "claude-haiku-4-5",
    windows: { "prior-model": 1_000_000 },
    expected: 200_000,
  },
  {
    name: "invalid active model limit",
    model: "claude-haiku-4-5",
    windows: { "claude-haiku-4-5": -1, "prior-model": 1_000_000 },
    expected: 200_000,
  },
])("preserves $name without using another model's window", async ({ model, windows, expected }) => {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => process.execPath,
    queryFactory: contextQuery({
      runtimeModel: model,
      reportedLimit: expected,
      modelWindowsByTurn: [windows],
    }),
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd(), model });
  try {
    const events = await collectSessionTurnEvents(session, "OK");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_completed",
        usage: expect.objectContaining({ contextWindowMaxTokens: expected }),
      }),
    );
  } finally {
    await session.close();
  }
});

test("keeps the custom Opus minor version after SDK init", async () => {
  const model = "claude-opus-5-99";
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: contextQuery({ runtimeModel: model, reportedLimit: 800_000 }),
    resolveBinary: async () => process.execPath,
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd(), model });
  try {
    expect((await session.getRuntimeInfo()).model).toBe(model);
    await collectSessionTurnEvents(session, "first turn");
    expect(await session.getRuntimeInfo()).toMatchObject({ model, extra: { runtimeModel: model } });
  } finally {
    await session.close();
  }
});

test("enforces discovered capabilities and preserves day-0 runtime identity with undefined pre-turn-1 context window", async () => {
  const model = "claude-opus-6-0";
  const appliedFlagSettings: Array<Record<string, unknown>> = [];
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: contextQuery({
      runtimeModel: model,
      reportedLimit: 1_000_000,
      onFlagSettings: (settings) => appliedFlagSettings.push(settings),
    }),
    resolveBinary: async () => process.execPath,
    discoverModels: async () => ({
      claudeCodeVersion: "2.1.354",
      apiProvider: "firstParty",
      models: [
        {
          value: "default",
          resolvedModel: model,
          displayName: "Opus 6.0",
          description: "Day-0 release",
          overflow: false,
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          supportsFastMode: true,
          supportsThinkingOff: false,
        },
      ],
    }),
  });
  await client.fetchCatalog({ scope: "global", force: false });

  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    model,
    providerOptions: { fast_mode: true, ultracode: true },
  });
  try {
    expect(session.controls.map((c) => c.key)).toEqual(["fast_mode", "ultracode"]);
    await expect(session.setThinkingOption?.("off")).rejects.toThrow(
      `Thinking option 'off' is not available for model '${model}'`,
    );

    const events = await collectSessionTurnEvents(session, "first turn");
    expect(appliedFlagSettings).toContainEqual({ fastMode: true, ultracode: true });
    expect(
      events
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowMaxTokens),
    ).toEqual([undefined, undefined]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_completed",
        usage: expect.objectContaining({ contextWindowMaxTokens: 1_000_000 }),
      }),
    );
    expect(await session.getRuntimeInfo()).toMatchObject({
      model,
      extra: { runtimeModel: model },
    });
  } finally {
    await session.close();
  }
});

function dayZeroDiscovery(model: string, displayName = "Default (recommended)") {
  return async () => ({
    claudeCodeVersion: "2.1.400",
    apiProvider: "firstParty" as const,
    models: [
      {
        value: "default",
        resolvedModel: model,
        displayName,
        description: "Day-0 model",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] as const,
        supportsThinkingOff: false,
      },
    ],
  });
}

async function runTurnAndCollectEvents(client: ClaudeAgentClient, model: string, prompt = "hello") {
  const session = await client.createSession({ provider: "claude", cwd: process.cwd(), model });
  try {
    return await collectSessionTurnEvents(session, prompt);
  } finally {
    await session.close();
  }
}

test("passively learns and persists turn-1 context windows for day-0 models across sessions and restarts", async () => {
  const cacheDir = await createTempDir("paseo-claude-cw-");
  const dayZeroModel = "claude-opus-5-7";
  const discovery = dayZeroDiscovery(dayZeroModel);

  try {
    const client1 = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: contextQuery({ runtimeModel: dayZeroModel, reportedLimit: 1_000_000 }),
      resolveBinary: async () => process.execPath,
      discoverModels: discovery,
      providerCacheDir: cacheDir,
    });
    const initialCatalog = await client1.fetchCatalog({ scope: "global", force: false });
    expect(initialCatalog.models[0]?.contextWindowMaxTokens).toBeUndefined();

    const turn1 = await runTurnAndCollectEvents(client1, dayZeroModel);
    expect(
      turn1
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowMaxTokens),
    ).toEqual([undefined, undefined]);
    expect(turn1).toContainEqual(
      expect.objectContaining({
        type: "turn_completed",
        usage: expect.objectContaining({ contextWindowMaxTokens: 1_000_000 }),
      }),
    );

    const turn1OfSession2 = await runTurnAndCollectEvents(client1, dayZeroModel, "hello again");
    expect(
      turn1OfSession2
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowMaxTokens),
    ).toEqual([1_000_000, 1_000_000]);
    await client1.shutdown();

    const client2 = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: contextQuery({ runtimeModel: dayZeroModel, reportedLimit: 1_000_000 }),
      resolveBinary: async () => process.execPath,
      discoverModels: discovery,
      providerCacheDir: cacheDir,
    });
    try {
      const reloadedCatalog = await client2.fetchCatalog({ scope: "global", force: false });
      expect(reloadedCatalog.models[0]?.contextWindowMaxTokens).toBe(1_000_000);

      const events = await runTurnAndCollectEvents(client2, dayZeroModel, "after restart");
      expect(
        events
          .filter((event) => event.type === "usage_updated")
          .map((event) => event.usage.contextWindowMaxTokens),
      ).toEqual([1_000_000, 1_000_000]);
    } finally {
      await client2.shutdown();
    }
  } finally {
    await removeTempDir(cacheDir);
  }
});

test("propagates an updated learned context limit (200k -> 1M) without rediscovery", async () => {
  const model = "claude-opus-5-7";
  let reportedLimit = 200_000;
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => process.execPath,
    discoverModels: dayZeroDiscovery(model, "Opus 5.7"),
    queryFactory: (input) => contextQuery({ runtimeModel: model, reportedLimit })(input),
  });
  try {
    await client.fetchCatalog({ scope: "global", force: false });
    await runTurnAndCollectEvents(client, model, "turn 1");

    reportedLimit = 1_000_000;
    const turn2 = await runTurnAndCollectEvents(client, model, "turn 2");
    expect(
      turn2
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowMaxTokens),
    ).toEqual([200_000, 200_000]);

    const turn3 = await runTurnAndCollectEvents(client, model, "turn 3");
    expect(
      turn3
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowMaxTokens),
    ).toEqual([1_000_000, 1_000_000]);
  } finally {
    await client.shutdown();
  }
});

test("does not override manifest-defined context limits with learned runtime values across restarts", async () => {
  const cacheDir = await createTempDir("paseo-claude-manifest-cw-");
  const manifestModel = "claude-haiku-4-5";
  const emptyDiscovery = async () => ({ models: [] });
  try {
    const client1 = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: contextQuery({ runtimeModel: manifestModel, reportedLimit: 999_999 }),
      resolveBinary: async () => process.execPath,
      discoverModels: emptyDiscovery,
      providerCacheDir: cacheDir,
    });
    try {
      await runTurnAndCollectEvents(client1, manifestModel);
    } finally {
      await client1.shutdown();
    }

    const client2 = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: contextQuery({ runtimeModel: manifestModel, reportedLimit: 200_000 }),
      resolveBinary: async () => process.execPath,
      discoverModels: emptyDiscovery,
      providerCacheDir: cacheDir,
    });
    try {
      const catalog = await client2.fetchCatalog({ scope: "global", force: false });
      expect(catalog.models.find((m) => m.id === manifestModel)?.contextWindowMaxTokens).toBe(
        200_000,
      );
      const events = await runTurnAndCollectEvents(client2, manifestModel, "after restart");
      expect(
        events
          .filter((event) => event.type === "usage_updated")
          .map((event) => event.usage.contextWindowMaxTokens),
      ).toEqual([200_000, 200_000]);
    } finally {
      await client2.shutdown();
    }
  } finally {
    await removeTempDir(cacheDir);
  }
});

test("isolates learned context window caches across distinct registered Claude profiles with identical launch settings", async () => {
  const cacheDir = await createTempDir("paseo-claude-profiles-cw-");
  const configDir = await createTempDir("paseo-claude-profiles-cfg-");
  const sharedModel = "custom-day-zero-model";
  const identicalRuntimeSettings = {
    env: { CLAUDE_CONFIG_DIR: configDir },
    command: {
      mode: "replace" as const,
      argv: [process.execPath, "-e", "process.exit(1)"] as [string, ...string[]],
    },
  };
  await writeFile(path.join(configDir, "settings.json"), JSON.stringify({ model: sharedModel }));

  const createProfileClient = (id: string, label: string, reportedLimit: number) =>
    new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => process.execPath,
      runtimeSettings: identicalRuntimeSettings,
      providerInstance: { id, label, extends: "claude" },
      providerCacheDir: cacheDir,
      queryFactory: ({ prompt, options }) =>
        contextQuery({
          runtimeModel: options.model ?? sharedModel,
          reportedLimit,
        })({ prompt, options }),
    });

  const readInitialLiveLimit = async (client: ClaudeAgentClient, model: string) =>
    (await runTurnAndCollectEvents(client, model)).find((event) => event.type === "usage_updated")
      ?.usage.contextWindowMaxTokens;

  try {
    const profileA1 = createProfileClient("claude-profile-a", "Claude Profile A", 256_000);
    const profileB1 = createProfileClient("claude-profile-b", "Claude Profile B", 1_000_000);
    try {
      await readInitialLiveLimit(profileA1, "model-only-a");
      await readInitialLiveLimit(profileA1, sharedModel);
      await readInitialLiveLimit(profileB1, "model-only-b");
      await readInitialLiveLimit(profileB1, sharedModel);
    } finally {
      await Promise.all([profileA1.shutdown(), profileB1.shutdown()]);
    }

    const registry = buildProviderRegistry(createTestLogger(), {
      providerCacheDir: cacheDir,
      providerOverrides: {
        "claude-profile-a": {
          extends: "claude",
          label: "Claude Profile A",
          env: identicalRuntimeSettings.env,
          command: identicalRuntimeSettings.command.argv,
        },
        "claude-profile-b": {
          extends: "claude",
          label: "Claude Profile B",
          env: identicalRuntimeSettings.env,
          command: identicalRuntimeSettings.command.argv,
        },
      },
    });
    const regClientA = registry["claude-profile-a"]!.createClient(createTestLogger());
    const regClientB = registry["claude-profile-b"]!.createClient(createTestLogger());
    try {
      const [catalogA, catalogB] = await Promise.all([
        regClientA.fetchCatalog({ scope: "global", force: false }),
        regClientB.fetchCatalog({ scope: "global", force: false }),
      ]);
      expect(catalogA.models.find((m) => m.id === sharedModel)?.contextWindowMaxTokens).toBe(
        256_000,
      );
      expect(catalogB.models.find((m) => m.id === sharedModel)?.contextWindowMaxTokens).toBe(
        1_000_000,
      );
    } finally {
      await Promise.all([regClientA.shutdown?.(), regClientB.shutdown?.()]);
    }

    const profileA2 = createProfileClient("claude-profile-a", "Claude Profile A", 256_000);
    const profileB2 = createProfileClient("claude-profile-b", "Claude Profile B", 1_000_000);
    try {
      expect(await readInitialLiveLimit(profileA2, "model-only-a")).toBe(256_000);
      expect(await readInitialLiveLimit(profileA2, "model-only-b")).toBeUndefined();
      expect(await readInitialLiveLimit(profileB2, "model-only-b")).toBe(1_000_000);
      expect(await readInitialLiveLimit(profileB2, "model-only-a")).toBeUndefined();
    } finally {
      await Promise.all([profileA2.shutdown(), profileB2.shutdown()]);
    }
  } finally {
    await removeTempDir(cacheDir);
    await removeTempDir(configDir);
  }
});
