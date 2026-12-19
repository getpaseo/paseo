import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { discoverLocalSkills, parseSkillFrontmatter } from "./bot-skills.js";

let home: string;
let project: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-skill-home-"));
  project = await mkdtemp(path.join(tmpdir(), "paseo-skill-project-"));
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

async function writeSkill(dir: string, name: string, frontmatter: string): Promise<string> {
  const skillDir = path.join(dir, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), `${frontmatter}\n# ${name}\n`, "utf8");
  return skillDir;
}

describe("parseSkillFrontmatter", () => {
  test("reads name and description from a YAML block", () => {
    expect(
      parseSkillFrontmatter("---\nname: Code Review\ndescription: Review diffs.\n---\nBody"),
    ).toEqual({ name: "Code Review", description: "Review diffs." });
  });

  test("keeps a skill without a description and rejects invalid blocks", () => {
    expect(parseSkillFrontmatter("---\nname: Solo\n---\nBody")).toEqual({ name: "Solo" });
    expect(parseSkillFrontmatter("---\ndescription: No name\n---\nBody")).toBeNull();
    expect(parseSkillFrontmatter('---\nname: ""\n---\nBody')).toBeNull();
    expect(parseSkillFrontmatter("---\nname: [not, a, string]\n---\nBody")).toBeNull();
    expect(parseSkillFrontmatter("---\nname: Unclosed\nBody")).toBeNull();
    expect(parseSkillFrontmatter("no frontmatter here")).toBeNull();
  });
});

describe("discoverLocalSkills", () => {
  test("finds host skills across every host directory", async () => {
    await writeSkill(
      path.join(home, ".claude", "skills"),
      "claude-skill",
      "---\nname: claude-skill\n---",
    );
    await writeSkill(
      path.join(home, ".codex", "skills"),
      "codex-skill",
      "---\nname: codex-skill\ndescription: From Codex\n---",
    );
    await writeSkill(
      path.join(home, ".agents", "skills"),
      "agents-skill",
      "---\nname: agents-skill\n---",
    );
    await writeSkill(
      path.join(home, ".gemini", "config", "skills"),
      "gemini-skill",
      "---\nname: gemini-skill\n---",
    );

    const skills = await discoverLocalSkills({ homeDir: home });
    expect(skills.map((skill) => skill.name).sort()).toEqual([
      "agents-skill",
      "claude-skill",
      "codex-skill",
      "gemini-skill",
    ]);
    expect(skills.every((skill) => skill.source === "host")).toBe(true);
    expect(skills.find((skill) => skill.name === "codex-skill")?.description).toBe("From Codex");
  });

  test("finds project skills only under the named project path", async () => {
    await writeSkill(
      path.join(project, ".claude", "skills"),
      "project-skill",
      "---\nname: project-skill\n---",
    );
    await writeSkill(path.join(project, "skills"), "plain-skill", "---\nname: plain-skill\n---");

    const withProject = await discoverLocalSkills({ homeDir: home, projectPath: project });
    const projectSkills = withProject.filter((skill) => skill.source === "project");
    expect(projectSkills.map((skill) => skill.name).sort()).toEqual([
      "plain-skill",
      "project-skill",
    ]);

    const withoutProject = await discoverLocalSkills({ homeDir: home });
    expect(withoutProject.filter((skill) => skill.source === "project")).toEqual([]);
  });

  test("skips a directory whose SKILL.md is missing, unreadable, or has no name", async () => {
    const dir = path.join(home, ".claude", "skills");
    await writeSkill(dir, "good", "---\nname: good\n---");
    await mkdir(path.join(dir, "no-skill-file"), { recursive: true });
    await writeSkill(dir, "unnamed", "---\ndescription: nope\n---");
    await mkdir(path.join(dir, "nested-dir"), { recursive: true });

    const skills = await discoverLocalSkills({ homeDir: home });
    expect(skills.map((skill) => skill.name)).toEqual(["good"]);
  });

  test("tolerates absent host directories", async () => {
    expect(await discoverLocalSkills({ homeDir: home })).toEqual([]);
  });
});
