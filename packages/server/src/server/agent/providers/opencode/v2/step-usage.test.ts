import type { ModelInfo, OpenCodeEvent, SessionInfo } from "@opencode/client";
import { expect, test } from "vitest";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { SessionUsage } from "./usage.js";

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

function step(): OpenCodeEvent {
  return {
    id: "step",
    created: 1,
    type: "session.step.ended",
    durable: { aggregateID: "session", seq: 1, version: 1 },
    data: {
      sessionID: "session",
      assistantMessageID: "answer",
      finish: "stop",
      cost: 0,
      tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
}

function setup() {
  const harness = new V2Harness();
  harness.info.model = { providerID: "test", id: "model" };
  const events: AgentStreamEvent[] = [];
  let info: SessionInfo = harness.info;
  const usage = new SessionUsage({
    client: () => harness.api,
    cwd: "/tmp/project",
    info: () => info,
    emit: (event) => events.push(event),
    reportError: (error) => {
      throw error;
    },
  });
  return {
    harness,
    usage,
    events,
    async refresh() {
      info = await harness.api.session.get({ sessionID: info.id });
    },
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
  const { harness, usage, events, refresh } = setup();
  harness.info.tokens.input = 100;
  const lookup = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  harness.api.model.list = async (input) => {
    started.resolve();
    await lookup.promise;
    return { location: input.location, data: [model("model", 200_000), model("other", 1_000_000)] };
  };
  usage.observe({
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
  harness.info.model = { providerID: "test", id: "other" };
  usage.observe(step());
  await started.promise;
  harness.api.session.get = async () => ({
    ...harness.info,
    tokens: { ...harness.info.tokens, input: 999 },
    cost: 1.25,
  });
  await refresh();
  lookup.resolve();
  await expect.poll(() => events.length, { timeout: 10_000 }).toBe(1);
  expect(events[0]).toMatchObject({
    usage: {
      contextWindowUsedTokens: 110,
      inputTokens: 999,
      totalCostUsd: 1.25,
      contextWindowMaxTokens: 200_000,
    },
  });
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
