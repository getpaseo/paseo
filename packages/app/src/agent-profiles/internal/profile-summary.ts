import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { formatAgentModeLabel, formatThinkingOptionLabel } from "@/agent-controls/labels";
import { formatShortModelLabel } from "@/provider-selection/model-catalog";

export interface AgentProfileTag {
  id: string;
  label: string;
}

export interface AgentProfileRosterSummary {
  providerLabel: string;
  modelLabel: string | null;
  modelPrefix: string | null;
  runtimeDetails: string[];
  allTags: AgentProfileTag[];
}

export function buildAgentProfileRosterSummary(input: {
  profile: AgentProfile;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  formatFeatureCount: (count: number) => string;
  systemPromptLabel?: string;
}): AgentProfileRosterSummary {
  const allTags = buildAgentProfileTags(input);
  const providerLabel =
    allTags.find((tag) => tag.id === "provider")?.label ?? input.profile.provider;
  const rawModel = allTags.find((tag) => tag.id === "model")?.label ?? null;
  const shortModel = rawModel ? formatShortModelLabel(rawModel) : null;
  const runtimeDetails = allTags.filter((tag) => tag.id !== "model").map((tag) => tag.label);
  return {
    providerLabel,
    modelLabel: shortModel?.name ?? null,
    modelPrefix: shortModel?.prefix ?? null,
    runtimeDetails,
    allTags,
  };
}

function findEntry(
  entries: readonly ProviderSnapshotEntry[],
  provider: string,
): ProviderSnapshotEntry | null {
  return entries.find((entry) => entry.provider === provider) ?? null;
}

function resolveModelTag(
  profile: AgentProfile,
  entry: ProviderSnapshotEntry | null,
): AgentProfileTag | null {
  const modelId = profile.model?.trim();
  if (!modelId) return null;
  const model = entry?.models?.find((candidate) => candidate.id === modelId);
  return { id: "model", label: model?.label ?? modelId };
}

function resolveModeTag(
  profile: AgentProfile,
  entry: ProviderSnapshotEntry | null,
): AgentProfileTag | null {
  const modeId = profile.modeId?.trim();
  if (!modeId) return null;
  const mode = entry?.modes?.find((candidate) => candidate.id === modeId);
  return { id: "mode", label: mode ? formatAgentModeLabel(mode) : modeId };
}

/**
 * The one-line résumé of a profile in the settings list. Every label falls back
 * to the stored id: a row must stay readable on a host whose provider catalog
 * is offline, or that no longer ships the model the profile names.
 */
export function buildAgentProfileTags(input: {
  profile: AgentProfile;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  formatFeatureCount: (count: number) => string;
  systemPromptLabel?: string;
}): AgentProfileTag[] {
  const entry = findEntry(input.entries ?? [], input.profile.provider);
  const tags: AgentProfileTag[] = [
    { id: "provider", label: entry?.label ?? input.profile.provider },
  ];
  const modelTag = resolveModelTag(input.profile, entry);
  if (modelTag) tags.push(modelTag);
  const modeTag = resolveModeTag(input.profile, entry);
  if (modeTag) tags.push(modeTag);

  const thinkingOptionId = input.profile.thinkingOptionId?.trim();
  if (thinkingOptionId) {
    tags.push({ id: "thinking", label: formatThinkingOptionLabel({ id: thinkingOptionId }) });
  }

  const featureCount = Object.keys(input.profile.options ?? {}).length;
  if (featureCount > 0) {
    tags.push({ id: "features", label: input.formatFeatureCount(featureCount) });
  }

  if (input.profile.systemPrompt?.trim() && input.systemPromptLabel) {
    tags.push({ id: "systemPrompt", label: input.systemPromptLabel });
  }

  return tags;
}
