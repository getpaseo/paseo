import { describe, expect, it } from "vitest";
import { supportsAgentProfiles, supportsProfileModelFallback } from "./capabilities";

describe("agent profile capabilities", () => {
  it("requires storage and live config application support", () => {
    expect(supportsAgentProfiles(undefined)).toBe(false);
    expect(supportsAgentProfiles({ agentProfiles: true })).toBe(false);
    expect(supportsAgentProfiles({ agentConfigApply: true })).toBe(false);
    expect(supportsAgentProfiles({ agentProfiles: true, agentConfigApply: true })).toBe(true);
  });

  it("requires the daemon to resolve profile model fallbacks at creation", () => {
    expect(supportsProfileModelFallback(undefined)).toBe(false);
    expect(supportsProfileModelFallback({})).toBe(false);
    expect(supportsProfileModelFallback({ agentProfileModelFallback: false })).toBe(false);
    expect(supportsProfileModelFallback({ agentProfileModelFallback: true })).toBe(true);
  });
});
