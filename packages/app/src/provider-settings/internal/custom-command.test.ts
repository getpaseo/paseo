import { describe, expect, it } from "vitest";
import { getAcpProviderCatalog } from "@/hooks/use-acp-provider-catalog";
import { createCustomCommandId, newCustomCommandConfig, readCustomCommand } from "./custom-command";

const registryId = getAcpProviderCatalog()[0].id;
const none = new Set<string>();

describe("custom command providers", () => {
  it("takes its ID from the name", () => {
    expect(createCustomCommandId("My agent!", none)).toBe("my-agent");
    expect(createCustomCommandId("2nd Agent", none)).toBe("provider-2nd-agent");
    expect(createCustomCommandId("私のエージェント", none)).toBe("provider");
  });

  it("numbers an ID another provider holds", () => {
    expect(createCustomCommandId("Claude", new Set(["claude", "claude-2"]))).toBe("claude-3");
  });

  it("never takes a registry provider's ID", () => {
    expect(createCustomCommandId(registryId, none)).toBe(`${registryId}-2`);
  });

  it.each([
    ["Claude", "claude-2"],
    ["Codex", "codex-2"],
    ["ACP", "acp-2"],
  ])("never takes a built-in ID or the ACP base: %s", (name, expected) => {
    expect(createCustomCommandId(name, none)).toBe(expected);
  });

  it("saves the name and command as an ACP provider", () => {
    expect(newCustomCommandConfig({ name: " My agent ", command: ["my-agent", "--acp"] })).toEqual({
      extends: "acp",
      label: "My agent",
      command: ["my-agent", "--acp"],
    });
  });

  it("reads back the command the user typed", () => {
    const configured = { "my-agent": { extends: "acp", command: ["my-agent", "--acp"] } };

    expect(readCustomCommand("my-agent", configured)).toEqual(["my-agent", "--acp"]);
  });

  it.each([
    ["a built-in", "claude", { command: ["/opt/claude"] }],
    ["a duplicate", "claude-work", { extends: "claude" }],
    ["a registry provider", registryId, { extends: "acp", command: ["registry-agent"] }],
    ["a plugin provider", "direct-example", {}],
    ["a provider config does not hold", "mock", undefined],
  ])("has no command to edit for %s", (_kind, providerId, entry) => {
    expect(readCustomCommand(providerId, entry ? { [providerId]: entry } : {})).toBeNull();
  });
});
