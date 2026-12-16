import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  GENERAL_BOT_ID,
  buildDraftAgentProfileMetadata,
  buildDraftProfileComposerPlaceholder,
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
