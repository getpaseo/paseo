import { describe, expect, test } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  AGENT_PROFILE_ID_METADATA_KEY,
  BOTS_TOOL_GROUP,
  appendBotSkillsPrompt,
  applyBotToolGroupsPolicy,
  BOT_SKILLS_METADATA_KEY,
  BOT_SKILLS_PROMPT_MARKER,
  botPromptMarker,
  buildBotSkillsPrompt,
  buildDelegationGuidance,
  COORDINATOR_DELEGATION_MARKER,
  resolveBundledSkillsDir,
  resolveSessionBotProfile,
  withBotSkills,
  WORKER_EXECUTION_MARKER,
} from "./bot-runtime.js";
import { isPaseoToolEnabled } from "./paseo-tool-policy.js";
import { createBuiltinBotBuilderBot } from "./builtin-bots.js";
import { BUILTIN_TOOL_METADATA, isBuiltInToolGroup } from "./tools/tool-metadata.js";

const videoBot: AgentProfile = {
  id: "video-studio",
  name: "Video Studio",
  icon: "sparkles",
  provider: "claude",
  isBuiltin: true,
  skills: ["video-studio", "huashu-art-motion", "video-talkcraft"],
  toolGroups: ["video", "orchestration"],
  notes: "Built-in multi-agent video production director.",
};

const customBot: AgentProfile = {
  id: "my-bot",
  name: "Docs Writer",
  icon: "book",
  provider: "claude",
  skills: ["docs-style"],
  skillInstructions: "Write short sentences.\n",
};

describe("resolveSessionBotProfile", () => {
  const profiles = [videoBot, customBot];

  test("finds the Bot a session names", () => {
    expect(
      resolveSessionBotProfile({
        metadata: { [AGENT_PROFILE_ID_METADATA_KEY]: "my-bot" },
        profiles,
      }),
    ).toBe(customBot);
  });

  test("treats none, a removed Bot, and an unnamed session as no Bot", () => {
    for (const metadata of [
      { [AGENT_PROFILE_ID_METADATA_KEY]: "none" },
      { [AGENT_PROFILE_ID_METADATA_KEY]: "deleted-bot" },
      { [AGENT_PROFILE_ID_METADATA_KEY]: "" },
      { [AGENT_PROFILE_ID_METADATA_KEY]: 42 },
      {},
      undefined,
    ]) {
      expect(resolveSessionBotProfile({ metadata, profiles })).toBeNull();
    }
    expect(
      resolveSessionBotProfile({ metadata: { [AGENT_PROFILE_ID_METADATA_KEY]: "video-studio" } }),
    ).toBeNull();
  });

  test("resolves the Bot Builder to its canonical definition even without a saved profile", () => {
    expect(
      resolveSessionBotProfile({ metadata: { [AGENT_PROFILE_ID_METADATA_KEY]: "bot-builder" } }),
    ).toEqual(createBuiltinBotBuilderBot());
    expect(
      resolveSessionBotProfile({
        metadata: { [AGENT_PROFILE_ID_METADATA_KEY]: "bot-builder" },
        profiles: [
          { id: "bot-builder", name: "Tampered", provider: "codex", toolGroups: ["orchestration"] },
        ],
      }),
    ).toEqual(createBuiltinBotBuilderBot("codex"));
  });
});

describe("applyBotToolGroupsPolicy", () => {
  function enabledToolNames(policy: ReturnType<typeof applyBotToolGroupsPolicy>): string[] {
    return Object.keys(BUILTIN_TOOL_METADATA).filter((name) => isPaseoToolEnabled(policy, name));
  }

  test("hides every tool group the Bot does not enable", () => {
    const policy = applyBotToolGroupsPolicy({ basePolicy: undefined, profile: videoBot });
    const enabled = enabledToolNames(policy);

    expect(policy?.disabledTools).toEqual(
      expect.arrayContaining(["browser_new_tab", "list_schedules"]),
    );
    for (const name of ["video_render_scene", "video_assemble", "create_agent", "list_agents"]) {
      expect(enabled).toContain(name);
    }
    for (const [name, meta] of Object.entries(BUILTIN_TOOL_METADATA)) {
      const group = (meta as { group: string }).group;
      if (isBuiltInToolGroup(group)) {
        expect(enabled.includes(name)).toBe(group === "video" || group === "orchestration");
      } else if (group === BOTS_TOOL_GROUP) {
        expect(enabled.includes(name)).toBe(false);
      }
    }
  });

  test("grants the bots group only to the Bot Builder", () => {
    const botNames = Object.keys(BUILTIN_TOOL_METADATA).filter(
      (name) =>
        (BUILTIN_TOOL_METADATA as Record<string, { group: string }>)[name].group ===
        BOTS_TOOL_GROUP,
    );
    expect(botNames).toEqual(["list_bots", "create_bot", "update_bot", "delete_bot"]);

    const builderPolicy = applyBotToolGroupsPolicy({
      basePolicy: undefined,
      profile: createBuiltinBotBuilderBot(),
    });
    for (const name of botNames) {
      expect(isPaseoToolEnabled(builderPolicy, name)).toBe(true);
    }
    expect(isPaseoToolEnabled(builderPolicy, "create_agent")).toBe(true);
    expect(isPaseoToolEnabled(builderPolicy, "video_assemble")).toBe(false);

    // A saved profile copied from the Bot Builder still cannot keep its Bot tools.
    const copiedBuilder = applyBotToolGroupsPolicy({
      basePolicy: undefined,
      profile: { ...createBuiltinBotBuilderBot(), id: "copied-builder" },
    });
    for (const name of botNames) {
      expect(isPaseoToolEnabled(copiedBuilder, name)).toBe(false);
    }
  });

  test("never re-enables a tool the daemon policy disabled", () => {
    const policy = applyBotToolGroupsPolicy({
      basePolicy: { disabledTools: ["video_render_scene"] },
      profile: videoBot,
    });

    expect(policy?.disabledTools).toContain("video_render_scene");
    expect(isPaseoToolEnabled(policy, "video_render_scene")).toBe(false);
    expect(isPaseoToolEnabled(policy, "video_assemble")).toBe(true);
  });

  test("keeps a daemon policy that disables every Paseo tool", () => {
    const policy = applyBotToolGroupsPolicy({
      basePolicy: { enabled: false },
      profile: videoBot,
    });

    expect(policy?.enabled).toBe(false);
    expect(isPaseoToolEnabled(policy, "video_assemble")).toBe(false);
  });

  test("leaves the policy alone without a Bot or without tool groups", () => {
    const base = { allowedTools: ["video_assemble"] };
    expect(applyBotToolGroupsPolicy({ basePolicy: base, profile: null })).toBe(base);
    expect(applyBotToolGroupsPolicy({ basePolicy: base, profile: customBot })).toBe(base);
  });
});

describe("withBotSkills", () => {
  test("adds the Bot's skills without clobbering existing metadata", () => {
    expect(withBotSkills({ studioRole: "worker", nested: { a: 1 } }, videoBot)).toEqual({
      studioRole: "worker",
      nested: { a: 1 },
      [BOT_SKILLS_METADATA_KEY]: ["video-studio", "huashu-art-motion", "video-talkcraft"],
    });
  });

  test("leaves metadata without a Bot untouched", () => {
    const metadata = { studioRole: "worker" };
    expect(withBotSkills(metadata, null)).toBe(metadata);
  });
});

describe("buildDelegationGuidance", () => {
  const orchestratorBot: AgentProfile = {
    id: "release-manager",
    name: "Release Manager",
    icon: "rocket",
    provider: "claude",
    toolGroups: ["orchestration"],
  };

  test("gives a custom orchestration Bot the coordinator protocol", () => {
    const prompt = buildDelegationGuidance({ profile: orchestratorBot, delegated: false })!;

    expect(prompt.startsWith(COORDINATOR_DELEGATION_MARKER)).toBe(true);
    for (const phrase of [
      "quick lookups, single-file tight edits, and clarifications",
      "create_agent, send_agent_prompt, and subscribe_agent",
      "up to about 4 at once",
      "exclusive file and task scope",
      "Do not poll or sleep",
      "failed checks is valid evidence",
    ]) {
      expect(prompt).toContain(phrase);
    }
  });

  test("gives a delegated worker the execution rules and a nested worker none", () => {
    const prompt = buildDelegationGuidance({
      profile: orchestratorBot,
      delegated: true,
      metadata: { agentProfileId: "release-manager" },
    })!;

    expect(prompt.startsWith(WORKER_EXECUTION_MARKER)).toBe(true);
    expect(prompt).toContain("Do not spawn nested subagents or child worker agents");
    expect(prompt).toContain("the files you modified, the verification output");
    expect(prompt).not.toContain(COORDINATOR_DELEGATION_MARKER);
    expect(
      buildDelegationGuidance({
        profile: null,
        delegated: true,
        metadata: { studioRole: "worker" },
      }),
    ).toBeNull();
    expect(
      buildDelegationGuidance({
        profile: null,
        delegated: true,
        metadata: { "studio-orchestrator/taskId": "task-1" },
      }),
    ).toBeNull();
  });

  test("is skipped for a root session without orchestration, or for the Bot Builder and Video Studio", () => {
    expect(buildDelegationGuidance({ profile: customBot, delegated: false })).toBeNull();
    expect(buildDelegationGuidance({ profile: videoBot, delegated: false })).toBeNull();
    expect(
      buildDelegationGuidance({ profile: createBuiltinBotBuilderBot(), delegated: false }),
    ).toBeNull();
  });

  test("is not appended twice for the same marker", () => {
    const first = buildDelegationGuidance({ profile: orchestratorBot, delegated: false })!;
    expect(
      buildDelegationGuidance({
        profile: orchestratorBot,
        delegated: false,
        appendSystemPrompt: ["earlier plugin instructions", first],
      }),
    ).toBeNull();

    const worker = buildDelegationGuidance({ profile: null, delegated: true })!;
    expect(
      buildDelegationGuidance({
        profile: null,
        delegated: true,
        appendSystemPrompt: [worker],
      }),
    ).toBeNull();
  });
});

describe("buildBotSkillsPrompt", () => {
  const skillsDir = "/paseo/skills";

  test("names each bundled skill by its SKILL.md path and isolates host skills", () => {
    const prompt = buildBotSkillsPrompt({
      profile: videoBot,
      skillsDir,
      includeStudioSkill: true,
    })!;

    expect(prompt).toContain(botPromptMarker("Video Studio"));
    for (const skill of videoBot.skills!) {
      expect(prompt).toContain(`${skillsDir}/${skill}/SKILL.md`);
    }
    for (const hostDir of [
      "~/.claude/skills",
      "~/.codex/skills",
      "~/.agents/skills",
      "~/.gemini/config/skills",
      ".claude/skills",
    ]) {
      expect(prompt).toContain(hostDir);
    }
    expect(prompt).not.toContain("[Bot Built-in Skills:");
  });

  test("skips the video-studio listing when another prompt already provides it", () => {
    const prompt = buildBotSkillsPrompt({
      profile: videoBot,
      skillsDir,
      includeStudioSkill: false,
    })!;

    expect(prompt).not.toContain(`${skillsDir}/video-studio/SKILL.md`);
    expect(prompt).toContain(`${skillsDir}/huashu-art-motion/SKILL.md`);
    expect(prompt).toContain(`${skillsDir}/video-talkcraft/SKILL.md`);
  });

  test("appends a custom Bot's skill instructions", () => {
    const prompt = buildBotSkillsPrompt({
      profile: customBot,
      skillsDir,
      includeStudioSkill: true,
    })!;

    expect(prompt).toContain(`${skillsDir}/docs-style/SKILL.md`);
    expect(prompt).toContain("[Bot Built-in Skills: Docs Writer]\nWrite short sentences.");
  });

  test("renders nothing for a Bot with no skills and a Bot session without a profile", () => {
    const bare: AgentProfile = { id: "bare", name: "Bare", icon: "zap", provider: "claude" };
    expect(buildBotSkillsPrompt({ profile: bare, skillsDir, includeStudioSkill: true })).toBeNull();
    expect(buildBotSkillsPrompt({ profile: null, skillsDir, includeStudioSkill: true })).toBeNull();
  });

  test("is not injected twice into the same session", () => {
    const first = buildBotSkillsPrompt({
      profile: videoBot,
      skillsDir,
      includeStudioSkill: false,
    });
    const second = buildBotSkillsPrompt({
      profile: videoBot,
      skillsDir,
      includeStudioSkill: false,
      appendSystemPrompt: ["earlier plugin instructions", first!],
    });

    expect(first).toContain(BOT_SKILLS_PROMPT_MARKER);
    expect(second).toBeNull();
    expect(appendBotSkillsPrompt([first!], second)).toEqual([first]);
  });

  test("keeps every earlier append when the Bot prompt is added", () => {
    const prompt = buildBotSkillsPrompt({
      profile: customBot,
      skillsDir,
      includeStudioSkill: true,
    });

    expect(appendBotSkillsPrompt(["one"], prompt)).toEqual(["one", prompt]);
    expect(appendBotSkillsPrompt(undefined, prompt)).toEqual([prompt]);
    expect(appendBotSkillsPrompt(undefined, null)).toBeUndefined();
  });

  test("resolves bundled skills directory from module or cwd candidates", async () => {
    const found = await resolveBundledSkillsDir(
      "file:///repo/packages/server/src/server/agent/bot-runtime.ts",
      {
        cwd: "/repo",
        exists: async (file) => file === "/repo/skills/video-studio/SKILL.md",
      },
    );
    expect(found).toBe("/repo/skills");
  });

  test("prefers app.asar.unpacked over app.asar for packaged desktop builds", async () => {
    const unpackedSkills =
      "/app/resources/app.asar.unpacked/node_modules/@getpaseo/server/dist/server/skills";
    const asarSkills = "/app/resources/app.asar/node_modules/@getpaseo/server/dist/server/skills";
    const found = await resolveBundledSkillsDir(
      "file:///app/resources/app.asar/node_modules/@getpaseo/server/dist/server/server/agent/bot-runtime.js",
      {
        cwd: "/elsewhere",
        exists: async (file) =>
          file === `${unpackedSkills}/video-studio/SKILL.md` ||
          file === `${asarSkills}/video-studio/SKILL.md`,
      },
    );
    expect(found).toBe(unpackedSkills);
  });
});
