import type { ModelInfo, OpenCodeEvent } from "@opencode/client";
import { afterEach, expect, test, vi } from "vitest";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { SessionUsage } from "./usage.js";

afterEach(() => vi.restoreAllMocks());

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
  const errors: unknown[] = [];
  const usage = new SessionUsage({
    client: () => harness.api,
    cwd: "/tmp/project",
    info: () => harness.info,
    emit: (event) => events.push(event),
    reportError: (error) => errors.push(error),
  });
  return { harness, usage, events, errors };
}

test("refreshes the catalog at a new execution", async () => {
  const { harness, usage, events } = setup();
  let limit = 200_000;
  harness.api.model.list = async (input) => ({
    location: input.location,
    data: [model("model", limit)],
  });
  usage.observe(step());
  await expect.poll(() => events.length).toBe(1);
  limit = 1_000_000;
  usage.observe({
    id: "execution",
    created: 2,
    type: "session.execution.started",
    durable: { aggregateID: "session", seq: 2, version: 1 },
    data: { sessionID: "session" },
  });
  usage.observe(step());
  await expect.poll(() => events.length).toBe(2);
  expect(events[1]).toMatchObject({ usage: { contextWindowMaxTokens: 1_000_000 } });
});

test("attributes a queued step to the model and totals at observation time", async () => {
  const { harness, usage, events } = setup();
  harness.info.tokens.input = 100;
  harness.api.model.list = async (input) => ({
    location: input.location,
    data: [model("model", 200_000), model("other", 1_000_000)],
  });
  usage.observe(step());
  harness.info.model = { providerID: "test", id: "other" };
  harness.info.tokens.input = 999;
  await expect.poll(() => events.length).toBe(1);
  expect(events[0]).toMatchObject({ usage: { inputTokens: 100, contextWindowMaxTokens: 200_000 } });
});
