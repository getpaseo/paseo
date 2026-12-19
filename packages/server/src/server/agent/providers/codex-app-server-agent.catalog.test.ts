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
        readVersion: async () => "codex-cli 0.114.0",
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
