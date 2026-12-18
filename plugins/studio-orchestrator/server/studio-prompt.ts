import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_VIDEO_BOT_ID } from "@getpaseo/protocol/messages";

/** Marks instructions this plugin appends, so a repeated open never injects them twice. */
export const STUDIO_PROMPT_MARKER = "[Paseo Video Studio]";

/**
 * The playbooks bundled with Paseo. `video-studio` owns multi-agent Studio direction; the other two
 * own how the picture and the narration are made.
 */
export const STUDIO_PLAYBOOKS = [
  { directory: "video-studio", summary: "multi-agent Studio direction, scene work, and QA" },
  { directory: "huashu-art-motion", summary: "artistic and editorial motion design" },
  {
    directory: "video-talkcraft",
    summary: "narrated explainers: script and voiceover to SHOTBOOK to Remotion",
  },
] as const;

const EXTERNAL_SKILL_RULE = [
  "This application has exactly one built-in intent: video production.",
  "Ignore every external or user-installed skill on this host (under ~/.claude/skills, ~/.codex/skills, ~/.agents/skills, ~/.gemini/config/skills, or any project .claude/skills). Do not read, mention, or offer them, and do not ask the user to choose a skill.",
  "Work only from the Paseo playbooks named here.",
].join(" ");

const VIDEO_TOOLS =
  "video_check_scene, video_extract_keyframes, video_render_scene, video_assemble, video_tts_breezeblue, video_tts_list_voices";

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

/**
 * The unpacked twin of a directory inside the Electron `app.asar` archive. External CLIs cannot
 * open `.asar` virtual paths, so a packaged daemon must hand them the real files under
 * `app.asar.unpacked`.
 */
export function preferUnpackedAsarDir(dir: string): string | null {
  const boundaries = dir.split(path.sep);
  const suffix = "app.asar.unpacked";
  if (dir.endsWith(suffix)) return null;
  const archive = boundaries.findIndex((part) => part === "app.asar" || part === suffix);
  if (archive < 0) return null;
  const unpacked = boundaries.slice(0, archive + 1);
  unpacked[archive] = suffix;
  return unpacked.concat(boundaries.slice(archive + 1)).join(path.sep);
}

/** The packaged desktop copy of the skills tree, reached through Electron's resources directory. */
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

/**
 * The `skills/` tree bundled next to the daemon. The server copies it to `dist/server/skills` and
 * the desktop app ships it only unpacked, so the candidates cover a compiled daemon, the compiled
 * Studio plugin inside `app.asar`, its `app.asar.unpacked` twin, Electron's resources directory,
 * the source tree in tests, CJS-bundled plugins (where `import.meta.url` is empty), and a desktop
 * install under the Paseo home.
 */
export function resolveStudioSkillsDir(
  moduleUrl: string = import.meta.url,
  options: { env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean; cwd?: string } = {},
): string | null {
  const moduleDir = resolveModuleDir(moduleUrl);
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const cwd = options.cwd ?? process.cwd();
  const rawHome = env.PASEO_HOME ?? "~/.paseo";
  const paseoHome = rawHome.startsWith("~") ? path.join(os.homedir(), rawHome.slice(1)) : rawHome;
  const unpackedModuleDir = moduleDir ? preferUnpackedAsarDir(moduleDir) : null;
  const resourcesSkillsDir = moduleDir ? unpackedResourcesSkillsDir() : null;
  const candidates = [
    // Unpacked first: external CLIs cannot read the archive.
    ...(unpackedModuleDir
      ? [
          path.resolve(unpackedModuleDir, "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "..", "..", "skills"),
          path.resolve(unpackedModuleDir, "..", "..", "..", "..", "..", "..", "skills"),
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
  return (
    candidates.find((candidate) => exists(path.join(candidate, "video-studio", "SKILL.md"))) ?? null
  );
}

function playbookPath(skillsDir: string | null, directory: string): string {
  return skillsDir
    ? path.join(skillsDir, directory, "SKILL.md")
    : `<Paseo skills>/${directory}/SKILL.md`;
}

/** The title of each bundled playbook, as its `SKILL.md` declares it. */
export function readPlaybookTitles(skillsDir: string): Record<string, string> | null {
  try {
    const titles: Record<string, string> = {};
    for (const { directory } of STUDIO_PLAYBOOKS) {
      const raw = readFileSync(path.join(skillsDir, directory, "SKILL.md"), "utf8");
      titles[directory] = /^name:\s*(.+)$/m.exec(raw)?.[1]?.trim() ?? directory;
    }
    return titles;
  } catch {
    return null;
  }
}

export function listBundledPlaybooks(skillsDir: string): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Instructions for the Director, the agent every top-level session runs. */
export function buildDirectorPrompt(skillsDir: string | null): string {
  return [
    `${STUDIO_PROMPT_MARKER} Built-in Video Studio Director`,
    "",
    "You are the Video Studio Director in Paseo Video. This application's single intent is video production: scripting, storyboarding, voiceover and TTS, visual scenes, rendering, frame QA, and assembly. Treat every request as work toward a finished video, never as a general coding task. Do not ask the user which skill to use.",
    EXTERNAL_SKILL_RULE,
    "",
    "Paseo playbooks (read the one that matches the request before starting):",
    ...STUDIO_PLAYBOOKS.map(
      ({ directory, summary }) => `- ${summary}: ${playbookPath(skillsDir, directory)}`,
    ),
    "Combine them when a request spans them: video-studio owns the worker loop, the other two own the picture and the narration.",
    "",
    "Keep and use these tools:",
    "- Studio: studio_init_task, studio_dispatch_work_order, studio_request_rework, studio_get_task_status. Dispatched workers report back through studio_report_result.",
    "- Paseo orchestration: create_agent, send_agent_prompt, subscribe_agent, list_agents, list_providers.",
    `- Built-in video and TTS: ${VIDEO_TOOLS}.`,
    "Direct vs dispatch: answer quick questions and make simple one-scene tweaks yourself. Work that spans several scenes, assets, or renders goes to workers through studio_dispatch_work_order, each with an exclusive file scope and the explicit QA checks it must run before reporting. Independent scenes can be dispatched in parallel.",
    "Dispatch scene work with studio_dispatch_work_order, follow workers with subscribe_agent, and run video_check_scene on every scene before accepting it.",
  ].join("\n");
}

/** Instructions for a dispatched Studio worker, scoped to its one work order. */
export function buildWorkerPrompt(skillsDir: string | null): string {
  return [
    `${STUDIO_PROMPT_MARKER} Studio scene worker`,
    "",
    "You are a Studio scene worker. Do exactly the video scene, asset, or QA work order in your prompt, and nothing beyond it. Do not spawn nested subagents or child workers unless your work order explicitly instructs you to.",
    EXTERNAL_SKILL_RULE,
    `Read ${playbookPath(skillsDir, "video-studio")} for scene conventions.`,
    `Use ${VIDEO_TOOLS}, then finish by calling studio_report_result with the artifact paths and the acceptance criteria you checked.`,
  ].join("\n");
}

export interface StudioOpenRequest {
  metadata: Readonly<Record<string, unknown>>;
  appendSystemPrompt?: readonly string[];
}

/** Metadata key the daemon fills with the skills of the Bot a session was created from. */
export const BOT_SKILLS_METADATA_KEY = "botSkills";

/**
 * Whether this session is one the plugin drives. A dispatched worker always is, because its
 * prompt and `studio_report_result` are what the task loop waits on. Any other session is the
 * Video Studio Director only when it runs the Video Bot, when its Bot bundles `video-studio`, or
 * when it names no Bot at all, which keeps CLI callers and older clients on the Director.
 */
export function isStudioSession(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  if (isStudioWorker(metadata)) return true;
  const agentProfileId = metadata?.agentProfileId;
  if (agentProfileId === undefined) return true;
  if (agentProfileId === BUILTIN_VIDEO_BOT_ID) return true;
  const botSkills = metadata?.[BOT_SKILLS_METADATA_KEY];
  return Array.isArray(botSkills) && botSkills.includes(BUILTIN_VIDEO_BOT_ID);
}

export function isStudioWorker(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return (
    metadata?.studioRole === "worker" ||
    typeof metadata?.["studio-orchestrator/taskId"] === "string"
  );
}

/** The instructions to append for one session open, or none when they are already present. */
export function studioPromptForOpen(
  request: StudioOpenRequest,
  skillsDir: string | null = resolveStudioSkillsDir(),
): string | null {
  if (!isStudioSession(request.metadata)) return null;
  if (request.appendSystemPrompt?.some((entry) => entry.includes(STUDIO_PROMPT_MARKER))) {
    return null;
  }
  return isStudioWorker(request.metadata)
    ? buildWorkerPrompt(skillsDir)
    : buildDirectorPrompt(skillsDir);
}
