import { expect, onTestFinished, test } from "vitest";

import type { AgentSessionConfig } from "../agent/agent-sdk-types.js";
import { buildDefaultPaseoSystemPrompt } from "../agent/system-prompt.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { loadPersistedConfig, savePersistedConfig } from "../persisted-config.js";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

const BASE = buildDefaultPaseoSystemPrompt({ orchestration: false, browser: false });

test("a host's default system prompt toggle applies to the next agent without restarting others", async () => {
  const cwd = createTempDirSync("default-system-prompt-");
  const launched: AgentSessionConfig[] = [];
  const context = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      onLaunch: ({ config }) => launched.push(config),
    }),
  });
  onTestFinished(() => context.cleanup());
  const { client, daemon } = context;
  const launch = async (): Promise<{ id: string; prompt: string | undefined }> => {
    const agent = await client.createAgent({ provider: "codex", cwd });
    return { id: agent.id, prompt: launched.at(-1)?.daemonAppendSystemPrompt };
  };

  expect(client.getLastServerInfoMessage()?.features?.defaultSystemPrompt).toBe(true);
  expect((await client.getDaemonConfig()).config.defaultSystemPrompt).toBe(false);
  const beforeOptIn = await launch();
  expect(beforeOptIn.prompt).toBeUndefined();

  await client.patchDaemonConfig({ defaultSystemPrompt: true });
  expect((await client.getDaemonConfig()).config.defaultSystemPrompt).toBe(true);
  expect(loadPersistedConfig(daemon.paseoHome).daemon?.defaultSystemPrompt).toBe(true);
  const optedIn = await launch();
  expect(optedIn.prompt).toBe(
    buildDefaultPaseoSystemPrompt({ orchestration: true, browser: false }),
  );
  expect(launched).toHaveLength(2);

  await client.patchDaemonConfig({
    tools: { groups: { browser: true } },
    appendSystemPrompt: "Host instructions.",
  });
  expect((await launch()).prompt).toBe(
    `${buildDefaultPaseoSystemPrompt({ orchestration: true, browser: true })}\n\nHost instructions.`,
  );

  await client.patchDaemonConfig({ defaultSystemPrompt: false });
  expect((await launch()).prompt).toBe("Host instructions.");
  expect(loadPersistedConfig(daemon.paseoHome).daemon?.defaultSystemPrompt).toBe(false);

  const edited = loadPersistedConfig(daemon.paseoHome);
  savePersistedConfig(daemon.paseoHome, {
    ...edited,
    daemon: { ...edited.daemon, defaultSystemPrompt: true },
  });
  expect((await client.reloadDaemonConfig()).appliedPaths).toContain("daemon.defaultSystemPrompt");
  expect((await launch()).prompt).toContain(BASE);

  await daemon.daemon.agentManager.flush();
  const stored = await daemon.daemon.agentStorage.get(optedIn.id);
  expect(stored).not.toBeNull();
  expect(JSON.stringify(stored)).not.toContain(BASE);
}, 30_000);
