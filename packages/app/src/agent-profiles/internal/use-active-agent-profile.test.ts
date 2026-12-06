import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { resolveActiveAgentProfile } from "./resolve-active-agent-profile";

const LIVE_PROFILES: AgentProfile[] = [
  {
    id: "dev",
    name: "Staff Developer",
    icon: "rocket",
    color: "green",
    provider: "claude",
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
