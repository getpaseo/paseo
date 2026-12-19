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
  buildBotContextPreview,
  buildBotProjectMemoryPrompt,
  buildBotSkillsPrompt,
  buildDelegationGuidance,
  COORDINATOR_DELEGATION_MARKER,
  filterBotMcpServers,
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

  test("keeps built-in groups alone without a Bot or without tool groups", () => {
    const base = { allowedTools: ["video_assemble"] };
    expect(applyBotToolGroupsPolicy({ basePolicy: base, profile: null })).toBe(base);
    // A Bot without toolGroups keeps the daemon's built-in catalog, but still closes the
    // internal bots group to itself and earns the Bot session groups.
    const policy = applyBotToolGroupsPolicy({ basePolicy: base, profile: customBot })!;
    expect(policy.allowedTools).toEqual(["video_assemble"]);
    expect(isPaseoToolEnabled(policy, "video_assemble")).toBe(true);
    expect(isPaseoToolEnabled(policy, "create_agent")).toBe(false);
    expect(isPaseoToolEnabled(policy, "list_bots")).toBe(false);

    const open = applyBotToolGroupsPolicy({ basePolicy: undefined, profile: customBot })!;
    expect(isPaseoToolEnabled(open, "create_agent")).toBe(true);
    expect(isPaseoToolEnabled(open, "read_bot_project_memory")).toBe(true);
    expect(isPaseoToolEnabled(open, "propose_bot_sop_update")).toBe(true);
  });

  test("admits the Bot memory and session tools per active Bot", () => {
    const memoryBot: AgentProfile = { ...customBot, toolGroups: ["orchestration"] };
    const enabled = applyBotToolGroupsPolicy({ basePolicy: undefined, profile: memoryBot })!;
    expect(isPaseoToolEnabled(enabled, "read_bot_project_memory")).toBe(true);
    expect(isPaseoToolEnabled(enabled, "save_bot_project_memory")).toBe(true);
    expect(isPaseoToolEnabled(enabled, "propose_bot_sop_update")).toBe(true);
    expect(isPaseoToolEnabled(enabled, "create_agent")).toBe(true);
    expect(isPaseoToolEnabled(enabled, "list_bots")).toBe(false);

    const memoryDisabled = applyBotToolGroupsPolicy({
      basePolicy: undefined,
      profile: { ...memoryBot, projectMemoryEnabled: false },
    })!;
    expect(isPaseoToolEnabled(memoryDisabled, "read_bot_project_memory")).toBe(false);
    expect(isPaseoToolEnabled(memoryDisabled, "save_bot_project_memory")).toBe(false);
    expect(isPaseoToolEnabled(memoryDisabled, "propose_bot_sop_update")).toBe(true);

    const locked = applyBotToolGroupsPolicy({
      basePolicy: undefined,
      profile: { ...memoryBot, locked: true },
    })!;
    expect(isPaseoToolEnabled(locked, "propose_bot_sop_update")).toBe(false);
    expect(isPaseoToolEnabled(locked, "read_bot_project_memory")).toBe(true);

    const builder = applyBotToolGroupsPolicy({
      basePolicy: undefined,
      profile: createBuiltinBotBuilderBot(),
    })!;
    expect(isPaseoToolEnabled(builder, "propose_bot_sop_update")).toBe(false);
    expect(isPaseoToolEnabled(builder, "read_bot_project_memory")).toBe(true);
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

  test("lists mounted local skills while the host rule still blocks unmounted ones", () => {
    const bot: AgentProfile = {
      ...customBot,
      localSkillPaths: ["/home/me/skills/review", " /home/me/skills/lint "],
    };
    const prompt = buildBotSkillsPrompt({
      profile: bot,
      skillsDir: "/paseo/skills",
      includeStudioSkill: true,
    })!;

    expect(prompt).toContain("This Bot's mounted local skills:");
    expect(prompt).toContain("- /home/me/skills/review/SKILL.md");
    expect(prompt).toContain("- /home/me/skills/lint/SKILL.md");
    expect(prompt).toContain("~/.claude/skills");
  });

  test("renders a prompt for a Bot whose only skills are mounted local paths", () => {
    const bot: AgentProfile = {
      id: "local-only",
      name: "Local Only",
      provider: "claude",
      localSkillPaths: ["/home/me/skills/review"],
    };
    const prompt = buildBotSkillsPrompt({
      profile: bot,
      skillsDir: null,
      includeStudioSkill: true,
    });
    expect(prompt).toContain("- /home/me/skills/review/SKILL.md");
    const bare = { ...bot, localSkillPaths: undefined };
    expect(
      buildBotSkillsPrompt({ profile: bare, skillsDir: null, includeStudioSkill: true }),
    ).toBeNull();
  });
});

describe("buildBotProjectMemoryPrompt", () => {
  test("wraps non-empty memory with the marker", () => {
    const prompt = buildBotProjectMemoryPrompt({ memory: "Prefer pnpm.\n" })!;
    expect(prompt.startsWith("[Bot Project Memory]")).toBe(true);
    expect(prompt).toContain("Prefer pnpm.");
  });

  test("returns null for empty memory or an already-injected session", () => {
    expect(buildBotProjectMemoryPrompt({ memory: "   " })).toBeNull();
    const first = buildBotProjectMemoryPrompt({ memory: "Notes" })!;
    expect(
      buildBotProjectMemoryPrompt({ memory: "Notes", appendSystemPrompt: [first] }),
    ).toBeNull();
  });
});

describe("filterBotMcpServers", () => {
  const servers = {
    filesystem: { type: "stdio", command: "npx" },
    github: { type: "stdio", command: "npx" },
    paseo: { type: "http", url: "http://127.0.0.1:6767/_internal/mcp/agents" },
  };

  test("keeps only allowlisted external servers plus Paseo's own", () => {
    const bot: AgentProfile = { ...customBot, mcpServers: ["filesystem"] };
    const filtered = filterBotMcpServers(servers, bot);
    expect(Object.keys(filtered).sort()).toEqual(["filesystem", "paseo"]);
  });

  test("leaves the servers alone without an allowlist", () => {
    expect(filterBotMcpServers(servers, null)).toBe(servers);
    expect(filterBotMcpServers(servers, customBot)).toBe(servers);
    expect(filterBotMcpServers(servers, { ...customBot, mcpServers: [] })).toBe(servers);
  });
});

describe("buildBotContextPreview", () => {
  const bot: AgentProfile = {
    id: "review-bot",
    name: "Review",
    provider: "claude",
    systemPrompt: "You review code.",
    toolGroups: ["orchestration"],
    localSkillPaths: ["/home/me/skills/review"],
  };

  test("returns the exact prompts and tool lists a Bot session opens with", () => {
    const preview = buildBotContextPreview({
      profile: bot,
      skillsDir: "/paseo/skills",
      projectMemory: "Prefer pnpm.",
      delegated: false,
    });

    expect(preview.systemPromptPreview).toBe("You review code.");
    expect(preview.skillsPromptPreview).toContain("/home/me/skills/review/SKILL.md");
    expect(preview.projectMemoryPreview).toContain("Prefer pnpm.");
    expect(preview.delegationPromptPreview).toContain(COORDINATOR_DELEGATION_MARKER);
    expect(preview.localSkills).toEqual(["/home/me/skills/review"]);
    expect(preview.enabledTools).toContain("create_agent");
    expect(preview.enabledTools).toContain("spawn_bot_worker");
    expect(preview.enabledTools).not.toContain("video_assemble");
    expect(preview.disabledTools).toContain("video_assemble");
    expect(preview.enabledTools.concat(preview.disabledTools).sort()).toEqual(
      Object.keys(BUILTIN_TOOL_METADATA).sort(),
    );
  });

  test("previews a draft profile override and the worker rules for a delegated session", () => {
    const preview = buildBotContextPreview({
      profile: { ...bot, systemPrompt: undefined, skillInstructions: "Draft SOP." },
      skillsDir: null,
      projectMemory: "",
      delegated: true,
    });

    expect(preview.systemPromptPreview).toBe("");
    expect(preview.skillsPromptPreview).toContain("Draft SOP.");
    expect(preview.projectMemoryPreview).toBe("");
    expect(preview.delegationPromptPreview).toContain(WORKER_EXECUTION_MARKER);
  });
});
