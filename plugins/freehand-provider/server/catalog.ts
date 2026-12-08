import { createHash } from "node:crypto";
import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderMode,
  ProviderModel,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import type { FreehandModelsResponse, FreehandStateResponse } from "./wire.js";

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const EFFORT_LABELS: Record<string, string> = {
  none: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

// Freehand runs bash directly without per-command approval prompts.
export const modes: ProviderMode[] = [
  {
    id: "full-access",
    label: "Full access",
    description: "Freehand executes bash commands directly without approval prompts.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: false,
  },
];

export function formatEffortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? id;
}

export function toThinkingOptions(
  efforts: readonly string[],
  defaultEffort?: string | null,
): ProviderThinkingOption[] {
  const list = efforts.length > 0 ? efforts : [...DEFAULT_EFFORTS];
  return list.map((id) => ({
    id,
    label: formatEffortLabel(id),
    isDefault: defaultEffort ? id === defaultEffort : id === "high",
  }));
}

export function launchKey(launch: ProviderLaunch): string {
  const routingKeys = Object.keys(launch.env)
    .filter((key) =>
      /^(FREEHAND_|OPENAI_|ANTHROPIC_|AZURE_|AWS_|GOOGLE_|VERTEX_|XDG_|HOME$|PATH$|HTTP_PROXY$|HTTPS_PROXY$|NO_PROXY$)/.test(
        key,
      ),
    )
    .sort();
  const environment = routingKeys.map((key) => [key, launch.env[key]]);
  return createHash("sha256")
    .update(JSON.stringify([launch.command, launch.args, environment]))
    .digest("hex");
}

function toProviderModel(
  entry: FreehandModelsResponse["models"][number],
  effortsByModel: Record<string, string[]>,
  currentModel: string | undefined,
  defaultEffort: string | undefined,
): ProviderModel {
  if (typeof entry === "string") {
    return {
      id: entry,
      label: entry,
      isDefault: entry === currentModel,
      thinkingOptions: toThinkingOptions(effortsByModel[entry] ?? [], defaultEffort),
      defaultThinkingOptionId: defaultEffort,
    };
  }
  const rawEfforts =
    entry.efforts && entry.efforts.length > 0 ? entry.efforts : (effortsByModel[entry.id] ?? []);
  return {
    id: entry.id,
    label: entry.label ?? entry.name ?? entry.id,
    isDefault: entry.id === currentModel,
    contextWindowMaxTokens: entry.context_window ?? undefined,
    thinkingOptions: toThinkingOptions(rawEfforts, defaultEffort),
    defaultThinkingOptionId: defaultEffort,
  };
}

export function presentCatalog(
  modelsResponse: FreehandModelsResponse,
  stateResponse?: FreehandStateResponse,
): ProviderCatalog {
  const currentModel = modelsResponse.current ?? stateResponse?.model ?? undefined;
  const defaultEffort = stateResponse?.reasoning_effort ?? undefined;
  const seen = new Set<string>();
  const models: ProviderModel[] = [];

  for (const entry of modelsResponse.models) {
    const id = typeof entry === "string" ? entry : entry.id;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(toProviderModel(entry, modelsResponse.efforts, currentModel, defaultEffort));
  }

  if (currentModel && !seen.has(currentModel)) {
    models.unshift(
      toProviderModel(currentModel, modelsResponse.efforts, currentModel, defaultEffort),
    );
  }

  return {
    models,
    modes,
    defaultMode: "full-access",
    defaultModel: currentModel ?? models[0]?.id,
    defaultThinkingOption: defaultEffort,
  };
}
