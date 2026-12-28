import { describe, expect, test } from "vitest";

import { buildProviderCommand } from "@/utils/provider-command-templates";

describe("buildProviderCommand", () => {
  test("builds Hermes resume commands from native session ids", () => {
    expect(
      buildProviderCommand({
        provider: "hermes",
        id: "resume",
        sessionId: "20260813_111500_abc123",
      }),
    ).toBe("hermes --resume 20260813_111500_abc123");
  });

  test("builds OpenCode resume commands from native session ids", () => {
    expect(
      buildProviderCommand({
        provider: "opencode",
        id: "resume",
        sessionId: "ses_abc123",
      }),
    ).toBe("opencode --session ses_abc123");
  });
});

describe("buildProviderCommand for derived providers", () => {
  test("keeps built-in resume commands unchanged without config", () => {
    expect(buildProviderCommand({ provider: "claude", id: "resume", sessionId: "abc" })).toBe(
      "claude --resume abc",
    );
  });

  test("returns null for an unknown provider with no extends", () => {
    expect(
      buildProviderCommand({
        provider: "custom",
        id: "resume",
        sessionId: "abc",
        providers: { custom: { env: { FOO: "1" } } },
      }),
    ).toBeNull();
  });

  test("falls back to the base provider and applies the profile env", () => {
    expect(
      buildProviderCommand({
        provider: "claude-team",
        id: "resume",
        sessionId: "abc",
        providers: {
          "claude-team": {
            extends: "claude",
            env: { CLAUDE_CONFIG_DIR: "/home/user/.claude-team" },
          },
        },
      }),
    ).toBe("CLAUDE_CONFIG_DIR=/home/user/.claude-team claude --resume abc");
  });

  test("shell-quotes env values and skips invalid env names", () => {
    expect(
      buildProviderCommand({
        provider: "claude-team",
        id: "resume",
        sessionId: "abc",
        providers: {
          "claude-team": {
            extends: "claude",
            env: { CLAUDE_CONFIG_DIR: "/home/my user/it's", "BAD NAME": "x" },
          },
        },
      }),
    ).toBe("CLAUDE_CONFIG_DIR='/home/my user/it'\\''s' claude --resume abc");
  });

  test("lets the derived profile env override the base provider env", () => {
    expect(
      buildProviderCommand({
        provider: "claude-team",
        id: "resume",
        sessionId: "abc",
        providers: {
          claude: { env: { CLAUDE_CONFIG_DIR: "/base", SHARED: "1" } },
          "claude-team": { extends: "claude", env: { CLAUDE_CONFIG_DIR: "/team" } },
        },
      }),
    ).toBe("CLAUDE_CONFIG_DIR=/team SHARED=1 claude --resume abc");
  });

  test("stops on an extends cycle", () => {
    expect(
      buildProviderCommand({
        provider: "a",
        id: "resume",
        sessionId: "abc",
        providers: { a: { extends: "b" }, b: { extends: "a" } },
      }),
    ).toBeNull();
  });
});
