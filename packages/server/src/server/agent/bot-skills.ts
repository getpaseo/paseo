import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import type { DiscoveredLocalSkill } from "@getpaseo/protocol/messages";

/** Host skill directories Paseo discovers for Bot mounting. */
export const HOST_SKILL_DIRS = [
  ["host", ".claude/skills"],
  ["host", ".codex/skills"],
  ["host", ".agents/skills"],
  ["host", ".gemini/config/skills"],
] as const;

/** Project-relative skill directories discovered under a `projectPath`. */
export const PROJECT_SKILL_DIRS = [".claude/skills", ".agents/skills", "skills"] as const;

export interface BotSkillDiscoveryOptions {
  homeDir?: string;
  projectPath?: string;
  readFile?: (file: string) => Promise<string>;
  listDir?: (dir: string) => Promise<string[]>;
}

interface SkillFrontmatter {
  name?: unknown;
  description?: unknown;
}

/**
 * Parses a `SKILL.md` YAML frontmatter block. A missing, malformed, or non-mapping block
 * yields `null`; `name` and `description` survive only as non-empty strings.
 */
export function parseSkillFrontmatter(
  markdown: string,
): { name: string; description?: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = parse(match[1] ?? "");
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const frontmatter = parsed as SkillFrontmatter;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  if (!name) return null;
  const description =
    typeof frontmatter.description === "string" && frontmatter.description.trim().length > 0
      ? frontmatter.description.trim()
      : undefined;
  return { name, ...(description ? { description } : {}) };
}

async function discoverInDir(input: {
  skillsDir: string;
  source: "host" | "project";
  readFile: (file: string) => Promise<string>;
  listDir: (dir: string) => Promise<string[]>;
}): Promise<DiscoveredLocalSkill[]> {
  const { skillsDir, source } = input;
  let entries: string[];
  try {
    entries = await input.listDir(skillsDir);
  } catch {
    return [];
  }
  const skills: DiscoveredLocalSkill[] = [];
  for (const entry of entries.sort()) {
    const skillPath = path.join(skillsDir, entry);
    const skillFile = path.join(skillPath, "SKILL.md");
    let markdown: string;
    try {
      markdown = await input.readFile(skillFile);
    } catch {
      continue;
    }
    const frontmatter = parseSkillFrontmatter(markdown);
    if (!frontmatter) continue;
    skills.push({
      name: frontmatter.name,
      path: skillPath,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      source,
    });
  }
  return skills;
}

/**
 * Finds mountable local skills: every host directory (`~/.claude/skills`, `~/.codex/skills`,
 * `~/.agents/skills`, `~/.gemini/config/skills`) plus the project directories (`.claude/skills`,
 * `.agents/skills`, `skills`) under `projectPath` when given. A directory that is missing or
 * unreadable contributes nothing; a `SKILL.md` without a valid `name` is skipped.
 */
export async function discoverLocalSkills(
  options: BotSkillDiscoveryOptions = {},
): Promise<DiscoveredLocalSkill[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const readFile = options.readFile ?? ((file: string) => fs.readFile(file, "utf8"));
  const listDir =
    options.listDir ??
    (async (dir: string) =>
      (await fs.readdir(dir, { withFileTypes: true })).map((entry) => entry.name));
  const dirs: Array<{ skillsDir: string; source: "host" | "project" }> = HOST_SKILL_DIRS.map(
    ([, relative]) => ({ skillsDir: path.join(homeDir, relative), source: "host" as const }),
  );
  if (options.projectPath?.trim()) {
    const projectPath = path.resolve(options.projectPath.trim());
    dirs.push(
      ...PROJECT_SKILL_DIRS.map((relative) => ({
        skillsDir: path.join(projectPath, relative),
        source: "project" as const,
      })),
    );
  }
  const seen = new Set<string>();
  const skills: DiscoveredLocalSkill[] = [];
  for (const dir of dirs) {
    for (const skill of await discoverInDir({ ...dir, readFile, listDir })) {
      const key = `${skill.source}:${skill.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push(skill);
    }
  }
  return skills;
}
