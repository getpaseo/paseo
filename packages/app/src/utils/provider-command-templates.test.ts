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

  test("unwraps plugin persistence handles for Antigravity and Hermes resume commands", () => {
    expect(
      buildProviderCommand({
        provider: "antigravity",
        id: "resume",
        sessionId:
          'plugin:{"version":1,"data":{"sessionId":"149ae7a3-31ca-470b-a47c-a1b561072f6f"}}',
      }),
    ).toBe("agy --resume 149ae7a3-31ca-470b-a47c-a1b561072f6f");
    expect(
      buildProviderCommand({
        provider: "antigravity",
        id: "resume",
        sessionId: 'plugin:{"version":1,"data":{"conversationId":"legacy-conv-1"}}',
      }),
    ).toBe("agy --resume legacy-conv-1");
    expect(
      buildProviderCommand({
        provider: "hermes",
        id: "resume",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"20260813_111500_abc123"}}',
      }),
    ).toBe("hermes --resume 20260813_111500_abc123");
    expect(
      buildProviderCommand({
        provider: "antigravity",
        id: "resume",
        sessionId: "plugin:{invalid-json",
      }),
    ).toBeNull();
  });

  test("builds Copilot, Cursor, and Grok resume commands", () => {
    expect(
      buildProviderCommand({
        provider: "copilot",
        id: "resume",
        sessionId: "cop-123",
      }),
    ).toBe("copilot --resume=cop-123");
    expect(
      buildProviderCommand({
        provider: "cursor",
        id: "resume",
        sessionId: "cur-123",
      }),
    ).toBe("cursor-agent --resume cur-123");
    expect(
      buildProviderCommand({
        provider: "grok",
        id: "resume",
        sessionId: "01a227b4-ba5a-7141-ac6c-2bdc89851b5c",
      }),
    ).toBe("grok --resume 01a227b4-ba5a-7141-ac6c-2bdc89851b5c");
  });
});
