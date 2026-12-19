import { createHash } from "node:crypto";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderMode,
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

type NativeModeMetadata = Pick<
  ProviderMode,
  "permissionTier" | "colorTier" | "icon" | "isUnattended"
>;

const nativeModeMetadata = new Map<string, NativeModeMetadata>([
  ["ask", { permissionTier: "safe", colorTier: "safe", icon: "Shield" }],
  ["accept-edits", { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldPlus" }],
  ["smart-approve", { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldCheck" }],
  [
    "auto-approve",
    {
      permissionTier: "dangerous",
      colorTier: "dangerous",
      isUnattended: true,
      icon: "ShieldOff",
    },
  ],
]);

const modeMetadataFingerprint = createHash("sha256")
  .update(JSON.stringify([...nativeModeMetadata.entries()]))
  .digest("hex")
  .slice(0, 12);

const vibeModelMetadataSchema = z.object({
  thinking_levels: z.array(z.string().min(1)).optional(),
});

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map((mode) => {
    const metadata = nativeModeMetadata.get(mode.id);
    return metadata ? { ...mode, ...metadata } : mode;
  });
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
      modes: decorateModes(catalog.modes),
      models: catalog.models.map((model) =>
        decorateModelThinking(model, catalog.defaultThinkingOption),
      ),
    };
  },
  config(state) {
    return {
      ...state,
      modes: decorateModes(state.modes),
      models: state.models.map((model) => decorateModelThinking(model, state.thinkingOption)),
    };
  },
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
};

export function createMistralVibeProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "mistral-vibe",
    label: "Mistral Vibe",
    description: "Mistral's open-source coding assistant",
    icon: "icon.svg",
    command: ["vibe-acp"],
    acpOptions: {
      waitForInitialCommands: true,
    },
    transformers: [mistralVibe],
  });
  return {
    ...provider,
    // Invalidate on-demand disk catalogs automatically when mode metadata changes.
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      return key && `mode-metadata:${modeMetadataFingerprint}:${key}`;
    },
  };
}
