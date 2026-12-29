import { expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

// A query dependency that speaks the same stream interface as Claude Code.
// Each request repeats init so a second turn exercises runtime-limit retention.
function contextQuery({
  runtimeModel,
  reportedLimit,
  modelWindowsByTurn,
  requestCacheUsage,
  onFlagSettings,
}: {
  runtimeModel: string;
  reportedLimit: number;
  modelWindowsByTurn?: Array<Record<string, number>>;
  requestCacheUsage?: Record<string, unknown>;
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
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 249_950, ...requestCacheUsage } },
          },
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

test("reports when the conversation's prompt cache lapses", async () => {
  const model = "claude-opus-5-5";
  const requestStartedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const lapsesAt = Date.parse("2026-01-01T01:00:00.000Z");
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: contextQuery({
      runtimeModel: model,
      reportedLimit: 1_000_000,
      requestCacheUsage: {
        cache_creation_input_tokens: 1_200,
        cache_read_input_tokens: 90_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_200 },
      },
    }),
    resolveBinary: async () => process.execPath,
    now: () => requestStartedAt,
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd(), model });
  try {
    const events = await collectSessionTurnEvents(session, "OK");
    expect(
      events
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.promptCacheExpiresAt),
    ).toEqual([lapsesAt, lapsesAt]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_completed",
        usage: expect.objectContaining({ promptCacheExpiresAt: lapsesAt }),
      }),
    );
  } finally {
    await session.close();
  }
});
