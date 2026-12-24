import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";

export function resolveProviderSnapshotEntry(
  entries: readonly ProviderSnapshotEntry[] | null | undefined,
  provider: string | null | undefined,
): ProviderSnapshotEntry | null {
  if (!entries || !provider) return null;
  return entries.find((entry) => entry.provider === provider) ?? null;
}

export function findModelByReference(
  models: AgentModelDefinition[] | null,
  modelId: string,
): AgentModelDefinition | null {
  if (!models || models.length === 0) return null;
  const normalizedModelId = modelId.trim();
  if (!normalizedModelId) return null;
  return (
    models.find((model) => model.id === normalizedModelId) ??
    models.find((model) => model.aliases?.includes(normalizedModelId)) ??
    null
  );
}

export function filterSelectableModels(
  models: AgentModelDefinition[] | null,
): AgentModelDefinition[] | null {
  return models?.filter((model) => model.isSelectable !== false) ?? null;
}

export interface ShortModelLabel {
  prefix: string | null;
  name: string;
}

/**
 * Splits slash-qualified routing IDs (e.g. `openrouter/moonshotai/kimi-k3.1-pro`)
 * into a quiet prefix and the model's short name so dense rows stay readable.
 */
export function formatShortModelLabel(modelIdOrLabel: string): ShortModelLabel {
  const trimmed = modelIdOrLabel.trim();
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0 || lastSlash >= trimmed.length - 1) {
    return { prefix: null, name: trimmed };
  }
  return {
    prefix: trimmed.slice(0, lastSlash + 1),
    name: trimmed.slice(lastSlash + 1),
  };
}
