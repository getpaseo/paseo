import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./codex/test-utils/fake-app-server.js";

function optionId(option: { id: string }): string {
  return option.id;
}

describe("Codex model catalog reasoning efforts", () => {
  test("does not advertise the configured default on a model that does not support it", async () => {
    const appServer = createFakeCodexAppServer({
      getUserSavedConfig: () => ({
        config: { model: "full", modelReasoningEffort: "high" },
      }),
      "model/list": () => ({
        data: [
          {
            id: "full",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          },
          {
            id: "limited",
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
          },
          { id: "no-thinking", supportedReasoningEfforts: [] },
          { id: "legacy", defaultReasoningEffort: "medium" },
        ],
      }),
    });
    const client = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "codex", args: [] }),
        spawn: () => appServer.child,
      },
    });
    Object.assign(client, { autoReviewEnabledPromise: Promise.resolve(false) });

    const { models } = await client.fetchCatalog({ scope: "global", force: true });
    expect(
      models.map(({ id, defaultThinkingOptionId, thinkingOptions }) => ({
        id,
        default: defaultThinkingOptionId,
        options: thinkingOptions?.map(optionId),
      })),
    ).toEqual([
      { id: "full", default: "high", options: ["medium", "high"] },
      { id: "limited", default: "low", options: ["low"] },
      { id: "no-thinking", default: undefined, options: undefined },
      { id: "legacy", default: "high", options: ["high"] },
    ]);
  });
});

describe("Codex model catalog input modalities", () => {
  test("carries what each model hears from model/list", async () => {
    const appServer = createFakeCodexAppServer({
      "model/list": () => ({
        data: [
          { id: "hears-audio", inputModalities: ["text", "image", "audio"] },
          { id: "sees-images", inputModalities: ["text", "image"] },
          { id: "unstated" },
        ],
      }),
    });
    const client = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "codex", args: [] }),
        spawn: () => appServer.child,
      },
    });
    Object.assign(client, { autoReviewEnabledPromise: Promise.resolve(false) });

    const { models } = await client.fetchCatalog({ scope: "global", force: true });
    expect(models.map(({ id, inputModalities }) => ({ id, inputModalities }))).toEqual([
      { id: "hears-audio", inputModalities: ["text", "image", "audio"] },
      { id: "sees-images", inputModalities: ["text", "image"] },
      { id: "unstated", inputModalities: undefined },
    ]);
  });
});
