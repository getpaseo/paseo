import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  materializeAgentProfile,
  reconcileMaterializedProfileMode,
  toAgentConfigApply,
} from "./materialize-profile";

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "ui-work",
    name: "UI work",
    provider: "claude",
    ...overrides,
  };
}

describe("materializeAgentProfile", () => {
  it("carries locked only when the stored profile states it", () => {
    expect(materializeAgentProfile(profile()).locked).toBeUndefined();
    expect(materializeAgentProfile(profile({ locked: false })).locked).toBe(false);
    expect(materializeAgentProfile(profile({ locked: true })).locked).toBe(true);
  });

  it("keeps an editable built-in Bot unlocked", () => {
    const videoStudio = materializeAgentProfile(
      profile({ id: "video-studio", isBuiltin: false, locked: false, skills: ["video-studio"] }),
    );
    expect(videoStudio).toMatchObject({
      isBuiltin: false,
      locked: false,
      skills: ["video-studio"],
    });
  });

  it("resolves every field a full profile names", () => {
    expect(
      materializeAgentProfile(
        profile({
          isBuiltin: true,
          model: "claude-opus-5",
          modeId: "plan",
          thinkingOptionId: "think-hard",
          options: { web_search: true },
          systemPrompt: "  Focus on UI tokens.  ",
          skills: ["video-studio", "video-talkcraft"],
          skillInstructions: "  Use storyboard beats.  ",
          toolGroups: ["video", "browser"],
          placeholder: "  Describe the video.  ",
        }),
      ),
    ).toEqual({
      id: "ui-work",
      isBuiltin: true,
      provider: "claude",
      modelId: "claude-opus-5",
      modeId: "plan",
      thinkingOptionId: "think-hard",
      options: { web_search: true },
      systemPrompt: "Focus on UI tokens.",
      skills: ["video-studio", "video-talkcraft"],
      skillInstructions: "Use storyboard beats.",
      toolGroups: ["video", "browser"],
      placeholder: "Describe the video.",
    });
  });

  it("treats omitted and blank fields the same", () => {
    expect(
      materializeAgentProfile(profile({ model: "   ", modeId: "", systemPrompt: "   " })),
    ).toEqual({
      id: "ui-work",
      provider: "claude",
      modelId: "",
      modeId: "",
      thinkingOptionId: "",
      options: {},
      systemPrompt: "",
      skills: [],
      skillInstructions: "",
      placeholder: "",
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
