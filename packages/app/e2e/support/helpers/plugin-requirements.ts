import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { spawnTsx, killProcessTree } from "./spawn-node";
import { expect, type Page } from "../fixtures";
import { connectDaemonClient } from "./daemon-client-loader";
import { addConnectedHostAndReload } from "./hosts";
import { gotoAppShell, openSettings } from "./app";
import { selectSettingsHost } from "./settings";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";
import {
  backToPlugins,
  expectPluginFailed,
  expectPluginHealthy,
  openHostPlugins,
  openPluginPage,
  selectPluginPageHostAction,
} from "./plugin-gallery";

const PLUGIN_ID = "requirements-example";

export interface RequirementHost {
  serverId: string;
  port: number;
  directory: string;
  client: DaemonClient;
}

export async function withRequirementHost(
  run: (host: RequirementHost) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-requirement-ui-"));
  await writeRequirements(directory, "^99.0.0");
  await writeFile(
    path.join(directory, "index.client.ts"),
    `export default function(client) {
      return () => {};
    }`,
  );
  const daemon = spawnTsx(
    path.resolve(__dirname, "../../../../server/src/server/test-utils/versioned-daemon.ts"),
    ["99.0.0"],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const ready = Promise.withResolvers<{ port: number; serverId: string }>();
  const timeout = setTimeout(
    () => ready.reject(new Error("Versioned daemon startup timed out")),
    30_000,
  );
  let output = "";
  daemon.stdout?.on("data", (data) => {
    output += data;
  });
  daemon.stderr?.on("data", (data) => {
    output += data;
  });
  daemon.once("error", ready.reject);
  daemon.once("exit", () => ready.reject(new Error(`Versioned daemon exited: ${output}`)));
  daemon.once("message", (message) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("port" in message) ||
      typeof message.port !== "number" ||
      !("serverId" in message) ||
      typeof message.serverId !== "string"
    ) {
      ready.reject(new Error("Invalid versioned daemon startup message"));
      return;
    }
    ready.resolve({ port: message.port, serverId: message.serverId });
  });
  try {
    const host = await ready.promise;
    clearTimeout(timeout);
    const client = await connectDaemonClient<DaemonClient>({
      port: host.port,
      clientIdPrefix: "requirements",
    });
    try {
      await client.installDirectoryPlugin(directory);
      await run({ ...host, directory, client });
    } finally {
      await client.close();
    }
  } finally {
    clearTimeout(timeout);
    await killProcessTree(daemon);
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeRequirements(directory: string, paseo: string) {
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: PLUGIN_ID, requirements: { paseo } }),
  );
}

export async function openRequirementHost(page: Page, host: { serverId: string; port: number }) {
  await gotoAppShell(page);
  await addConnectedHostAndReload(page, { ...host, label: "Plugin requirements" });
  await openSettings(page);
  await selectSettingsHost(page, host.serverId);
  await openHostPlugins(page);
}

export async function expectAppMismatch(page: Page) {
  await expectPluginFailed(page, PLUGIN_ID);
  await expect(
    page.getByText(/Plugin "requirements-example" requires Paseo \^99.0.0. Your app is/),
  ).toBeVisible();
}

export async function correctRequirementAndReload(
  page: Page,
  { directory, serverId }: RequirementHost,
  options?: { approvePrompt?: boolean },
) {
  await writeRequirements(directory, pluginRequirements.paseo);
  await reloadRequirementsPlugin(page, serverId);
  if (options?.approvePrompt) {
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
  }
  await backToPlugins(page, PLUGIN_ID);
  await expectPluginHealthy(page, PLUGIN_ID);
  await expect(page.getByText(/Your app is/)).toHaveCount(0);
}

export async function rejectDaemonMismatch(page: Page, { directory, serverId }: RequirementHost) {
  await writeRequirements(directory, ">=100.0.0");
  await reloadRequirementsPlugin(page, serverId);
  await backToPlugins(page, PLUGIN_ID);
  await expectPluginFailed(page, PLUGIN_ID);
  await expect(page.getByText(/Your daemon is 99.0.0/).first()).toBeVisible();
}

/** Reload is on the host's row of the plugin's page. */
async function reloadRequirementsPlugin(page: Page, serverId: string) {
  await openPluginPage(page, PLUGIN_ID);
  await selectPluginPageHostAction(page, serverId, "Reload");
}
