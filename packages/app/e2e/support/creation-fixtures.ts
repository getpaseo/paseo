import { mkdtemp, writeFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { copyPluginExample, pluginRequirements } from "./helpers/plugin-fixture";
import { connectNewWorkspaceDaemonClient } from "./helpers/new-workspace";
import { test as base } from "./fixtures";
import {
  createCreationScenario,
  createPromptRetryScenario,
  retryNextAgentCreation,
} from "./helpers/creation";
import { installDaemonWebSocketGate } from "./helpers/daemon-websocket-gate";
import { delayBrowserAgentCreatedStatus } from "./helpers/new-workspace";

export const test = base.extend<{
  startup: { hold(): Promise<void>; release(): Promise<void>; fail(): Promise<void> };
  workspaceProvision: {
    hold(): Promise<void>;
    fail(): Promise<void>;
    release(): Promise<void>;
  };
  promptRejection: void;
  composerMetadata: { set(patch: Record<string, string>): Promise<void> };
  creation: Awaited<ReturnType<typeof createCreationScenario>>;
  promptRetry: ReturnType<typeof createPromptRetryScenario>;
  agentRetries: Awaited<ReturnType<typeof retryNextAgentCreation>>;
  delayedCreation: Awaited<ReturnType<typeof delayBrowserAgentCreatedStatus>>;
}>({
  startup: async ({ page }, provide) => {
    void page;
    const client = await connectNewWorkspaceDaemonClient();
    const plugin = await copyPluginExample("lifecycle-logger");
    const gate = path.join(plugin.directory, "startup.txt");
    const failure = path.join(plugin.directory, "startup-failure.txt");
    const previous = await client.getDaemonConfig();
    try {
      await writeFile(gate, "hold");
      await writeFile(failure, "fail");
      await writeFile(
        path.join(plugin.directory, "index.server.ts"),
        `
import { readFile, rm } from "node:fs/promises";
export default function contribute(server) {
  return server.before("agent.session_open", async ({ request }) => {
    // Metadata helpers have no workspace and must not consume the one-shot failure.
    if (request.reason !== "create" || !request.workspaceId) return request;
    const gate = ${JSON.stringify(gate)};
    let command = await readFile(gate, "utf8").catch(() => "release");
    while (command === "hold") {
      await new Promise(resolve => setTimeout(resolve, 20));
      command = await readFile(gate, "utf8").catch(() => "release");
    }
    if (command === "fail") {
      await rm(gate, { force: true });
      throw new Error("Creation startup failed for test");
    }
    return request;
  });
}
`,
      );
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(plugin.directory);
      await provide({
        hold: () => writeFile(gate, "hold"),
        release: () => rm(gate, { force: true }),
        // Replacing the command must not expose a truncated, empty file to the hook.
        fail: () => rename(failure, gate),
      });
    } finally {
      await rm(gate, { force: true });
      await client.removePlugin("lifecycle-logger");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
      await plugin.cleanup();
      await client.close();
    }
  },
  workspaceProvision: async ({ page }, provide) => {
    void page;
    const client = await connectNewWorkspaceDaemonClient();
    const plugin = await copyPluginExample("lifecycle-logger");
    const gate = path.join(plugin.directory, "workspace-provision.txt");
    const holdFile = path.join(plugin.directory, "workspace-provision-hold.txt");
    const failFile = path.join(plugin.directory, "workspace-provision-fail.txt");
    const previous = await client.getDaemonConfig();
    try {
      await writeFile(
        path.join(plugin.directory, "index.server.ts"),
        `
import { readFile, rm } from "node:fs/promises";
export default function contribute(server) {
  return server.before("workspace.create", async ({ request }) => {
    const gate = ${JSON.stringify(gate)};
    let command = await readFile(gate, "utf8").catch(() => "release");
    while (command === "hold") {
      await new Promise(resolve => setTimeout(resolve, 20));
      command = await readFile(gate, "utf8").catch(() => "release");
    }
    if (command === "fail") {
      await rm(gate, { force: true });
      throw new Error("Workspace provisioning failed for test");
    }
    return request;
  });
}
`,
      );
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(plugin.directory);
      await provide({
        hold: async () => {
          await writeFile(holdFile, "hold");
          await rename(holdFile, gate);
        },
        fail: async () => {
          await writeFile(failFile, "fail");
          await rename(failFile, gate);
        },
        release: () => rm(gate, { force: true }),
      });
    } finally {
      await rm(gate, { force: true });
      await client.removePlugin("lifecycle-logger");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
      await plugin.cleanup();
      await client.close();
    }
  },
  promptRejection: async ({ page }, provide) => {
    void page;
    const client = await connectNewWorkspaceDaemonClient();
    const plugin = await copyPluginExample("lifecycle-logger");
    const previous = await client.getDaemonConfig();
    try {
      await writeFile(
        path.join(plugin.directory, "index.server.ts"),
        `
export default function contribute(server) {
  return server.before("agent.create", ({ request }) => ({
    ...request,
    config: {
      ...request.config,
      model: "e2e-fast-stream",
      featureValues: { ...request.config.featureValues, mockPromptRejections: 1 },
    },
  }));
}
`,
      );
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(plugin.directory);
      await provide();
    } finally {
      await client.removePlugin("lifecycle-logger");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
      await plugin.cleanup();
      await client.close();
    }
  },
  composerMetadata: async ({ page }, provide) => {
    const client = await connectNewWorkspaceDaemonClient();
    const previous = await client.getDaemonConfig();
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-composer-metadata-"));
    try {
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: "composer-metadata", requirements: pluginRequirements }),
      );
      await writeFile(
        path.join(directory, "index.client.tsx"),
        `import { useComposer } from "@getpaseo/plugin/client";

function Holder() {
  globalThis.metadataComposer = useComposer();
  return null;
}

export default function contribute(client) {
  client.addComposerItem({ id: "holder", Component: Holder });
  return () => {};
}`,
      );
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(directory);
      await provide({ set: (patch) => setComposerMetadata(page, patch) });
    } finally {
      await client.removePlugin("composer-metadata");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
      await rm(directory, { recursive: true, force: true });
      await client.close();
    }
  },
  creation: async ({ page }, provide) => {
    const creation = await createCreationScenario(page);
    try {
      await provide(creation);
    } finally {
      await creation.cleanup();
    }
  },
  promptRetry: async ({ page }, provide) => {
    const gate = await installDaemonWebSocketGate(page);
    try {
      await provide(createPromptRetryScenario(page, gate));
    } finally {
      gate.restore();
    }
  },
  agentRetries: async ({ page }, provide) => {
    await provide(await retryNextAgentCreation(page));
  },
  delayedCreation: async ({ page }, provide) => {
    const delayed = await delayBrowserAgentCreatedStatus(page);
    try {
      await provide(delayed);
    } finally {
      delayed.release();
    }
  },
});

type MetadataComposerGlobal = typeof globalThis & {
  metadataComposer?: { setMetadata(patch: Record<string, string>): Promise<void> };
};

async function setComposerMetadata(page: Page, patch: Record<string, string>) {
  await page.waitForFunction(() => (globalThis as MetadataComposerGlobal).metadataComposer);
  await page.evaluate(
    (value) => (globalThis as MetadataComposerGlobal).metadataComposer!.setMetadata(value),
    patch,
  );
}
