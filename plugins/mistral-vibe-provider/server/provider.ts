import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderModel,
  ProviderRegistration,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapToolCall } from "./tool-calls.js";

// Built-in commands from vibe.core.commands.builtin_registry; everything else in
// available_commands_update is a user-invocable skill.
const builtInCommands = new Set([
  "help",
  "compact",
  "reload",
  "log",
  "mcp",
  "teleport",
  "proxy-setup",
  "retry",
  "leanstall",
  "unleanstall",
  "data-retention",
  "usage",
]);

const modeMetadata: Readonly<Record<string, AcpModeMetadata>> = {
  ask: { permissionTier: "safe", colorTier: "safe", icon: "Shield" },
  "accept-edits": { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldPlus" },
  "smart-approve": { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldCheck" },
  "auto-approve": {
    permissionTier: "dangerous",
    colorTier: "dangerous",
    isUnattended: true,
    icon: "ShieldOff",
  },
};

const vibeModelMetadataSchema = z.object({
  thinking_levels: z.array(z.string().min(1)).optional(),
});

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function decorateModelThinking(
  model: ProviderModel,
  defaultThinkingOption: string | undefined,
): ProviderModel {
  const parsed = vibeModelMetadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success || parsed.data.thinking_levels === undefined) {
    return model;
  }
  const levels = parsed.data.thinking_levels;
  if (levels.length === 0) {
    return { ...model, thinkingOptions: [], defaultThinkingOptionId: undefined };
  }
  if (new Set(levels).size !== levels.length) {
    return model;
  }
  const defaultThinkingOptionId =
    defaultThinkingOption && levels.includes(defaultThinkingOption)
      ? defaultThinkingOption
      : undefined;
  return {
    ...model,
    thinkingOptions: levels.map((level) => {
      const option: ProviderThinkingOption = { id: level, label: capitalize(level) };
      if (level === defaultThinkingOptionId) option.isDefault = true;
      return option;
    }),
    defaultThinkingOptionId,
  };
}

const mistralVibe: AcpTransformer = {
  discover(catalog) {
    return {
      ...catalog,
      models: catalog.models.map((model) =>
        decorateModelThinking(model, catalog.defaultThinkingOption),
      ),
    };
  },
  config(state) {
    return {
      ...state,
      models: state.models.map((model) => decorateModelThinking(model, state.thinkingOption)),
    };
  },
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
};

export interface MistralVibeProviderOptions {
  initialCommandsTimeoutMs?: number;
}

export function createMistralVibeProvider(
  options?: MistralVibeProviderOptions,
): ProviderRegistration {
  return runAcpProvider({
    id: "mistral-vibe",
    label: "Mistral Vibe",
    description: "Mistral's open-source coding assistant",
    icon: "icon.svg",
    command: ["vibe-acp"],
    acpOptions: {
      waitForInitialCommands: true,
      initialCommandsTimeoutMs: options?.initialCommandsTimeoutMs,
      modeMetadata,
    },
    transformers: [mistralVibe],
  });
}
