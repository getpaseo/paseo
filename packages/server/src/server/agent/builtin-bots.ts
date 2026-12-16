import {
  BUNDLED_STUDIO_SKILLS,
  BUILTIN_VIDEO_BOT_ID,
  type AgentProfile,
} from "@getpaseo/protocol/messages";

export const BUILTIN_VIDEO_BOT_NOTES =
  "Built-in multi-agent video production director (Video Studio, Huashu Art Motion, Video Talkcraft).";

/**
 * The Video Studio Bot a daemon seeds into its agent profiles when none were saved. It always
 * ships with all three bundled playbooks and only the video and orchestration tool groups, so
 * the Director never sees the host's other skills or tools.
 */
export function createBuiltinVideoStudioBot(preferredProvider?: string): AgentProfile {
  return {
    id: BUILTIN_VIDEO_BOT_ID,
    name: "Video Studio",
    icon: "sparkles",
    provider: preferredProvider ?? "claude",
    isBuiltin: true,
    skills: [...BUNDLED_STUDIO_SKILLS],
    toolGroups: ["video", "orchestration"],
    notes: BUILTIN_VIDEO_BOT_NOTES,
  };
}
