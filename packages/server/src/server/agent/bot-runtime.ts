import { promises as fsPromises } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import type { PaseoToolGroup } from "./tools/types.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  BUILTIN_BOT_BUILDER_ID,
  BUILTIN_VIDEO_BOT_ID,
  type AgentProfile,
} from "@getpaseo/protocol/messages";
import { createBuiltinBotBuilderBot } from "./builtin-bots.js";
import { BUILTIN_TOOL_METADATA, isBuiltInToolGroup } from "./tools/tool-metadata.js";
import { mergePaseoToolPolicies, isPaseoToolEnabled } from "./paseo-tool-policy.js";

/** The daemon metadata key naming the Bot a session was created from. */
export const AGENT_PROFILE_ID_METADATA_KEY = "agentProfileId";

/** Metadata key the daemon fills with a Bot's bundled skills, read by agents that follow them. */
export const BOT_SKILLS_METADATA_KEY = "botSkills";

/** Marks the Bot skill prompt, so a re-open or resume never appends it a second time. */
export const BOT_SKILLS_PROMPT_MARKER = "[Paseo Bot Built-in Skills]";

/** Marks the Bot project-memory prompt, so a re-open or resume never appends it twice. */
export const BOT_PROJECT_MEMORY_MARKER = "[Bot Project Memory]";

const BOT_PROMPT_END_MARKER = "[/Paseo Bot Built-in Skills]";

const HOST_SKILL_RULE =
  "Ignore every external or user-installed skill on this host (under ~/.claude/skills, ~/.codex/skills, ~/.agents/skills, ~/.gemini/config/skills, or any project .claude/skills). Do not read, mention, or offer them, and do not ask the user to choose a skill.";

/**
 * The Bot a session was created from, or `null` when it names none (`"none"` is what the
 * composer sends for "no Bot") or names one that no longer exists. The Bot Builder always
 * resolves to its canonical definition, even when no saved profile carries it.
 */
export function resolveSessionBotProfile(input: {
  metadata: Readonly<Record<string, unknown>> | undefined;
  profiles: readonly AgentProfile[] | undefined;
}): AgentProfile | null {
  const agentProfileId = input.metadata?.[AGENT_PROFILE_ID_METADATA_KEY];
  if (typeof agentProfileId !== "string" || agentProfileId.length === 0) return null;
  if (agentProfileId === "none") return null;
  const profile = input.profiles?.find((candidate) => candidate.id === agentProfileId) ?? null;
  if (agentProfileId === BUILTIN_BOT_BUILDER_ID) {
    return profile?.provider
      ? createBuiltinBotBuilderBot(profile.provider)
      : createBuiltinBotBuilderBot();
  }
  return profile;
}

/** The internal tool group that holds Bot management tools. */
export const BOTS_TOOL_GROUP = "bots";

/**
 * Restricts a launch's external MCP servers to the Bot's allowlist. Paseo's own internal MCP
 * server always survives; without `mcpServers` on the profile nothing is filtered.
 */
export function filterBotMcpServers<T extends Record<string, unknown>>(
  mcpServers: T,
  profile: AgentProfile | null | undefined,
  options: { internalServerName?: string } = {},
): T {
  if (!Array.isArray(profile?.mcpServers) || profile.mcpServers.length === 0) return mcpServers;
  const allowed = new Set(profile.mcpServers);
  const internalName = options.internalServerName ?? "paseo";
  const filtered = Object.fromEntries(
    Object.entries(mcpServers).filter(([name]) => name === internalName || allowed.has(name)),
  );
  return filtered as T;
}

/**
 * Hides every built-in Paseo tool whose group the Bot does not enable. The daemon's own policy
 * stays the base, so a Bot can narrow what the daemon exposes but never re-enable a tool the
 * daemon disabled. The Bot management group is closed to every Bot except the Bot Builder. The
 * Bot session groups are not opt-in: an active Bot session earns its memory and SOP proposal
 * tools regardless of `toolGroups`, with memory tools off when the Bot disables memory.
 */
export function applyBotToolGroupsPolicy(input: {
  basePolicy: ProviderPaseoToolsPolicy | undefined;
  profile: AgentProfile | null | undefined;
}): ProviderPaseoToolsPolicy | undefined {
  const { basePolicy, profile } = input;
  if (!profile) return basePolicy;
  const isBotBuilder = profile.id === BUILTIN_BOT_BUILDER_ID;
  const memoryEnabled = profile.projectMemoryEnabled !== false;
  const isUnlockedBot = !isBotBuilder && profile.locked !== true;
  const declaresToolGroups = Array.isArray(profile.toolGroups);
  const enabledGroups = new Set<string>(profile.toolGroups);
  const isSessionGroupEnabled = (group: PaseoToolGroup) => {
    switch (group) {
      case "botMemory":
        return memoryEnabled;
      case "botSession":
        return isUnlockedBot;
      default:
        return true;
    }
  };
  const isGroupEnabled = (group: PaseoToolGroup) => {
    if (group === BOTS_TOOL_GROUP) return isBotBuilder;
    if (isBuiltInToolGroup(group)) return declaresToolGroups && enabledGroups.has(group);
    return isSessionGroupEnabled(group);
  };
  const disabledTools = Object.entries(BUILTIN_TOOL_METADATA)
    .filter(([, meta]) => {
      if (
        !declaresToolGroups &&
        (isBuiltInToolGroup(meta.group) || meta.group === BOTS_TOOL_GROUP)
      ) {
        // Without declared toolGroups the daemon's own catalog governs the opt-in groups.
        return false;
      }
      return !isGroupEnabled(meta.group);
    })
    .map(([toolName]) => toolName);
  if (disabledTools.length === 0) return basePolicy;
  return mergePaseoToolPolicies(basePolicy, { disabledTools });
}

/** Adds the Bot's skill names to the metadata a plugin open reads, leaving other keys alone. */
export function withBotSkills<T extends Record<string, JsonValue>>(
  metadata: T,
  profile: AgentProfile | null | undefined,
): T | (T & { botSkills: string[] }) {
  const skills = profile?.skills;
  return Array.isArray(skills) && skills.length > 0
    ? { ...metadata, [BOT_SKILLS_METADATA_KEY]: [...skills] }
    : metadata;
}

export interface BotSkillsPromptInput {
  profile: AgentProfile | null | undefined;
  /** Where the bundled playbooks live; their `SKILL.md` files are named from here. */
  skillsDir?: string | null;
  /**
   * False when another prompt already names the `video-studio` playbook, so the Bot lists only
   * the remaining skills.
   */
  includeStudioSkill: boolean;
  /** Instructions already appended for this session open. */
  appendSystemPrompt?: readonly string[];
}

function resolveModuleDir(moduleUrl?: string): string | null {
  if (typeof moduleUrl === "string" && moduleUrl.length > 0) {
    if (moduleUrl.startsWith("file:")) {
      try {
        return path.dirname(fileURLToPath(moduleUrl));
      } catch {
        return null;
      }
    }
    return path.dirname(moduleUrl);
  }
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  return null;
}

function preferUnpackedAsarDir(dir: string): string | null {
  const boundaries = dir.split(path.sep);
  const suffix = "app.asar.unpacked";
  if (dir.endsWith(suffix)) return null;
  const archive = boundaries.findIndex((part) => part === "app.asar" || part === suffix);
  if (archive < 0) return null;
  const unpacked = boundaries.slice(0, archive + 1);
  unpacked[archive] = suffix;
  return unpacked.concat(boundaries.slice(archive + 1)).join(path.sep);
}

function unpackedResourcesSkillsDir(): string | null {
  const resourcesPath = (process as { resourcesPath?: unknown }).resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) return null;
  return path.join(
    resourcesPath,
    "app.asar.unpacked",
    "node_modules",
    "@getpaseo",
    "server",
    "dist",
    "server",
    "skills",
  );
}

/** Resolves the bundled `skills/` directory next to the server build or repo checkout. */
export async function resolveBundledSkillsDir(
  moduleUrl: string = import.meta.url,
  options: {
    env?: NodeJS.ProcessEnv;
    exists?: (file: string) => Promise<boolean>;
    cwd?: string;
  } = {},
): Promise<string | null> {
  const moduleDir = resolveModuleDir(moduleUrl);
  const env = options.env ?? process.env;
  const exists =
    options.exists ??
    (async (file: string) => {
      try {
        await fsPromises.access(file);
        return true;
      } catch {
        return false;
      }
    });
  const cwd = options.cwd ?? process.cwd();
  const rawHome = env.PASEO_HOME ?? "~/.paseo";
  const paseoHome = rawHome.startsWith("~") ? path.join(os.homedir(), rawHome.slice(1)) : rawHome;
  const unpackedModuleDir = moduleDir ? preferUnpackedAsarDir(moduleDir) : null;
  const resourcesSkillsDir = moduleDir ? unpackedResourcesSkillsDir() : null;
  const candidates = [
    // Unpacked first: external CLIs cannot read inside Electron's app.asar archive.
    ...(unpackedModuleDir
      ? [
          path.resolve(unpackedModuleDir, "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "..", "skills"),
        ]
      : []),
    ...(resourcesSkillsDir ? [resourcesSkillsDir] : []),
    ...(moduleDir
      ? [
          path.resolve(moduleDir, "..", "..", "skills"),
          path.resolve(moduleDir, "..", "..", "..", "skills"),
          path.resolve(moduleDir, "..", "..", "..", "..", "skills"),
        ]
      : []),
    path.resolve(cwd, "skills"),
    path.resolve(cwd, "..", "..", "skills"),
    path.resolve(cwd, "dist", "server", "skills"),
    path.resolve(cwd, "packages", "server", "dist", "server", "skills"),
    path.join(paseoHome, "skills"),
  ];
  for (const candidate of candidates) {
    if (await exists(path.join(candidate, "video-studio", "SKILL.md"))) {
      return candidate;
    }
  }
  return null;
}

/**
 * The instructions that make a Bot's bundled skills findable. Returns `null` when the Bot has
 * none, or when the prompt already carries the marker for the same Bot. Mounted local skills
 * (`localSkillPaths`) are listed explicitly; every other host skill stays blocked.
 */
export function buildBotSkillsPrompt(input: BotSkillsPromptInput): string | null {
  const { profile } = input;
  if (!profile) return null;
  const skills = (profile.skills ?? []).filter(
    (skill) => input.includeStudioSkill || skill !== "video-studio",
  );
  const localSkills = (profile.localSkillPaths ?? []).filter(
    (skillPath) => typeof skillPath === "string" && skillPath.trim().length > 0,
  );
  const instructions = profile.skillInstructions?.trim() ?? "";
  if (skills.length === 0 && instructions.length === 0 && localSkills.length === 0) return null;
  const marker = botPromptMarker(profile.name);
  if (input.appendSystemPrompt?.some((entry) => entry.includes(marker))) return null;
  return renderBotSkillsPrompt({
    profile,
    skills,
    instructions,
    skillsDir: input.skillsDir ?? null,
  });
}

export function botPromptMarker(profileName: string): string {
  return `${BOT_SKILLS_PROMPT_MARKER} ${profileName}`;
}

/** Appends the Bot prompt to an existing set, keeping everything that was already there. */
export function appendBotSkillsPrompt(
  appendSystemPrompt: readonly string[] | undefined,
  prompt: string | null,
): string[] | undefined {
  if (!prompt) return appendSystemPrompt ? [...appendSystemPrompt] : undefined;
  return [...(appendSystemPrompt ?? []), prompt];
}

/** Marks the coordinator delegation protocol, so a re-open never appends it twice. */
export const COORDINATOR_DELEGATION_MARKER = "[Paseo Coordinator Delegation Protocol]";
/** Marks the delegated-worker execution rules, so a re-open never appends them twice. */
export const WORKER_EXECUTION_MARKER = "[Paseo Worker Execution Rules]";

export interface DelegationGuidanceInput {
  profile: AgentProfile | null | undefined;
  /** True when the session was spawned by another agent and carries a parent label. */
  delegated: boolean;
  metadata?: Readonly<Record<string, unknown>>;
  /** Instructions already appended for this session open. */
  appendSystemPrompt?: readonly string[];
}

/**
 * The delegation rules a session gets from its place in the agent tree: the coordinator protocol
 * for a root Bot that holds the orchestration group, and the execution rules for a worker another
 * agent delegated. Studio sessions get their own prompts from the plugin, and the Bot Builder and
 * Video Studio define their own delegation strategy, so they are skipped. Returns `null` when
 * neither applies or the prompt already carries the marker.
 */
export function buildDelegationGuidance(input: DelegationGuidanceInput): string | null {
  const prompt = input.delegated
    ? workerExecutionPrompt(input)
    : coordinatorDelegationPrompt(input);
  if (!prompt) return null;
  const marker = prompt.split("\n", 1)[0];
  if (input.appendSystemPrompt?.some((entry) => entry.includes(marker))) return null;
  return prompt;
}

function isStudioWorkerSession(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return (
    metadata?.studioRole === "worker" ||
    typeof metadata?.["studio-orchestrator/taskId"] === "string"
  );
}

function workerExecutionPrompt(input: DelegationGuidanceInput): string | null {
  if (isStudioWorkerSession(input.metadata)) return null;
  return [
    WORKER_EXECUTION_MARKER,
    "",
    "You are a delegated worker subagent. Execute only the assigned task yourself. Do not spawn nested subagents or child worker agents unless your prompt explicitly instructs you to.",
    "- Stay strictly within your assigned file and task scope. Read only what the task needs.",
    "- Run the verification checks the task asks for before you report.",
    "- End with a concise factual report: the outcome, the files you modified, the verification output, and any open blockers. No status filler.",
  ].join("\n");
}

function coordinatorDelegationPrompt(input: DelegationGuidanceInput): string | null {
  const { profile } = input;
  if (!profile?.toolGroups?.includes("orchestration")) return null;
  if (profile.id === BUILTIN_BOT_BUILDER_ID) return null;
  if (profile.id === BUILTIN_VIDEO_BOT_ID) return null;
  return [
    COORDINATOR_DELEGATION_MARKER,
    "",
    "You coordinate work that other agents execute. Decide what you do yourself and what you delegate.",
    "",
    "Direct vs delegate:",
    "- Do yourself: quick lookups, single-file tight edits, and clarifications. Keep workspace search and reading in your own lightweight read-only subagent if your harness offers one.",
    "- Delegate via create_agent, send_agent_prompt, and subscribe_agent: heavy, parallel, multi-module, cross-provider, or context-polluting work.",
    "",
    "Self-contained worker specs:",
    "- Launch independent workers in parallel, up to about 4 at once.",
    "- Every worker prompt states the target, the exact change, the constraints, an exclusive file and task scope, the required verification commands, and the deliverable. A worker that has to guess at any of these will answer with a question instead of a result.",
    "",
    "Reactive wait and verification:",
    "- Follow completions through subscribe_agent. Do not poll or sleep.",
    "- A worker reporting failed checks is valid evidence: inspect it, handle it, and say what it means.",
    "- Summarize the verified results and the remaining gaps.",
  ].join("\n");
}

function renderBotSkillsPrompt(input: {
  profile: AgentProfile;
  skills: readonly string[];
  instructions: string;
  skillsDir: string | null;
}): string {
  const { profile, skills, instructions, skillsDir } = input;
  const localSkills = (profile.localSkillPaths ?? []).filter(
    (skillPath) => typeof skillPath === "string" && skillPath.trim().length > 0,
  );
  const lines = [botPromptMarker(profile.name), BOT_SKILLS_PROMPT_MARKER, ""];
  if (skills.length > 0) {
    lines.push("This Bot's built-in skills:");
    lines.push(
      ...skills.map(
        (skill) =>
          `- ${skill}: ${skillsDir ? `${skillsDir}/${skill}/SKILL.md` : `<skills>/${skill}/SKILL.md`}`,
      ),
    );
    lines.push("");
  }
  if (localSkills.length > 0) {
    lines.push("This Bot's mounted local skills:");
    lines.push(...localSkills.map((skillPath) => `- ${skillPath.trim()}/SKILL.md`));
    lines.push("");
  }
  lines.push(HOST_SKILL_RULE, "");
  if (instructions.length > 0) {
    lines.push(`[Bot Built-in Skills: ${profile.name}]`, instructions, "");
  }
  lines.push(BOT_PROMPT_END_MARKER);
  return lines.join("\n");
}

export interface BotProjectMemoryPromptInput {
  /** The Bot's non-empty project memory markdown. */
  memory: string;
  /** Instructions already appended for this session open. */
  appendSystemPrompt?: readonly string[];
}

/**
 * The Bot's project memory the session opens with. Returns `null` for empty memory or when the
 * prompt already carries the marker, so a re-open or resume never appends it twice.
 */
export function buildBotProjectMemoryPrompt(input: BotProjectMemoryPromptInput): string | null {
  const memory = input.memory.trim();
  if (!memory) return null;
  if (input.appendSystemPrompt?.some((entry) => entry.includes(BOT_PROJECT_MEMORY_MARKER))) {
    return null;
  }
  return [
    BOT_PROJECT_MEMORY_MARKER,
    "",
    "Memory this Bot accumulated while working on this project. Treat it as your own prior notes:",
    memory,
  ].join("\n");
}

/** Strips the persisted update stamp so an injected prompt carries only the memory body. */
export function stripMemoryStamp(content: string): string {
  return content.replace(/^<!-- paseo-updated-at:.*? -->\r?\n?/m, "");
}

export interface BotContextPreviewInput {
  profile: AgentProfile;
  skillsDir: string | null;
  projectMemory: string;
  delegated: boolean;
  metadata?: Readonly<Record<string, unknown>>;
  appendSystemPrompt?: readonly string[];
}

export interface BotContextPreview {
  systemPromptPreview: string;
  skillsPromptPreview: string;
  projectMemoryPreview: string;
  delegationPromptPreview: string;
  enabledTools: string[];
  disabledTools: string[];
  localSkills: string[];
}

/**
 * The exact prompts and tool lists a session created from this Bot opens with. `profileOverride`
 * previews an unsaved draft: pass the edited profile and the saved one's id stays in the Bot.
 */
export function buildBotContextPreview(input: BotContextPreviewInput): BotContextPreview {
  const { profile } = input;
  const skillsPrompt = buildBotSkillsPrompt({
    profile,
    skillsDir: input.skillsDir,
    includeStudioSkill: true,
    appendSystemPrompt: input.appendSystemPrompt,
  });
  const memoryPrompt = buildBotProjectMemoryPrompt({
    memory: input.projectMemory,
    appendSystemPrompt: input.appendSystemPrompt,
  });
  const delegationPrompt = buildDelegationGuidance({
    profile,
    delegated: input.delegated,
    metadata: input.metadata,
    appendSystemPrompt: input.appendSystemPrompt,
  });
  const policy = applyBotToolGroupsPolicy({ basePolicy: undefined, profile });
  const allToolNames = Object.keys(BUILTIN_TOOL_METADATA);
  const enabledTools = allToolNames.filter((name) => isPaseoToolEnabled(policy, name));
  return {
    systemPromptPreview: profile.systemPrompt ?? "",
    skillsPromptPreview: skillsPrompt ?? "",
    projectMemoryPreview: memoryPrompt ?? "",
    delegationPromptPreview: delegationPrompt ?? "",
    enabledTools,
    disabledTools: allToolNames.filter((name) => !enabledTools.includes(name)),
    localSkills: (profile.localSkillPaths ?? []).map((skillPath) => skillPath.trim()),
  };
}
