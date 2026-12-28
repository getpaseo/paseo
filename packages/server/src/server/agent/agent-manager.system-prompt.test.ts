import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { TestAgentStorage } from "../test-utils/agent-storage.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { resolveDaemonToolsFromConfigOptions } from "../tools-config.js";
import { AgentManager, type AgentManagerOptions } from "./agent-manager.js";
import { toAgentPayload } from "./agent-projections.js";
import type { AgentSessionConfig } from "./agent-sdk-types.js";
import { BUILTIN_TOOL_METADATA } from "./tools/tool-metadata.js";

const BASE =
  "You are running in Paseo, a graphical user interface for agents. Paseo supports Markdown with Mermaid diagrams, images, links, and tables.";
const ORCHESTRATION =
  "Paseo orchestration tools are enabled for managing agents, workspaces, worktrees, and terminals. For details on using them, read the `paseo` skill.";
const BROWSER =
  "Paseo browser tools are enabled. You can open a browser tab that the user can view and share with you.";

interface Host {
  manager: AgentManager;
  cwd: string;
  storage: TestAgentStorage;
  launched: AgentSessionConfig[];
}

function createHost(
  options: Partial<AgentManagerOptions> & { supportsMcpServers?: boolean } = {},
): Host {
  const { supportsMcpServers = true, ...managerOptions } = options;
  const cwd = createTempDirSync("agent-system-prompt-");
  const logger = createTestLogger();
  const storage = new TestAgentStorage(join(cwd, "agents"), logger);
  const launched: AgentSessionConfig[] = [];
  const manager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        supportsMcpServers,
        onLaunch: ({ config }) => launched.push(config),
      }),
    },
    registry: storage,
    logger,
    defaultSystemPromptEnabled: true,
    ...managerOptions,
  });
  manager.setMcpBaseUrl("http://127.0.0.1:1/mcp/agents");
  return { manager, cwd, storage, launched };
}

async function launchPrompt(
  host: Host,
  config: Partial<AgentSessionConfig> = {},
): Promise<string | undefined> {
  await host.manager.createAgent({ provider: "codex", cwd: host.cwd, ...config }, undefined, {
    workspaceId: undefined,
  });
  return host.launched.at(-1)?.daemonAppendSystemPrompt;
}

function toolGroups(groups: { orchestration: boolean; browser: boolean }) {
  return () => resolveDaemonToolsFromConfigOptions({ tools: { groups } });
}

function toolsOf(group: "orchestration" | "browser"): string[] {
  return Object.entries(BUILTIN_TOOL_METADATA)
    .filter(([, metadata]) => metadata.group === group)
    .map(([name]) => name);
}

describe("default system prompt", () => {
  test.each([
    { orchestration: false, browser: false, expected: BASE },
    { orchestration: true, browser: false, expected: `${BASE}\n\n${ORCHESTRATION}` },
    { orchestration: false, browser: true, expected: `${BASE}\n\n${BROWSER}` },
    { orchestration: true, browser: true, expected: `${BASE}\n\n${ORCHESTRATION}\n\n${BROWSER}` },
  ])(
    "names the enabled tool groups: orchestration $orchestration, browser $browser",
    async ({ orchestration, browser, expected }) => {
      const host = createHost({
        resolvePaseoToolsConfig: toolGroups({ orchestration, browser }),
      });

      expect(await launchPrompt(host)).toBe(expected);
    },
  );

  test.each<{
    reason: string;
    options?: Parameters<typeof createHost>[0];
    config?: Partial<AgentSessionConfig>;
  }>([
    { reason: "host tools are off", options: { paseoToolsEnabled: false } },
    {
      reason: "the provider turns Paseo tools off",
      options: { resolvePaseoToolPolicy: () => ({ enabled: false }) },
    },
    { reason: "the provider cannot take tools", options: { supportsMcpServers: false } },
    {
      reason: "the agent brings its own `paseo` MCP server",
      config: { mcpServers: { paseo: { type: "stdio", command: "custom-paseo" } } },
    },
  ])("names no tools when $reason", async ({ options, config }) => {
    const host = createHost({
      resolvePaseoToolsConfig: toolGroups({ orchestration: true, browser: true }),
      ...options,
    });

    expect(await launchPrompt(host, config)).toBe(BASE);
  });

  test("drops the orchestration section only once every one of its tools is disabled", async () => {
    let policy: ProviderPaseoToolsPolicy = { disabledTools: toolsOf("orchestration").slice(1) };
    const host = createHost({
      resolvePaseoToolsConfig: toolGroups({ orchestration: true, browser: true }),
      resolvePaseoToolPolicy: () => policy,
    });

    expect(await launchPrompt(host)).toBe(`${BASE}\n\n${ORCHESTRATION}\n\n${BROWSER}`);

    policy = { disabledTools: toolsOf("orchestration") };
    expect(await launchPrompt(host)).toBe(`${BASE}\n\n${BROWSER}`);
  });

  test("promises a browser tab only when the agent can open one", async () => {
    const host = createHost({
      resolvePaseoToolsConfig: toolGroups({ orchestration: false, browser: true }),
      resolvePaseoToolPolicy: () => ({ disabledTools: ["browser_new_tab"] }),
    });

    expect(await launchPrompt(host)).toBe(BASE);
  });

  test("sits between the saved agent prompt and the host prompt, and is never saved", async () => {
    const host = createHost({ appendSystemPrompt: "Host instructions." });
    const agent = await host.manager.createAgent(
      { provider: "codex", cwd: host.cwd, systemPrompt: "Saved instructions." },
      undefined,
      { workspaceId: undefined },
    );
    await host.manager.flush();

    expect(host.launched.at(-1)).toMatchObject({
      systemPrompt: "Saved instructions.",
      daemonAppendSystemPrompt: `${BASE}\n\n${ORCHESTRATION}\n\nHost instructions.`,
    });
    const record = await host.storage.get(agent.id);
    expect(record?.config?.systemPrompt).toBe("Saved instructions.");
    for (const saved of [record, toAgentPayload(host.manager.getAgent(agent.id)!)]) {
      expect(JSON.stringify(saved)).not.toContain("Host instructions.");
      expect(JSON.stringify(saved)).not.toContain("running in Paseo");
    }
  });

  test("is off unless the host opts in", async () => {
    const host = createHost({
      defaultSystemPromptEnabled: undefined,
      appendSystemPrompt: "Host instructions.",
    });

    expect(await launchPrompt(host)).toBe("Host instructions.");
  });
});

describe("launches that carry no daemon prompt", () => {
  test("internal agents get neither the default nor the host prompt", async () => {
    const host = createHost({ appendSystemPrompt: "Host instructions." });

    expect(await launchPrompt(host, { internal: true })).toBeUndefined();
  });

  test("a history open gets neither, and the interactive reload gets both", async () => {
    const host = createHost({ appendSystemPrompt: "Host instructions." });
    const agent = await host.manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "history-session" },
      { cwd: host.cwd },
      undefined,
      undefined,
      { purpose: "history" },
    );

    expect(host.launched.at(-1)?.daemonAppendSystemPrompt).toBeUndefined();

    await host.manager.ensureInteractiveSession(agent.id);

    expect(host.launched.at(-1)?.daemonAppendSystemPrompt).toBe(
      `${BASE}\n\n${ORCHESTRATION}\n\nHost instructions.`,
    );
  });
});
