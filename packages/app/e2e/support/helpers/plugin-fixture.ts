import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Page } from "@playwright/test";
import { z } from "zod";
import appPackage from "../../../package.json";
import { connectDaemonClient } from "./daemon-client-loader";
import { parseWsJsonFrame } from "./ws-frames";

export const pluginRequirements = { paseo: `>=${appPackage.version}` };

export interface PreparedDirectoryPlugin {
  id: string;
  directory: string;
}

export interface DirectoryPluginDefinition {
  id: string;
  source: string;
  entryFile?: "index.client.ts" | "index.client.tsx";
}

export interface InstalledPluginControls {
  client: DaemonClient;
  removePlugin(id: string): Promise<void>;
}

export async function withInstalledPreparedPlugins(
  plugins: ReadonlyArray<PreparedDirectoryPlugin>,
  run: (controls: InstalledPluginControls) => Promise<void>,
): Promise<void> {
  const client = await connectDaemonClient<DaemonClient>({
    clientIdPrefix: "app-e2e-plugin-fixture",
  });
  const previousConfig = await client.getDaemonConfig();
  const installedIds = new Set<string>();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    for (const plugin of plugins) {
      await client.installDirectoryPlugin(plugin.directory);
      installedIds.add(plugin.id);
    }
    await run({
      client,
      removePlugin: async (id) => {
        await client.removePlugin(id);
        installedIds.delete(id);
      },
    });
  } finally {
    for (const id of [...installedIds].toReversed()) {
      await client.removePlugin(id).catch(() => undefined);
    }
    await client
      .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

/** Runs with a copy of a plugin example installed, its manifest and server entry replaced. */
export async function withInstalledExampleVariant(
  variant: { example: string; id: string; serverSource: string },
  run: (controls: InstalledPluginControls) => Promise<void>,
): Promise<void> {
  const plugin = await copyPluginExample(variant.example);
  try {
    await writeFile(
      path.join(plugin.directory, "paseo-plugin.json"),
      JSON.stringify({ id: variant.id, requirements: pluginRequirements }),
    );
    await writeFile(path.join(plugin.directory, "index.server.ts"), variant.serverSource);
    await withInstalledPreparedPlugins([{ id: variant.id, directory: plugin.directory }], run);
  } finally {
    await plugin.cleanup();
  }
}

export async function withInstalledDirectoryPlugins(
  plugins: ReadonlyArray<DirectoryPluginDefinition>,
  run: (controls: InstalledPluginControls) => Promise<void>,
): Promise<void> {
  const directories: string[] = [];
  const prepared: PreparedDirectoryPlugin[] = [];
  try {
    for (const plugin of plugins) {
      const directory = await mkdtemp(path.join(tmpdir(), `paseo-${plugin.id}-`));
      directories.push(directory);
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: plugin.id, requirements: pluginRequirements }),
      );
      await writeFile(path.join(directory, plugin.entryFile ?? "index.client.tsx"), plugin.source);
      prepared.push({ id: plugin.id, directory });
    }
    await withInstalledPreparedPlugins(prepared, run);
  } finally {
    await Promise.all(
      directories.map((directory) => rm(directory, { recursive: true, force: true })),
    );
  }
}

export function trackReleasedSubscriptions(page: Page): Set<string> {
  const released = new Set<string>();
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      const frame = parseWsJsonFrame<{
        message?: { type?: unknown; payload?: { subscriptionId?: string } };
      }>(payload);
      if (
        frame?.message?.type === "subscription.release.response" &&
        typeof frame.message.payload?.subscriptionId === "string"
      ) {
        released.add(frame.message.payload.subscriptionId);
      }
    }),
  );
  return released;
}

export async function copyPluginExample(name: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-example-"));
  try {
    await cp(path.resolve(__dirname, "../../../../../plugin-examples", name), directory, {
      recursive: true,
    });
    const manifestPath = path.join(directory, "paseo-plugin.json");
    const manifest = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(await readFile(manifestPath, "utf8")));
    // Exercise example UI against the checkout runtime before its release version is bumped.
    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, requirements: pluginRequirements }),
    );
    return { directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
