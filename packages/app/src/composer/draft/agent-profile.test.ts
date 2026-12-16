import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  GENERAL_BOT_ID,
  buildDraftAgentProfileMetadata,
  buildDraftProfileComposerPlaceholder,
  buildInitialBotSeed,
  normalizeInitialBotId,
  readActiveDraftAgentProfile,
  resolveActiveDraftAgentProfile,
} from "./agent-profile";

const VIDEO: AgentProfile = {
  id: "video-studio",
  name: "Video Studio",
  provider: "claude",
  isBuiltin: true,
  skills: ["video-studio", "video-talkcraft"],
  placeholder: "  Describe the video.  ",
};

const CUSTOM: AgentProfile = {
  id: "custom",
  name: "Custom Bot",
  provider: "codex",
  skills: [],
  placeholder: "Ask about the code",
};

describe("draft agent profile", () => {
  it("defaults an unset draft to the bundled Video Studio Bot", () => {
    expect(resolveActiveDraftAgentProfile([CUSTOM, VIDEO], {})).toBe(VIDEO);
    expect(readActiveDraftAgentProfile([CUSTOM, VIDEO], {})).toEqual({
      id: "video-studio",
      name: "Video Studio",
      placeholder: "Describe the video.",
      skills: ["video-studio", "video-talkcraft"],
    });
  });

  it("keeps an explicit General choice from restoring the built-in default", () => {
    expect(
      resolveActiveDraftAgentProfile([VIDEO], {
        agentProfileId: GENERAL_BOT_ID,
      }),
    ).toBeNull();
  });

  it("uses a custom profile selected in the draft", () => {
    expect(
      resolveActiveDraftAgentProfile([CUSTOM, VIDEO], {
        agentProfileId: "custom",
      }),
    ).toBe(CUSTOM);
  });

  it("does not silently switch a stale profile selection to Video Studio", () => {
    expect(
      resolveActiveDraftAgentProfile([VIDEO], {
        agentProfileId: "deleted",
      }),
    ).toBeNull();
  });

  it("leaves drafts unchanged when the host has no Video Studio Bot", () => {
    expect(resolveActiveDraftAgentProfile([CUSTOM], {})).toBeNull();
    expect(resolveActiveDraftAgentProfile(null, {})).toBeNull();
  });

  it("stays on General after the user removes Video Studio", () => {
    expect(resolveActiveDraftAgentProfile([], {})).toBeNull();
    expect(readActiveDraftAgentProfile([], {})).toBeNull();
  });

  it("resolves a Bot a route opened the draft with", () => {
    const botBuilder: AgentProfile = {
      id: "bot-builder",
      name: "Bot Builder",
      provider: "claude",
      locked: true,
    };
    const selection = { agentProfileId: "bot-builder" };
    expect(resolveActiveDraftAgentProfile([VIDEO, botBuilder], selection)).toBe(botBuilder);
    expect(readActiveDraftAgentProfile([VIDEO, botBuilder], selection)).toEqual({
      id: "bot-builder",
      name: "Bot Builder",
      placeholder: null,
      skills: [],
    });
  });

  it("builds selection metadata and clears Bot skills for General", () => {
    expect(
      buildDraftAgentProfileMetadata({
        id: "custom",
        name: "Custom Bot",
        placeholder: null,
        skills: ["video-studio"],
      }),
    ).toEqual({ agentProfileId: "custom", botSkills: ["video-studio"] });
    expect(buildDraftAgentProfileMetadata(null)).toEqual({
      agentProfileId: GENERAL_BOT_ID,
      botSkills: null,
    });
  });

  it("uses only a non-empty trimmed placeholder as the composer override", () => {
    expect(buildDraftProfileComposerPlaceholder("  Describe a scene.  ")).toBe("Describe a scene.");
    expect(buildDraftProfileComposerPlaceholder("   ")).toBeUndefined();
    expect(buildDraftProfileComposerPlaceholder(null)).toBeUndefined();
  });
});

describe("initial Bot from a /new launch", () => {
  it("treats a blank or missing botId as no launch Bot", () => {
    expect(normalizeInitialBotId(undefined)).toBeNull();
    expect(normalizeInitialBotId("")).toBeNull();
    expect(normalizeInitialBotId("   ")).toBeNull();
    expect(normalizeInitialBotId("  video-studio ")).toBe("video-studio");
  });

  it("seeds the launch Bot's provider, model, options and skills", () => {
    const seed = buildInitialBotSeed({
      botId: VIDEO.id ?? "video-studio",
      profile: {
        ...VIDEO,
        model: "  claude-opus-5  ",
        options: { web_search: true },
      },
    });
    expect(seed).toEqual({
      metadata: { agentProfileId: "video-studio", botSkills: ["video-studio", "video-talkcraft"] },
      modelId: "claude-opus-5",
      provider: "claude",
      options: { web_search: true },
    });
  });

  it("leaves the model to the composer when launching Bot Builder", () => {
    const seed = buildInitialBotSeed({
      botId: "bot-builder",
      profile: {
        id: "bot-builder",
        name: "Bot Builder",
        provider: "claude",
        model: "claude-opus-5",
        locked: true,
        systemPrompt: "Design Bots.",
      },
    });
    expect(seed.modelId).toBeNull();
    expect(seed.provider).toBe("claude");
    expect(seed.metadata.agentProfileId).toBe("bot-builder");
    expect(seed.metadata.botSkills).toEqual([]);
  });

  it("seeds no model when the Bot names none", () => {
    expect(buildInitialBotSeed({ botId: CUSTOM.id ?? "custom", profile: CUSTOM }).modelId).toBe(
      null,
    );
  });
});
