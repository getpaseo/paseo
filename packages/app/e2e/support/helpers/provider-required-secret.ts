import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  copyPluginExample,
  pluginRequirements,
  withInstalledPreparedPlugins,
} from "./plugin-fixture";

const PLUGIN_ID = "provider-required-secret";

export const REQUIRED_SECRET_PROVIDER = "Required secret";

/** The direct provider example's server half, unable to start without its key. */
const SERVER_SOURCE = `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createDirectExampleProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    ...createDirectExampleProvider(),
    id: "required-secret",
    label: ${JSON.stringify(REQUIRED_SECRET_PROVIDER)},
    command: [process.execPath],
    instance: {
      instanceSettings: {
        schema: z.object({}),
        fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
      },
    },
  });
  return () => {};
}
`;

/** Runs with a provider installed whose required secret has not been entered. */
export async function withRequiredSecretProvider(run: () => Promise<void>): Promise<void> {
  const plugin = await copyPluginExample("provider-direct");
  try {
    await writeFile(
      path.join(plugin.directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writeFile(path.join(plugin.directory, "index.server.ts"), SERVER_SOURCE);
    // With no client code, installing it asks this app for no approval.
    await rm(path.join(plugin.directory, "index.client.tsx"));
    await withInstalledPreparedPlugins([{ id: PLUGIN_ID, directory: plugin.directory }], run);
  } finally {
    await plugin.cleanup();
  }
}
