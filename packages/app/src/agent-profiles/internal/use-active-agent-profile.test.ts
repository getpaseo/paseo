import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  resolveActiveAgentProfile,
  willAdoptStagedAgentProfile,
} from "./resolve-active-agent-profile";

const LIVE_PROFILES: AgentProfile[] = [
  {
    id: "dev",
    name: "Staff Developer",
    icon: "rocket",
    color: "green",
    provider: "claude",
    systemPrompt: "Ship tested code.",
  },
  {
    id: "lead",
    name: "Team Lead",
    icon: "compass",
    color: "blue",
    provider: "codex",
    systemPrompt: "Coordinate the team.",
  },
  {
    id: "plain",
    name: "Quick Chat",
    provider: "codex",
  },
];

describe("resolveActiveAgentProfile", () => {
  it("prefers the live host profile so renames and restyles update immediately", () => {
    expect(
      resolveActiveAgentProfile({
        profiles: LIVE_PROFILES,
        stored: { id: "dev", name: "Developer", icon: "code", color: "blue" },
      }),
    ).toEqual({
      id: "dev",
      name: "Staff Developer",
      icon: "rocket",
      color: "green",
    });
  });

  it("falls back to the stored snapshot when the profile was deleted or host config has not loaded", () => {
    const stored = { id: "deleted-profile", name: "Old Role", icon: "bug", color: "amber" };
    expect(resolveActiveAgentProfile({ profiles: LIVE_PROFILES, stored })).toEqual(stored);
    expect(resolveActiveAgentProfile({ profiles: null, stored })).toEqual(stored);
  });

  it("prefers a staged profileId over stored and falls back to stored if the staged profile is missing", () => {
    const stored = { id: "lead", name: "Team Lead", icon: "compass", color: "blue" };
    expect(
      resolveActiveAgentProfile({ profiles: LIVE_PROFILES, stored, profileId: "dev" }),
    ).toEqual({
      id: "dev",
      name: "Staff Developer",
      icon: "rocket",
      color: "green",
    });
    expect(
      resolveActiveAgentProfile({ profiles: LIVE_PROFILES, stored, profileId: "missing" }),
    ).toEqual(stored);
  });

  it("resolves a draft profileId directly from live host profiles", () => {
    expect(resolveActiveAgentProfile({ profiles: LIVE_PROFILES, profileId: "dev" })).toEqual({
      id: "dev",
      name: "Staff Developer",
      icon: "rocket",
      color: "green",
    });
    expect(resolveActiveAgentProfile({ profiles: LIVE_PROFILES, profileId: "missing" })).toBeNull();
  });

  it("returns null when neither stored profile nor profileId is present", () => {
    expect(resolveActiveAgentProfile({ profiles: LIVE_PROFILES })).toBeNull();
  });
});

describe("willAdoptStagedAgentProfile", () => {
  it("returns true when the running profile and target profile share the same trimmed prompt", () => {
    expect(
      willAdoptStagedAgentProfile({
        targetProfile: { id: "dev-codex", systemPrompt: "  Ship tested code.\n" },
        currentStoredProfile: { id: "dev", name: "Staff Developer" },
        liveProfiles: LIVE_PROFILES,
      }),
    ).toBe(true);
  });

  it("returns false when prompts differ", () => {
    expect(
      willAdoptStagedAgentProfile({
        targetProfile: { id: "lead", systemPrompt: "Coordinate the team." },
        currentStoredProfile: { id: "dev", name: "Staff Developer" },
        liveProfiles: LIVE_PROFILES,
      }),
    ).toBe(false);
  });

  it("adopts prompt-less profiles on unprofiled sessions and rejects prompted ones", () => {
    expect(
      willAdoptStagedAgentProfile({
        targetProfile: { id: "plain" },
        currentStoredProfile: undefined,
        liveProfiles: LIVE_PROFILES,
      }),
    ).toBe(true);
    expect(
      willAdoptStagedAgentProfile({
        targetProfile: { id: "dev", systemPrompt: "Ship tested code." },
        currentStoredProfile: undefined,
        liveProfiles: LIVE_PROFILES,
      }),
    ).toBe(false);
  });

  it("returns false when the running session's profile was deleted from host config", () => {
    expect(
      willAdoptStagedAgentProfile({
        targetProfile: { id: "plain" },
        currentStoredProfile: { id: "deleted", name: "Old" },
        liveProfiles: LIVE_PROFILES,
      }),
    ).toBe(false);
  });
});
