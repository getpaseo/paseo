import type { AgentSlashCommand } from "./use-query";
import {
  CLIENT_SLASH_COMMANDS,
  offersClientSlashCommand,
  type ClientSlashCommand,
} from "@/client-slash-commands";
import type { PluginClientSlashCommand } from "@/plugins/client-slash-commands";
import { mergeSlashCommandSources } from "@/plugins/client-slash-commands/model";
import type { PromptCommand, PromptCommands } from "@/rich-text";
import { filterInlineSkillCommandEntries } from "@/utils/agent-command-autocomplete";

// What a `/` in the prompt can name, by where it is typed. The command menu offers these names and
// the prompt shows the same names as pills, so a picked command or skill always becomes a pill.

export type AvailableCommand =
  | { source: "client"; command: ClientSlashCommand }
  | { source: "plugin"; command: PluginClientSlashCommand }
  | { source: "provider"; command: AgentSlashCommand };

export interface AvailableCommands {
  /** Names at the very start of the prompt. */
  atStart: AvailableCommand[];
  /** Names after whitespace anywhere else: only the agent's skills. */
  inline: AvailableCommand[];
}

export interface AvailableCommandsInput {
  commands: readonly AgentSlashCommand[];
  pluginCommands: readonly PluginClientSlashCommand[];
  /** A draft has no agent to run Paseo's own commands, but their names stay taken. */
  isDraftContext: boolean;
  supportsAgentMcp?: boolean;
  onPluginCollision?: (command: PluginClientSlashCommand, winner: "built-in" | "plugin") => void;
}

export function availableCommandsOf(input: AvailableCommandsInput): AvailableCommands {
  const atStart = mergeSlashCommandSources({
    builtIn: CLIENT_SLASH_COMMANDS.filter((command) =>
      offersClientSlashCommand(command, input.supportsAgentMcp),
    ),
    plugins: input.pluginCommands,
    provider: input.commands,
    onPluginCollision: input.onPluginCollision ?? (() => {}),
  })
    .filter((entry) => !input.isDraftContext || entry.source !== "built-in")
    .map((entry): AvailableCommand => {
      if (entry.source === "built-in") return { source: "client", command: entry.command };
      return entry;
    });
  const providerCommands = input.commands.map((command) => ({
    source: "provider" as const,
    command,
  }));
  return { atStart, inline: filterInlineSkillCommandEntries(providerCommands) };
}

function promptCommandsOfEntry(entry: AvailableCommand): PromptCommand[] {
  if (entry.source === "client") {
    return [entry.command.name, ...entry.command.aliases].map((name) => ({
      name,
      kind: "command",
    }));
  }
  const isSkill = entry.source === "provider" && entry.command.kind === "skill";
  return [{ name: entry.command.name, kind: isSkill ? "skill" : "command" }];
}

/** The names the prompt shows as pills: the ones the menu offers at each position. */
export function promptCommandsOf(available: AvailableCommands): PromptCommands {
  return {
    atStart: available.atStart.flatMap(promptCommandsOfEntry),
    inline: available.inline.flatMap(promptCommandsOfEntry),
  };
}
