import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  BUILTIN_BOT_BUILDER_ID,
  BUILTIN_VIDEO_BOT_ID,
  type AgentProfile,
} from "@getpaseo/protocol/messages";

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
 * An unset draft uses the bundled Video Studio Bot when its host offers it. When
 * the user has removed Video Studio, an unset draft stays on General rather than
 * resurrecting a Bot that is no longer on the host. A stored selection, including
 * "none" or a deleted Bot, is authoritative.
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

/**
 * The Bot a `/new?botId=` launch asks the draft to open with, or null when the
 * launch names none.
 */
export function normalizeInitialBotId(botId: string | null | undefined): string | null {
  const trimmed = botId?.trim() ?? "";
  return trimmed || null;
}

/** What seeding a launch's Bot puts into an untouched draft. */
export interface InitialBotSeed {
  metadata: DraftAgentProfileMetadataPatch;
  /** A Bot's stored model, unless the Bot leaves model choice to the composer. */
  modelId: string | null;
  provider: string;
  options: NonNullable<AgentProfile["options"]>;
}

/**
 * Seeds a draft opened for a specific Bot (a Bot row's "New session"). Bot Builder
 * is deliberately left without its stored model: building Bots is the composer's
 * model choice to make, while its provider, prompt and options still apply.
 */
export function buildInitialBotSeed(input: {
  /** The launch's Bot. */
  botId: string;
  /** The Bot as stored on the host, once the host's profiles have loaded. */
  profile: AgentProfile;
}): InitialBotSeed {
  return {
    metadata: {
      agentProfileId: input.profile.id,
      botSkills: profileSkills(input.profile),
    },
    modelId:
      input.profile.id === BUILTIN_BOT_BUILDER_ID ? null : input.profile.model?.trim() || null,
    provider: input.profile.provider,
    options: { ...input.profile.options },
  };
}
