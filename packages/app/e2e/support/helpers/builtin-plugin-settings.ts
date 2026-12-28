import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { spawnTsx, killProcessTree } from "./spawn-node";
import appPackage from "../../../package.json";
import { expect, test as base, type Page } from "../fixtures";
import { gotoAppShell } from "./app";
import { addConnectedHostAndReload } from "./hosts";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";

const pluginId = "builtin-settings";
const screenId = "general";
const settingsText = "Built-in settings body";

export const test = base.extend<{ builtinSettingsHost: { serverId: string; port: number } }>({
  builtinSettingsHost: async ({ baseURL }, provide, testInfo) => {
    const root = testInfo.outputPath("builtin-plugins");
    const directory = path.join(root, pluginId);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: pluginId, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.client.tsx"),
      `import React from "react";
import { Text } from "react-native";

export default function contribute(client) {
  client.addSettingsScreen({
    id: "${screenId}",
    title: "General",
    icon: "SlidersHorizontal",
    Component: () => <Text>${settingsText}</Text>,
  });
  return () => {};
}`,
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      "export default function contribute() { return () => {}; }",
    );
    const daemon = spawnTsx(
      path.resolve(__dirname, "../../fixtures/builtin-settings/daemon.mts"),
      [root, new URL(baseURL!).origin, testInfo.outputPath("daemon"), appPackage.version],
      { stdio: ["ignore", "inherit", "inherit", "ipc"] },
    );
    try {
      const [host] = await Promise.race([
        once(daemon, "message") as Promise<[{ serverId: string; port: number }]>,
        once(daemon, "exit").then(([code]) => {
          throw new Error(`Built-in settings daemon exited with code ${code}`);
        }),
      ]);
      await provide(host);
    } finally {
      await killProcessTree(daemon);
    }
  },
});

export async function openBuiltinPluginSettings(
  page: Page,
  host: { serverId: string; port: number },
) {
  await gotoAppShell(page);
  await addConnectedHostAndReload(page, {
    ...host,
    label: "Built-in settings host",
    destination: `/settings/hosts/${host.serverId}/plugins/${pluginId}/${screenId}`,
  });
  await approveClientPluginsInUi(page, [pluginId]);
}

export async function expectBuiltinPluginSettings(page: Page) {
  await expect(page.getByText(settingsText, { exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: /: Disable$/ })).toHaveCount(0);
}
