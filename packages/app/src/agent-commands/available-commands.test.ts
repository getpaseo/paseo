import { describe, expect, it } from "vitest";
import type { AgentSlashCommand } from "./use-query";
import type { PluginClientSlashCommand } from "@/plugins/client-slash-commands";
import { availableCommandsOf, promptCommandsOf, type AvailableCommand } from "./available-commands";

function pluginCommand(name: string): PluginClientSlashCommand {
  return { pluginId: "acme", name, description: "", argumentHint: "", run: async () => {} };
}

function providerCommand(name: string, kind?: string): AgentSlashCommand {
  return { name, description: "", argumentHint: "", kind };
}

function names(entries: readonly AvailableCommand[]): string[] {
  return entries.map((entry) => `${entry.source}:${entry.command.name}`);
}

describe("availableCommandsOf", () => {
  it("keeps a plugin's name at the start and the agent's skill of that name after text", () => {
    const available = availableCommandsOf({
      commands: [providerCommand("review", "skill")],
      pluginCommands: [pluginCommand("review")],
      isDraftContext: false,
    });
    expect(names(available.atStart)).toContain("plugin:review");
    expect(names(available.atStart)).not.toContain("provider:review");
    expect(names(available.inline)).toEqual(["provider:review"]);

    // The pill follows what the menu picked at each place.
    const prompt = promptCommandsOf(available);
    expect(prompt.atStart).toContainEqual({ name: "review", kind: "command" });
    expect(prompt.inline).toEqual([{ name: "review", kind: "skill" }]);
  });

  it("offers an MCP command in the menu and prompt only on a supported agent", () => {
    const sources = {
      commands: [providerCommand("mcp")],
      pluginCommands: [],
      isDraftContext: false,
    };
    const supported = availableCommandsOf({ ...sources, supportsAgentMcp: true });
    expect(names(supported.atStart)).toEqual(["client:exit", "client:clear", "client:mcp"]);
    expect(promptCommandsOf(supported).atStart).toContainEqual({ name: "mcp", kind: "command" });
    expect(names(availableCommandsOf(sources).atStart)).toEqual([
      "client:exit",
      "client:clear",
      "provider:mcp",
    ]);
  });

  it("keeps Paseo's command names taken in a draft that cannot run them", () => {
    const available = availableCommandsOf({
      commands: [providerCommand("clear"), providerCommand("deploy")],
      pluginCommands: [],
      isDraftContext: true,
    });
    expect(names(available.atStart)).toEqual(["provider:deploy"]);

    expect(promptCommandsOf(available).atStart).toEqual([{ name: "deploy", kind: "command" }]);
  });
});
