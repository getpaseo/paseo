import { describe, expect, it } from "vitest";
import { scheduleBotBindingFromConfig, seedScheduleBotBinding } from "./schedule-bot-binding";

describe("schedule Bot binding", () => {
  it("seeds all runtime defaults and the id for create mode", () => {
    expect(
      seedScheduleBotBinding({
        id: "bot-1",
        name: "Release Bot",
        provider: "claude",
        model: "opus",
        modeId: "plan",
        thinkingOptionId: "high",
        systemPrompt: "Follow the release SOP",
        options: { fast: true },
      }),
    ).toEqual({
      agentProfileId: "bot-1",
      botName: "Release Bot",
      provider: "claude",
      model: "opus",
      modeId: "plan",
      thinkingOptionId: "high",
      systemPrompt: "Follow the release SOP",
      providerOptions: { fast: true },
    });
  });

  it("reads an existing binding for read-only edit display", () => {
    expect(
      scheduleBotBindingFromConfig({
        agentProfileId: "bot-1",
        provider: "claude",
        title: "Release Bot",
      }),
    ).toMatchObject({ agentProfileId: "bot-1", botName: "Release Bot" });
    expect(scheduleBotBindingFromConfig({ provider: "claude" })).toBeNull();
  });
});
