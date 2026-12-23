import { describe, expect, it } from "vitest";
import { resolveToolCallIconName } from "./tool-call-icon-name";

describe("resolveToolCallIconName", () => {
  it("uses the bot icon for task sub-agent details", () => {
    const icon = resolveToolCallIconName("Task", {
      type: "sub_agent",
      subAgentType: "Explore",
      description: "Inspect repository",
      log: "[Read] README.md",
    });

    expect(icon).toBe("bot");
  });

  it("uses the bot icon for task calls without canonical detail", () => {
    const icon = resolveToolCallIconName("Task", {
      type: "unknown",
      input: null,
      output: null,
    });

    expect(icon).toBe("bot");
    expect(resolveToolCallIconName("Task")).toBe("bot");
  });

  it("keeps the brain icon override for thinking calls with unknown detail", () => {
    const icon = resolveToolCallIconName("thinking", {
      type: "unknown",
      input: null,
      output: null,
    });

    expect(icon).toBe("brain");
  });

  it("uses the custom icon from plain_text detail", () => {
    const icon = resolveToolCallIconName("custom_tool", {
      type: "plain_text",
      label: "Background task completed",
      icon: "sparkles",
      text: "notification payload",
    });

    expect(icon).toBe("sparkles");
  });

  it("does not special-case skill tool names", () => {
    const icon = resolveToolCallIconName("skill", {
      type: "plain_text",
      label: "Skill output",
    });

    expect(icon).toBe("wrench");
  });

  it("uses the plain-text icon a daemon notification names", () => {
    expect(
      resolveToolCallIconName("agent_finished", { type: "plain_text", text: "Done.", icon: "bot" }),
    ).toBe("bot");
  });
});

describe("resolveToolCallIconName with an MCP identity", () => {
  it("shows the Paseo icon for a Paseo tool however the provider spells it", () => {
    const mcp = { server: "paseo", tool: "create_agent" };

    expect(resolveToolCallIconName("paseo_create_agent", undefined, mcp)).toBe("paseo");
  });

  it("trusts the identity over a name that only looks like a Paseo tool", () => {
    const mcp = { server: "docs", tool: "paseo__search" };

    expect(resolveToolCallIconName("mcp__paseo__search", undefined, mcp)).toBe("wrench");
  });
});
