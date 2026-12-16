import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { BUILTIN_VIDEO_BOT_ID, type AgentProfile } from "@getpaseo/protocol/messages";

export const GENERAL_BOT_ID = "none";

export interface ActiveDraftAgentProfile {
  id: string;
  name: string;
  placeholder: string | null;
  skills: string[];
}

export interface DraftAgentProfileMetadata {
  agentProfileId: JsonValue;
  botSkills?: JsonValue;
}

export type DraftAgentProfileMetadataPatch = Record<keyof DraftAgentProfileMetadata, JsonValue>;

function profileSkills(profile: AgentProfile): string[] {
  return (profile.skills ?? []).filter((skill): skill is string => typeof skill === "string");
}

/**
 * An unset draft uses the bundled Video Studio Bot when its host offers it. A
 * stored selection, including "none" or a deleted Bot, is authoritative.
 */
export function resolveActiveDraftAgentProfile(
  profiles: readonly AgentProfile[] | null,
  metadata: Readonly<Record<string, JsonValue>>,
): AgentProfile | null {
  let selectedId: string | null = null;
  if (typeof metadata.agentProfileId === "string") {
    selectedId = metadata.agentProfileId;
  } else if (profiles?.some((profile) => profile.id === BUILTIN_VIDEO_BOT_ID)) {
    selectedId = BUILTIN_VIDEO_BOT_ID;
  }
  if (!selectedId || selectedId === GENERAL_BOT_ID || !profiles) {
    return null;
  }
  return profiles.find((profile) => profile.id === selectedId) ?? null;
}

export function readActiveDraftAgentProfile(
  profiles: readonly AgentProfile[] | null,
  metadata: Readonly<Record<string, JsonValue>>,
): ActiveDraftAgentProfile | null {
  const profile = resolveActiveDraftAgentProfile(profiles, metadata);
  if (!profile) {
    return null;
  }
  return {
    id: profile.id,
    name: profile.name,
    placeholder: profile.placeholder?.trim() || null,
    skills: profileSkills(profile),
  };
}

export function buildDraftAgentProfileMetadata(
  profile: ActiveDraftAgentProfile | null,
): DraftAgentProfileMetadataPatch {
  return profile
    ? { agentProfileId: profile.id, botSkills: profile.skills }
    : { agentProfileId: GENERAL_BOT_ID, botSkills: null };
}

export function buildDraftProfileComposerPlaceholder(
  placeholder: string | null | undefined,
): string | undefined {
  return placeholder?.trim() || undefined;
}
