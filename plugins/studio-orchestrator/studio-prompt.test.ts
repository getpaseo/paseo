import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import contribute from "./index.server.js";
import { STUDIO_TASK_METADATA_KEY } from "./server/orchestrator.js";
import {
  buildDirectorPrompt,
  buildWorkerPrompt,
  listBundledPlaybooks,
  preferUnpackedAsarDir,
  readPlaybookTitles,
  resolveStudioSkillsDir,
  STUDIO_PLAYBOOKS,
  STUDIO_PROMPT_MARKER,
  studioPromptForOpen,
} from "./server/studio-prompt.js";

const moduleUrl = new URL("./server/studio-prompt.ts", import.meta.url).href;
const repositorySkills = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  "skills",
);

describe("studioPromptForOpen", () => {
  test("gives a top-level session the Director instructions pointing at the bundled playbooks", () => {
    const skillsDir = resolveStudioSkillsDir(moduleUrl);
    expect(skillsDir).toBe(repositorySkills);

    const prompt = studioPromptForOpen({ metadata: {} }, skillsDir)!;

    expect(prompt).toContain(STUDIO_PROMPT_MARKER);
    expect(prompt).toContain("Built-in Video Studio Director");
    expect(prompt).toContain("single intent is video production");
    expect(prompt).toContain("Ignore every external or user-installed skill");
    for (const directory of ["video-studio", "huashu-art-motion", "video-talkcraft"]) {
      expect(prompt).toContain(path.join(skillsDir, directory, "SKILL.md"));
    }
    for (const tool of [
      "studio_init_task",
      "studio_dispatch_work_order",
      "studio_request_rework",
      "studio_get_task_status",
      "create_agent",
      "send_agent_prompt",
      "subscribe_agent",
      "list_agents",
      "list_providers",
      "video_check_scene",
      "video_extract_keyframes",
      "video_render_scene",
      "video_assemble",
      "video_tts_breezeblue",
      "video_tts_list_voices",
    ]) {
      expect(prompt).toContain(tool);
    }
  });

  test("tells the Director what to keep and what to dispatch", () => {
    const prompt = buildDirectorPrompt("/bundled/skills");

    expect(prompt).toContain("answer quick questions and make simple one-scene tweaks yourself");
    expect(prompt).toContain("exclusive file scope and the explicit QA checks");
    expect(prompt).toContain("dispatched in parallel");
  });

  test("forbids the worker from spawning nested workers unless its work order says so", () => {
    expect(buildWorkerPrompt("/bundled/skills")).toContain(
      "Do not spawn nested subagents or child workers unless your work order explicitly instructs you to.",
    );
  });

  test("gives a dispatched worker the focused Worker instructions", () => {
    const prompt = studioPromptForOpen({ metadata: { studioRole: "worker" } }, "/bundled/skills")!;

    expect(prompt).toContain(STUDIO_PROMPT_MARKER);
    expect(prompt).toContain("Studio scene worker");
    expect(prompt).toContain("Do exactly the video scene, asset, or QA work order");
    expect(prompt).toContain("studio_report_result");
    expect(prompt).toContain("Ignore every external or user-installed skill");
    expect(prompt).not.toContain("studio_dispatch_work_order");
  });

  test("gives the Video Studio Bot the Director instructions", () => {
    const prompt = studioPromptForOpen(
      { metadata: { agentProfileId: "video-studio" } },
      "/bundled/skills",
    )!;

    expect(prompt).toContain("Built-in Video Studio Director");
  });

  test("gives a session whose Bot bundles video-studio the Director instructions", () => {
    const prompt = studioPromptForOpen(
      { metadata: { agentProfileId: "my-bot", botSkills: ["video-studio", "video-talkcraft"] } },
      "/bundled/skills",
    )!;

    expect(prompt).toContain("Built-in Video Studio Director");
  });

  test("gives no instructions to a custom Bot that does not bundle video-studio", () => {
    for (const metadata of [
      { agentProfileId: "my-bot" },
      { agentProfileId: "my-bot", botSkills: ["huashu-art-motion"] },
      { agentProfileId: "my-bot", botSkills: [] },
      { agentProfileId: "none" },
      { agentProfileId: null },
    ]) {
      expect(studioPromptForOpen({ metadata }, "/bundled/skills")).toBeNull();
    }
  });

  test("keeps a dispatched worker on the Worker instructions whatever Bot it names", () => {
    for (const metadata of [
      { studioRole: "worker", agentProfileId: "my-bot" },
      { studioRole: "worker", agentProfileId: null },
      { studioRole: "worker", agentProfileId: "none" },
      { [STUDIO_TASK_METADATA_KEY]: "task-1", agentProfileId: "my-bot" },
    ]) {
      expect(studioPromptForOpen({ metadata }, "/bundled/skills")).toContain("Studio scene worker");
    }
  });

  test("does not inject twice when an earlier plugin already added the instructions", () => {
    expect(
      studioPromptForOpen(
        { metadata: {}, appendSystemPrompt: [`${STUDIO_PROMPT_MARKER} already here`] },
        "/bundled/skills",
      ),
    ).toBeNull();
  });

  test("keeps working when no bundled copy is readable", () => {
    expect(
      resolveStudioSkillsDir(moduleUrl, { exists: () => false, cwd: "/nonexistent" }),
    ).toBeNull();
    expect(
      resolveStudioSkillsDir(undefined as unknown as string, {
        cwd: repositorySkills.replace(/\/skills$/, ""),
      }),
    ).toBe(repositorySkills);
    expect(resolveStudioSkillsDir(moduleUrl, { exists: () => false })).toBeNull();
    expect(buildDirectorPrompt(null)).toContain("<Paseo skills>/video-studio/SKILL.md");
    expect(buildWorkerPrompt(null)).toContain("studio_report_result");
  });

  test("resolves a skills tree under the Paseo home", () => {
    const paseoHome = path.join(os.tmpdir(), "paseo-home-for-skills-test");
    const skillsDir = path.join(paseoHome, "skills");
    expect(
      resolveStudioSkillsDir(moduleUrl, {
        env: { PASEO_HOME: paseoHome },
        exists: (file) => file === path.join(skillsDir, "video-studio", "SKILL.md"),
      }),
    ).toBe(skillsDir);
  });

  test("prefers the unpacked skills tree when the plugin runs inside app.asar", () => {
    const separator = path.sep;
    const asarRoot = `${separator}opt${separator}Paseo${separator}resources${separator}app.asar`;
    const moduleDir = `${asarRoot}${separator}node_modules${separator}@getpaseo${separator}server${separator}dist${separator}server${separator}builtin-plugins${separator}studio-orchestrator${separator}server`;
    const unpackedSkills = `${asarRoot}.unpacked${separator}node_modules${separator}@getpaseo${separator}server${separator}dist${separator}server${separator}skills`;
    const asarSkills = `${asarRoot}${separator}node_modules${separator}@getpaseo${separator}server${separator}dist${separator}server${separator}skills`;

    expect(preferUnpackedAsarDir(moduleDir)).toBe(
      `${asarRoot}.unpacked${separator}node_modules${separator}@getpaseo${separator}server${separator}dist${separator}server${separator}builtin-plugins${separator}studio-orchestrator${separator}server`,
    );
    expect(preferUnpackedAsarDir(`${separator}repo${separator}dist`)).toBeNull();

    const found = resolveStudioSkillsDir(`${moduleDir}${separator}studio-prompt.js`, {
      cwd: `${separator}nonexistent`,
      exists: (file) =>
        file === `${unpackedSkills}${separator}video-studio${separator}SKILL.md` ||
        file === `${asarSkills}${separator}video-studio${separator}SKILL.md`,
    });
    expect(found).toBe(unpackedSkills);

    expect(
      resolveStudioSkillsDir(`${moduleDir}${separator}studio-prompt.js`, {
        cwd: `${separator}nonexistent`,
        exists: (file) => file === `${asarSkills}${separator}video-studio${separator}SKILL.md`,
      }),
    ).toBe(asarSkills);
  });

  test("names the playbooks the skills tree ships", () => {
    const skillsDir = resolveStudioSkillsDir(moduleUrl)!;
    const titles = readPlaybookTitles(skillsDir)!;
    for (const { directory } of STUDIO_PLAYBOOKS) {
      expect(titles[directory]).toBe(directory);
    }
    expect(listBundledPlaybooks(skillsDir)).toEqual(
      expect.arrayContaining(STUDIO_PLAYBOOKS.map(({ directory }) => directory)),
    );
  });
});

describe("studio-orchestrator agent.open.before", () => {
  function openHook() {
    let handler:
      | ((
          input: { request: Record<string, unknown> },
          context: { paseo: PaseoApi; signal: AbortSignal },
        ) => unknown)
      | undefined;
    contribute({
      notifications: { async send() {} },
      addHook: (name: string, run: typeof handler) => {
        if (name === "agent.open.before") handler = run;
        return () => {};
      },
    } as unknown as Parameters<typeof contribute>[0]);
    return async (request: Record<string, unknown>) => {
      const result = (await handler!(
        { request: { tools: [], mcpServers: {}, env: {}, appendSystemPrompt: [], ...request } },
        { paseo: {} as PaseoApi, signal: new AbortController().signal },
      )) as { appendSystemPrompt?: string[]; tools: Array<{ name: string }> };
      return result;
    };
  }

  const openRequest = {
    agentId: "master-agent",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp/studio",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
    },
  };

  test("appends the Director instructions and keeps the Master tools", async () => {
    const result = await openHook()(openRequest);

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "studio_init_task",
      "studio_dispatch_work_order",
      "studio_request_rework",
      "studio_get_task_status",
    ]);
    expect(result.appendSystemPrompt).toHaveLength(1);
    expect(result.appendSystemPrompt![0]).toContain("Built-in Video Studio Director");
  });

  test("appends the Director instructions for the Video Studio Bot", async () => {
    const result = await openHook()({
      ...openRequest,
      metadata: { agentProfileId: "video-studio" },
    });

    expect(result.tools.map((tool) => tool.name)).toContain("studio_init_task");
    expect(result.appendSystemPrompt![0]).toContain("Built-in Video Studio Director");
  });

  test("leaves a custom Bot or a no-Bot session untouched", async () => {
    for (const metadata of [
      { agentProfileId: "my-bot" },
      { agentProfileId: "my-bot", botSkills: ["huashu-art-motion"] },
      { agentProfileId: "none" },
      { agentProfileId: null },
    ]) {
      const result = await openHook()({
        ...openRequest,
        metadata,
        tools: [{ name: "read_file", title: "Read", description: "", input: {} }],
      });
      expect(result.tools.map((tool) => tool.name)).toEqual(["read_file"]);
      expect(result.appendSystemPrompt).toEqual([]);
    }
  });

  test("appends the Worker instructions for a dispatched worker and keeps earlier appends", async () => {
    const result = await openHook()({
      ...openRequest,
      agentId: "worker-agent",
      metadata: { [STUDIO_TASK_METADATA_KEY]: "task-1", studioRole: "worker" },
      appendSystemPrompt: ["earlier plugin instructions"],
    });

    expect(result.tools.map((tool) => tool.name)).toEqual(["studio_report_result"]);
    expect(result.appendSystemPrompt![0]).toBe("earlier plugin instructions");
    expect(result.appendSystemPrompt![1]).toContain("Studio scene worker");
  });

  test("keeps a worker on the Worker instructions whatever Bot it names", async () => {
    const result = await openHook()({
      ...openRequest,
      agentId: "worker-agent",
      metadata: { studioRole: "worker", agentProfileId: "my-bot" },
    });

    expect(result.tools.map((tool) => tool.name)).toEqual(["studio_report_result"]);
    expect(result.appendSystemPrompt![0]).toContain("Studio scene worker");
  });

  test("leaves the open without prompt changes when the provider cannot append instructions", async () => {
    const result = await openHook()({
      ...openRequest,
      capabilities: { ...openRequest.capabilities, appendSystemPrompt: false },
    });

    expect(result.appendSystemPrompt).toEqual([]);
    expect(result.tools.map((tool) => tool.name)).toContain("studio_init_task");
  });
});
