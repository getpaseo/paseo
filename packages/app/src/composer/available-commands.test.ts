import { describe, expect, it } from "vitest";
import type { AgentSlashCommand } from "@/agent-commands";
import type { PluginClientSlashCommand } from "@/plugins/client-slash-commands";
import { createPromptLanguage, promptTokenizerOf } from "@/rich-text";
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
    const tokenize = promptTokenizerOf(createPromptLanguage(promptCommandsOf(available)));
    expect(tokenize("/review now")[0]).toMatchObject({ kind: "command" });
    expect(tokenize("please /review now")[0]).toMatchObject({ kind: "skill" });
  });

  it("keeps Paseo's command names taken in a draft that cannot run them", () => {
    const available = availableCommandsOf({
      commands: [providerCommand("clear"), providerCommand("deploy")],
      pluginCommands: [],
      isDraftContext: true,
    });
    expect(names(available.atStart)).toEqual(["provider:deploy"]);

    const tokenize = promptTokenizerOf(createPromptLanguage(promptCommandsOf(available)));
    expect(tokenize("/clear now")).toEqual([]);
    expect(tokenize("/deploy now")[0]).toMatchObject({ kind: "command" });
  });
});
