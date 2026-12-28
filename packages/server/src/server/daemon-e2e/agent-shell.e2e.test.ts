import { expect, onTestFinished, test } from "vitest";

import type { AgentLaunchContext } from "../agent/agent-sdk-types.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { loadPersistedConfig, savePersistedConfig } from "../persisted-config.js";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

test("configured agent shell applies live to launched agents, persists, and reloads", async () => {
  const cwd = createTempDirSync("agent-shell-");
  const launchEnvs: Array<Record<string, string> | undefined> = [];
  const context = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      onLaunch: ({ context: launchContext }: { context?: AgentLaunchContext }) => {
        launchEnvs.push(launchContext?.env);
      },
    }),
  });
  onTestFinished(() => context.cleanup());
  const { client, daemon } = context;

  const launch = async (provider = "codex") => {
    const agent = await client.createAgent({ provider, cwd });
    return { id: agent.id, shell: launchEnvs.at(-1)?.SHELL };
  };

  expect(client.getLastServerInfoMessage()?.features?.agentShellSetting).toBe(true);
  const initialConfig = (await client.getDaemonConfig()).config;
  expect(initialConfig.agentShell).toBeNull();
  expect(Array.isArray(initialConfig.availableAgentShells)).toBe(true);

  expect((await launch()).shell).toBeUndefined();

  await client.patchDaemonConfig({ agentShell: "/bin/bash" });
  expect((await client.getDaemonConfig()).config.agentShell).toBe("/bin/bash");
  expect(loadPersistedConfig(daemon.paseoHome).agents?.shell).toBe("/bin/bash");
  expect((await launch()).shell).toBe("/bin/bash");

  await client.patchDaemonConfig({ agentShell: "  /bin/sh  " });
  expect((await client.getDaemonConfig()).config.agentShell).toBe("/bin/sh");
  expect(loadPersistedConfig(daemon.paseoHome).agents?.shell).toBe("/bin/sh");
  expect((await launch()).shell).toBe("/bin/sh");

  await client.patchDaemonConfig({ agentShell: null });
  expect((await client.getDaemonConfig()).config.agentShell).toBeNull();
  expect(loadPersistedConfig(daemon.paseoHome).agents?.shell).toBeUndefined();
  expect((await launch()).shell).toBeUndefined();

  const edited = loadPersistedConfig(daemon.paseoHome);
  savePersistedConfig(daemon.paseoHome, {
    ...edited,
    agents: { ...edited.agents, shell: "/usr/bin/bash" },
  });
  expect((await client.reloadDaemonConfig()).appliedPaths).toContain("agents.shell");
  expect((await client.getDaemonConfig()).config.agentShell).toBe("/usr/bin/bash");
  expect((await launch()).shell).toBe("/usr/bin/bash");

  // Provider-specific SHELL overrides take precedence over daemon-wide agentShell.
  await client.patchDaemonConfig({
    providers: { claude: { env: { SHELL: "/bin/zsh" } } },
  });
  expect((await launch("claude")).shell).toBeUndefined();
  expect((await launch("codex")).shell).toBe("/usr/bin/bash");
}, 30_000);
