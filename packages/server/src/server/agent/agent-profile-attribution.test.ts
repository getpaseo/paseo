import { describe, expect, test } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import { buildVoiceModeSystemPrompt } from "../voice-config.js";
import {
  canAdoptProfileForSystemPrompt,
  isSameAgentProfileRef,
  toAgentProfileRef,
} from "./agent-profile-attribution.js";

function makeProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "dev",
    name: "Developer",
    provider: "claude",
    model: "claude-opus-5",
    ...overrides,
  };
}

describe("agent-profile-attribution", () => {
  test("projects lightweight profile ref omitting empty icon and color", () => {
    expect(toAgentProfileRef(makeProfile())).toEqual({
      id: "dev",
      name: "Developer",
    });

    expect(
      toAgentProfileRef(
        makeProfile({
          id: "lead",
          name: "Team Lead",
          icon: "compass",
          color: "blue",
        }),
      ),
    ).toEqual({
      id: "lead",
      name: "Team Lead",
      icon: "compass",
      color: "blue",
    });
  });

  test("adopts when both prompts are empty or whitespace-only", () => {
    const promptless = makeProfile({ systemPrompt: "   " });
    expect(canAdoptProfileForSystemPrompt(undefined, promptless)).toBe(true);
    expect(canAdoptProfileForSystemPrompt("", promptless)).toBe(true);
    expect(canAdoptProfileForSystemPrompt("  \n ", promptless)).toBe(true);
  });

  test("adopts when trimmed prompts match and rejects when prompts differ", () => {
    const dev = makeProfile({ systemPrompt: "  You are a developer.  " });
    const lead = makeProfile({ id: "lead", name: "Team Lead", systemPrompt: "You are a lead." });
    const promptless = makeProfile({ id: "plain", name: "Plain", systemPrompt: undefined });

    expect(canAdoptProfileForSystemPrompt("You are a developer.", dev)).toBe(true);
    expect(canAdoptProfileForSystemPrompt("You are a developer.", lead)).toBe(false);
    expect(canAdoptProfileForSystemPrompt("You are a developer.", promptless)).toBe(false);
    expect(canAdoptProfileForSystemPrompt(undefined, dev)).toBe(false);
  });

  test("strips voice mode system prompt before comparing", () => {
    const devPrompt = "You are a developer.";
    const dev = makeProfile({ systemPrompt: devPrompt });
    const promptless = makeProfile({ id: "plain", name: "Plain" });

    expect(canAdoptProfileForSystemPrompt(buildVoiceModeSystemPrompt(devPrompt), dev)).toBe(true);
    expect(canAdoptProfileForSystemPrompt(buildVoiceModeSystemPrompt(undefined), promptless)).toBe(
      true,
    );
    expect(canAdoptProfileForSystemPrompt(buildVoiceModeSystemPrompt(undefined), dev)).toBe(false);
  });

  test("compares AgentProfileRef equality across all fields", () => {
    const base = { id: "dev", name: "Developer", icon: "code", color: "blue" };
    expect(isSameAgentProfileRef(base, { ...base })).toBe(true);
    expect(isSameAgentProfileRef(base, { ...base, name: "Dev" })).toBe(false);
    expect(isSameAgentProfileRef(base, { ...base, color: "green" })).toBe(false);
    expect(isSameAgentProfileRef(base, undefined)).toBe(false);
    expect(isSameAgentProfileRef(undefined, undefined)).toBe(true);
  });
});
