import { describe, expect, it } from "vitest";
import { parseProviderModel } from "./provider-model.js";

describe("parseProviderModel", () => {
  it.each([
    ["claude/claude-opus-5-6", { provider: "claude", model: "claude-opus-5-6" }],
    [
      "pi/openrouter/moonshotai/kimi-k3.1-pro",
      { provider: "pi", model: "openrouter/moonshotai/kimi-k3.1-pro" },
    ],
    [" codex / gpt-6.3-astra ", { provider: "codex", model: "gpt-6.3-astra" }],
    ["codex", { provider: "codex", model: null }],
    ["codex/", { provider: "codex", model: null }],
    ["codex/ ", { provider: "codex", model: null }],
  ])("reads %j", (value, expected) => {
    expect(parseProviderModel(value)).toEqual(expected);
  });

  it.each(["", " ", "/", "/gpt-6.3-astra", " /gpt-6.3-astra"])(
    "finds no provider in %j",
    (value) => {
      expect(parseProviderModel(value)).toBeNull();
    },
  );
});
