import { describe, expect, it } from "vitest";
import type { BotLaunchField } from "@getpaseo/client";
import {
  botLaunchConfiguration,
  formatBotLaunchPrompt,
  initialBotLaunchValues,
  missingRequiredLaunchFields,
  openBotLaunchInputModel,
} from "./bot-launch-inputs";

const FIELDS: BotLaunchField[] = [
  { id: "topic", label: "Topic", type: "text", required: true },
  {
    id: "channel",
    label: "Channel",
    type: "select",
    options: ["stable", "beta"],
    defaultValue: "stable",
  },
  { id: "notify", label: "Notify", type: "toggle", defaultValue: "true" },
  { id: "empty", label: "Empty", type: "text" },
];

describe("Bot launch inputs", () => {
  it("seeds defaults and identifies only missing required values", () => {
    const values = initialBotLaunchValues(FIELDS);
    expect(values).toEqual({ topic: "", channel: "stable", notify: true, empty: "" });
    expect(missingRequiredLaunchFields(FIELDS, values).map((field) => field.id)).toEqual(["topic"]);
    expect(missingRequiredLaunchFields(FIELDS, { ...values, topic: "Release" })).toEqual([]);
  });

  it("formats structured values before the raw draft and omits blank optional fields", () => {
    expect(
      formatBotLaunchPrompt({
        draft: "  Prepare the release  ",
        fields: FIELDS,
        values: { topic: "v2", channel: "beta", notify: false, empty: " " },
      }),
    ).toBe("Topic: v2\nChannel: beta\nNotify: No\n\nPrepare the release");
    expect(formatBotLaunchPrompt({ draft: "", fields: [], values: {} })).toBe("");
  });

  it("treats a missing Bot as having no launch configuration", () => {
    expect(botLaunchConfiguration(null)).toEqual({ fields: [], quickPrompts: [] });
  });

  it("keeps values in an external model and resets them only for a new Bot", () => {
    const first = { id: "bot-1", name: "One", provider: "claude", launchFields: FIELDS };
    const model = openBotLaunchInputModel(first);
    expect(model.getState()).toBe(model.getState());
    model.setValue("topic", "v2");
    expect(model.getState()).toBe(model.getState());
    expect(model.format("Prepare").text).toContain("Topic: v2");
    model.applyProfile({ ...first, name: "Renamed" });
    expect(model.getState().values.topic).toBe("v2");
    model.applyProfile({ ...first, id: "bot-2" });
    expect(model.getState().values.topic).toBe("");
    expect(model.getState().missingRequired.map((field) => field.id)).toEqual(["topic"]);
    model.close();
  });
});
