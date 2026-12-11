import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  materializeAgentProfile,
  matchingAgentProfileId,
  reconcileMaterializedProfileMode,
  toAgentConfigApply,
  type AgentProfileConfiguration,
} from "./materialize-profile";

function configuration(
  overrides: Partial<AgentProfileConfiguration> = {},
): AgentProfileConfiguration {
  return {
    provider: "claude",
    modelId: "claude-opus-5",
    modeId: "plan",
    thinkingOptionId: "think-hard",
    options: {},
    systemPrompt: "",
    ...overrides,
  };
}

describe("matchingAgentProfileId", () => {
  const fullProfile = profile({
    model: "claude-opus-5",
    modeId: "plan",
    thinkingOptionId: "think-hard",
  });

  it("recognizes current settings without a remembered profile selection", () => {
    expect(matchingAgentProfileId([fullProfile], configuration())).toBe("ui-work");
  });

  it.each([
    { provider: "codex" },
    { modelId: "claude-sonnet-5" },
    { modeId: "default" },
    { thinkingOptionId: "low" },
  ])("clears the match after a configured setting changes: %j", (changed) => {
    expect(matchingAgentProfileId([fullProfile], configuration(changed))).toBeNull();
  });

  it("matches only configured fields and trims stored ids", () => {
    const modelOnly = profile({ model: " claude-opus-5 ", modeId: " " });
    expect(matchingAgentProfileId([modelOnly], configuration())).toBe("ui-work");
  });

  it("compares configured feature values structurally while allowing other provider defaults", () => {
    const withFeatures = profile({ options: { tool: { enabled: true, scopes: ["files"] } } });
    const options = { extraDefault: false, tool: { scopes: ["files"], enabled: true } };
    expect(matchingAgentProfileId([withFeatures], configuration({ options }))).toBe("ui-work");
    expect(
      matchingAgentProfileId(
        [withFeatures],
        configuration({ options: { tool: { enabled: false, scopes: ["files"] } } }),
      ),
    ).toBeNull();
  });

  it("distinguishes creation-only system prompts", () => {
    const prompted = profile({ systemPrompt: " Review carefully. " });
    expect(matchingAgentProfileId([prompted], configuration())).toBeNull();
    expect(
      matchingAgentProfileId([prompted], configuration({ systemPrompt: "Review carefully." })),
    ).toBe("ui-work");
    expect(
      matchingAgentProfileId([fullProfile], configuration({ systemPrompt: "Review carefully." })),
    ).toBeNull();
  });

  it("prefers the most specific matching preset, using profile order to break ties", () => {
    const generic = profile({ id: "generic" });
    const duplicate = { ...fullProfile, id: "duplicate" };
    expect(matchingAgentProfileId([generic, fullProfile, duplicate], configuration())).toBe(
      "ui-work",
    );
  });

  it("uses the first definition for repeated profile ids, as applying a profile does", () => {
    const first = { ...fullProfile, model: "claude-sonnet-5" };
    expect(matchingAgentProfileId([first, fullProfile], configuration())).toBeNull();
    expect(matchingAgentProfileId([fullProfile], configuration({ provider: null }))).toBeNull();
  });

  it("does not highlight another provider's pill when two providers share a profile id", () => {
    const claudeProfile = profile({ id: "fast", provider: "claude", model: "claude-sonnet-5" });
    const codexProfile = profile({ id: "fast", provider: "codex", model: "gpt-5" });
    expect(
      matchingAgentProfileId(
        [claudeProfile, codexProfile],
        configuration({ provider: "codex", modelId: "gpt-5", modeId: "", thinkingOptionId: "" }),
        ["claude", "codex"],
      ),
    ).toBeNull();
  });
});

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "ui-work",
    name: "UI work",
    provider: "claude",
    ...overrides,
  };
}

describe("materializeAgentProfile", () => {
  it("resolves every field a full profile names", () => {
    expect(
      materializeAgentProfile(
        profile({
          model: "claude-opus-5",
          modeId: "plan",
          thinkingOptionId: "think-hard",
          options: { web_search: true },
          systemPrompt: "  Focus on UI tokens.  ",
        }),
      ),
    ).toEqual({
      provider: "claude",
      modelId: "claude-opus-5",
      modeId: "plan",
      thinkingOptionId: "think-hard",
      options: { web_search: true },
      systemPrompt: "Focus on UI tokens.",
    });
  });

  it("treats omitted and blank fields the same", () => {
    expect(
      materializeAgentProfile(profile({ model: "   ", modeId: "", systemPrompt: "   " })),
    ).toEqual({
      provider: "claude",
      modelId: "",
      modeId: "",
      thinkingOptionId: "",
      options: {},
      systemPrompt: "",
    });
  });

  it("trims stored ids", () => {
    expect(materializeAgentProfile(profile({ model: " claude-opus-5 " })).modelId).toBe(
      "claude-opus-5",
    );
  });
});

describe("toAgentConfigApply", () => {
  it("sends every value the profile names", () => {
    expect(
      toAgentConfigApply(
        materializeAgentProfile(
          profile({
            model: "claude-opus-5",
            modeId: "plan",
            thinkingOptionId: "think-hard",
            options: { web_search: true },
          }),
        ),
      ),
    ).toEqual({
      modelId: "claude-opus-5",
      modeId: "plan",
      thinkingOptionId: "think-hard",
      options: { web_search: true },
    });
  });

  it("omits what the profile leaves alone rather than clearing it", () => {
    expect(toAgentConfigApply(materializeAgentProfile(profile({ modeId: "plan" })))).toEqual({
      modeId: "plan",
    });
  });

  it("omits an empty feature map so the agent keeps its own feature values", () => {
    expect(
      toAgentConfigApply(materializeAgentProfile(profile({ options: {} }))),
    ).not.toHaveProperty("options");
  });

  it("never carries provider or systemPrompt, which a running agent cannot change", () => {
    const applied = toAgentConfigApply(
      materializeAgentProfile(
        profile({ model: "claude-opus-5", systemPrompt: "Focus on UI tokens." }),
      ),
    );
    expect(applied).not.toHaveProperty("provider");
    expect(applied).not.toHaveProperty("systemPrompt");
  });
});

describe("reconcileMaterializedProfileMode", () => {
  it("waits when the current provider mode catalog is unknown", () => {
    expect(
      reconcileMaterializedProfileMode(materializeAgentProfile(profile({ modeId: "plan" })), null),
    ).toBeNull();
  });

  it("drops a profile mode removed from the current provider catalog", () => {
    expect(
      reconcileMaterializedProfileMode(
        materializeAgentProfile(profile({ modeId: "removed-mode" })),
        ["plan", "default"],
      ),
    ).toMatchObject({ modeId: "" });
  });

  it("preserves a profile mode still offered by the provider", () => {
    expect(
      reconcileMaterializedProfileMode(materializeAgentProfile(profile({ modeId: "plan" })), [
        "plan",
        "default",
      ]),
    ).toMatchObject({ modeId: "plan" });
  });
});
