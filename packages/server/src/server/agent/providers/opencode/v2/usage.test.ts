import type { ModelInfo, OpenCodeEvent, TokenUsageInfo } from "@opencode/client";
import { describe, expect, test } from "vitest";
import { OpenCodeV2AgentClient } from "./agent.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import { SessionUsage } from "./usage.js";
import type { AgentStreamEvent, AgentUsage } from "../../../agent-sdk-types.js";

function model(id: string, context: number): ModelInfo {
  return {
    id,
    modelID: id,
    providerID: "test",
    name: id,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 1 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context, output: 10_000 },
  };
}

function step(
  id = "step",
  tokens: TokenUsageInfo = { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
): OpenCodeEvent {
  return {
    id,
    created: 2,
    type: "session.step.ended",
    durable: { aggregateID: "session", seq: 1, version: 1 },
    data: {
      sessionID: "session",
      assistantMessageID: "answer",
      finish: "tool-calls",
      cost: 0.1,
      tokens,
    },
  };
}

describe("OpenCode v2 context usage", () => {
  test("reports each step's context against the model limit, in step order", async () => {
    const harness = new V2Harness();
    harness.info.model = { providerID: "test", id: "model" };
    harness.info.tokens = {
      input: 900,
      output: 90,
      reasoning: 0,
      cache: { read: 40, write: 0 },
    };
    harness.info.cost = 0.5;
    // Each lookup answers faster than the one before it, so a lookup per step would
    // deliver step 1's usage after step 2's.
    const lookupDelays = [50, 0];
    harness.api.model.list = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, lookupDelays.shift() ?? 0));
      return {
        location: { directory: input.location.directory },
        data: [model("model", 200_000)],
      };
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
    });
    const usage: AgentUsage[] = [];
    session.subscribe((event) => {
      if (event.type === "usage_updated") usage.push(event.usage);
    });
    try {
      harness.push(
        step("step-1", {
          input: 100,
          output: 10,
          reasoning: 5,
          cache: { read: 1_000, write: 20 },
        }),
      );
      harness.push(
        step("step-2", {
          input: 300,
          output: 10,
          reasoning: 5,
          cache: { read: 1_000, write: 20 },
        }),
      );
      await expect.poll(() => usage.length, { timeout: 10_000 }).toBe(2);
      expect(usage.map((entry) => entry.contextWindowUsedTokens)).toEqual([1_135, 1_335]);
      expect(usage[1]).toEqual({
        inputTokens: 900,
        outputTokens: 90,
        cachedInputTokens: 40,
        totalCostUsd: 0.5,
        contextWindowUsedTokens: 1_335,
        contextWindowMaxTokens: 200_000,
      });
    } finally {
      await session.close();
    }
  });
});

test("keeps step usage when the catalog fails and retries the limit lookup", async () => {
  const harness = new V2Harness();
  harness.info.model = { providerID: "test", id: "model" };
  let attempts = 0;
  harness.api.model.list = async (input) => {
    if (!attempts++) throw new Error("catalog offline");
    return { location: input.location, data: [model("model", 200_000)] };
  };
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
  });
  const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
  const usage: AgentUsage[] = [];
  session.subscribe((event) => {
    if (event.type === "usage_updated") usage.push(event.usage);
  });
  try {
    const tokens = { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };
    harness.push(step("first", tokens));
    harness.push(step("next", { ...tokens, input: 200 }));
    await expect
      .poll(() => usage.at(-1)?.contextWindowMaxTokens, { timeout: 10_000 })
      .toBe(200_000);
    expect(usage.map((entry) => entry.contextWindowUsedTokens)).toEqual([110, 210]);
    expect(usage[0]?.contextWindowMaxTokens).toBeUndefined();
  } finally {
    await session.close();
  }
});
test("reports failed steps only when OpenCode supplies token counts", async () => {
  const harness = new V2Harness();
  harness.info.model = { providerID: "test", id: "model" };
  harness.api.model.list = async (input) => ({
    location: input.location,
    data: [model("model", 200_000)],
  });
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
  });
  const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
  const usage: AgentUsage[] = [];
  session.subscribe((event) => {
    if (event.type === "usage_updated") usage.push(event.usage);
  });
  try {
    const failure = {
      sessionID: "session",
      assistantMessageID: "answer",
      error: { type: "provider.content-filter", message: "filtered" },
    } as const;
    const tokens = { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };
    harness.push({
      id: "empty",
      created: 1,
      type: "session.step.failed",
      durable: { aggregateID: "session", seq: 1, version: 1 },
      data: failure,
    });
    harness.push({
      id: "filtered",
      created: 2,
      type: "session.step.failed",
      durable: { aggregateID: "session", seq: 2, version: 1 },
      data: { ...failure, finish: "content-filter", tokens },
    });
    harness.push(step("next", { ...tokens, input: 200 }));
    await expect.poll(() => usage.at(-1)?.contextWindowUsedTokens, { timeout: 10_000 }).toBe(210);
    expect(usage.map((entry) => entry.contextWindowUsedTokens)).toEqual([110, 210]);
  } finally {
    await session.close();
  }
});

function setup() {
  const harness = new V2Harness();
  harness.info.model = { providerID: "test", id: "model" };
  const events: AgentStreamEvent[] = [];

  const usage = new SessionUsage({
    client: () => harness.api,
    cwd: "/tmp/project",
    info: () => harness.info,
    emit: (event) => events.push(event),
    reportError: (error) => {
      throw error;
    },
  });
  return {
    harness,
    usage,
    events,
  };
}

test("refreshes the catalog at a new execution", async () => {
  const { harness, usage, events } = setup();
  let limit = 200_000;
  harness.api.model.list = async (input) => ({
    location: input.location,
    data: [model("model", limit)],
  });
  usage.observe(step());
  await expect.poll(() => events.length, { timeout: 10_000 }).toBe(1);
  limit = 1_000_000;
  usage.observe({
    id: "execution",
    created: 2,
    type: "session.execution.started",
    durable: { aggregateID: "session", seq: 2, version: 1 },
    data: { sessionID: "session" },
  });
  usage.observe(step());
  await expect.poll(() => events.length, { timeout: 10_000 }).toBe(2);
  expect(events[1]).toMatchObject({ usage: { contextWindowMaxTokens: 1_000_000 } });
});

test("keeps the assistant step context while session totals refresh during lookup", async () => {
  const harness = new V2Harness();
  harness.info.model = { providerID: "test", id: "other" };
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
  });
  const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
  });
  harness.info.tokens.input = 100;
  const lookup = Promise.withResolvers<void>();
  let started = false;
  harness.api.model.list = async (input) => {
    started = true;
    await lookup.promise;
    return { location: input.location, data: [model("model", 200_000), model("other", 1_000_000)] };
  };
  try {
    harness.push({
      id: "start",
      created: 0,
      type: "session.step.started",
      durable: { aggregateID: "session", seq: 0, version: 1 },
      data: {
        sessionID: "session",
        assistantMessageID: "answer",
        agent: "build",
        started: 0,
        model: { providerID: "test", id: "model" },
      },
    });
    harness.push(step());
    harness.api.session.get = async () =>
      started
        ? {
            ...harness.info,
            tokens: { ...harness.info.tokens, input: 999 },
            model: { providerID: "test", id: "refreshed" },
            cost: 1.25,
          }
        : harness.info;
    await expect
      .poll(() => session.usageSession?.()?.model, { timeout: 10_000 })
      .toBe("test/refreshed");
    lookup.resolve();
    await expect
      .poll(() => events.find((event) => event.type === "usage_updated"), { timeout: 10_000 })
      .toMatchObject({
        usage: {
          contextWindowUsedTokens: 110,
          inputTokens: 999,
          totalCostUsd: 1.25,
          contextWindowMaxTokens: 200_000,
        },
      });
  } finally {
    lookup.resolve();
    await session.close();
  }
});

test("keeps the observed session model when a resumed stream missed step start", async () => {
  const { harness, usage, events } = setup();
  harness.api.model.list = async (input) => ({
    location: input.location,
    data: [model("model", 200_000), model("other", 1_000_000)],
  });
  usage.observe(step());
  harness.info.model = { providerID: "test", id: "other" };
  await expect.poll(() => events.length, { timeout: 10_000 }).toBe(1);
  expect(events[0]).toMatchObject({ usage: { contextWindowMaxTokens: 200_000 } });
});
