import { z } from "zod";
import { BUILTIN_TOOL_GROUPS } from "./tool-groups.js";

export const BotDefaultPanelSchema = z.enum([
  "none",
  "files",
  "diff",
  "browser",
  "terminal",
  "video",
]);
export type BotDefaultPanel = z.infer<typeof BotDefaultPanelSchema>;

export const BotLaunchFieldSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(["text", "select", "toggle"]),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
  defaultValue: z.string().optional(),
  required: z.boolean().optional(),
});
export type BotLaunchField = z.infer<typeof BotLaunchFieldSchema>;

export const BotQuickPromptSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string(),
});
export type BotQuickPrompt = z.infer<typeof BotQuickPromptSchema>;

/** Id of the built-in Video Studio Bot preset. */
export const BUILTIN_VIDEO_BOT_ID = "video-studio";

/** Id of the built-in, locked Bot Builder that designs and registers other Bots. */
export const BUILTIN_BOT_BUILDER_ID = "bot-builder";

/** Studio skill directories Paseo bundles and enables on the built-in Video Studio Bot. */
export const BUNDLED_STUDIO_SKILLS = [
  "video-studio",
  "huashu-art-motion",
  "video-talkcraft",
] as const;

/**
 * A named launch bundle: a provider plus the agent-config values a client would
 * otherwise set one control at a time. Field names mirror `AgentSessionConfig`
 * so applying a profile is a copy rather than a translation table.
 *
 * `systemPrompt` is creation-only: clients apply it when starting a new agent
 * from the profile and omit it when applying the profile to a running agent.
 */
export const AgentProfileSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    /** A key into the client's icon registry, not a glyph. Unknown keys draw the default. */
    icon: z.string().optional(),
    /** An identity colour name shared with host badges. Unknown values draw unthemed. */
    color: z.string().optional(),
    provider: z.string(),
    model: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read as `options`.
    featureValues: z.record(z.string(), z.unknown()).optional(),
    /** Provider options applied when the profile creates an agent. */
    options: z.record(z.string(), z.unknown()).optional(),
    /** Creation-only system prompt applied when starting a new agent from this profile. */
    systemPrompt: z.string().optional(),
    /** Free text, surfaced to orchestrating agents by the `list_profiles` MCP tool. */
    notes: z.string().optional(),
    /** Marks a built-in Bot preset shipped with Paseo, such as `video-studio`. */
    isBuiltin: z.boolean().optional(),
    /** Marks an immutable built-in Bot definition such as `bot-builder`. */
    locked: z.boolean().optional(),
    /** Bundled built-in skill directory names enabled for this Bot. */
    skills: z.array(z.string()).optional(),
    /** Inline built-in skill/SOP markdown for user-created Bots. */
    skillInstructions: z.string().optional(),
    /** Paseo built-in tool groups enabled for this Bot. */
    toolGroups: z.array(z.enum(BUILTIN_TOOL_GROUPS)).optional(),
    /** Composer input placeholder override while this Bot is active. */
    placeholder: z.string().optional(),
    localSkillPaths: z.array(z.string()).optional(),
    mcpServers: z.array(z.string()).optional(),
    allowedWorkerBots: z.array(z.string()).optional(),
    defaultPanel: BotDefaultPanelSchema.optional(),
    launchFields: z.array(BotLaunchFieldSchema).optional(),
    quickPrompts: z.array(BotQuickPromptSchema).optional(),
    projectMemoryEnabled: z.boolean().optional(),
  })
  .passthrough();

export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const AgentSkillSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all") }),
  z.object({ mode: z.literal("custom"), skills: z.array(z.string()) }),
]);
export type AgentSkillSelection = z.infer<typeof AgentSkillSelectionSchema>;
