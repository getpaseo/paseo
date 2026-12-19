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

  const nativeId = "119830f6-909e-46d1-b58b-13a1726080ae";

  test.each(["sessionId", "conversationId"])(
    "builds an Antigravity resume command from a persisted %s",
    (key) => {
      expect(
        buildProviderCommand({
          provider: "antigravity",
          id: "resume",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { [key]: nativeId } })}`,
        }),
      ).toBe(`agy --conversation ${nativeId}`);
    },
  );

  test("reads Antigravity's structured plugin persistence when available", () => {
    expect(
      buildProviderCommand({
        provider: "antigravity",
        id: "resume",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"older-id"}}',
        pluginPersistence: { version: 1, data: { sessionId: nativeId } },
      }),
    ).toBe(`agy --conversation ${nativeId}`);
  });

  test.each([
    nativeId,
    "plugin:malformed",
    'plugin:{"version":2,"data":{"sessionId":"other"}}',
    'plugin:{"version":1,"data":null}',
    'plugin:{"version":1,"data":{"sessionId":42}}',
    'plugin:{"version":1,"data":{"sessionId":""}}',
    'plugin:{"version":1,"data":{"sessionId":"id; printf unsafe"}}',
    'plugin:{"version":1,"data":{"sessionId":"--help"}}',
    `plugin:${JSON.stringify({ version: 1, data: { sessionId: "id\n" } })}`,
  ])("rejects an invalid Antigravity persistence handle: %s", (sessionId) => {
    expect(buildProviderCommand({ provider: "antigravity", id: "resume", sessionId })).toBeNull();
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

  test("builds a resume command for a custom provider extending antigravity with env", () => {
    expect(
      buildProviderCommand({
        provider: "antigravity-work",
        id: "resume",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"conv-123"}}',
        providers: {
          "antigravity-work": {
            extends: "antigravity",
            env: { AGY_PROFILE: "work" },
          },
        },
      }),
    ).toBe("AGY_PROFILE=work agy --conversation conv-123");
  });

  test("builds a resume command for an external ACP Antigravity provider", () => {
    expect(
      buildProviderCommand({
        provider: "agy",
        id: "resume",
        sessionId: "119830f6-909e-46d1-b58b-13a1726080ae",
        providers: {
          agy: {
            type: "acp",
            command: ["/usr/local/bin/agy", "acp"],
            env: { AGY_ENV: "dev" },
          },
        },
      }),
    ).toBe("AGY_ENV=dev agy --conversation 119830f6-909e-46d1-b58b-13a1726080ae");
  });

  test("rejects unsafe session ids on an external ACP Antigravity provider", () => {
    expect(
      buildProviderCommand({
        provider: "agy",
        id: "resume",
        sessionId: "--help",
        providers: {
          agy: { type: "acp", command: ["agy", "acp"] },
        },
      }),
    ).toBeNull();
  });
});
