import type { DaemonTarget } from "../../utils/daemon-target.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CommandError } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";

type PluginFeature =
  | "pluginManagement"
  | "pluginRequired"
  | "pluginLogs"
  | "pluginSourceUpdates"
  | "pluginSourceInstallation";

const PLUGIN_REQUIRED_UPDATE_MESSAGE = "Update the host to configure required plugins.";

function assertPluginFeature(
  client: DaemonClient,
  feature: PluginFeature,
  updateMessage: string,
): void {
  if (client.getLastServerInfoMessage()?.features?.[feature] !== true) {
    throw {
      code: "DAEMON_UPDATE_REQUIRED",
      message: updateMessage,
    } satisfies CommandError;
  }
}

export function assertPluginRequiredSupport(client: DaemonClient): void {
  // COMPAT(pluginRequired): added in v0.20.4, remove gate after 2027-06-09 once daemon floor supports required plugins.
  assertPluginFeature(client, "pluginRequired", PLUGIN_REQUIRED_UPDATE_MESSAGE);
}

async function withPluginClient<T>(
  target: DaemonTarget,
  feature: PluginFeature,
  updateMessage: string,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  const client = await connectToDaemon({ target });
  try {
    assertPluginFeature(client, feature, updateMessage);
    return await run(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function withPluginManagementClient<T>(
  target: DaemonTarget,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  // COMPAT(pluginManagement): added in v0.3.1, remove gate after 2027-08-14.
  return withPluginClient(
    target,
    "pluginManagement",
    "Update the host to use plugin management.",
    run,
  );
}

export async function withPluginRequiredClient<T>(
  target: DaemonTarget,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  // COMPAT(pluginRequired): added in v0.20.4, remove gate after 2027-06-09 once daemon floor supports required plugins.
  return withPluginClient(target, "pluginRequired", PLUGIN_REQUIRED_UPDATE_MESSAGE, run);
}

export async function withPluginLogsClient<T>(
  target: DaemonTarget,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  // COMPAT(pluginLogs): added in v0.4.0, remove gate after 2027-08-16.
  return withPluginClient(target, "pluginLogs", "Update the host to view plugin logs.", run);
}

export async function withPluginSourceClient<T>(
  target: DaemonTarget,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  // COMPAT(pluginSourceInstallation): added in v0.8.0; remove gate after 2027-03-16 once daemon floor supports source identifiers.
  return withPluginClient(
    target,
    "pluginSourceInstallation",
    "Update the host to install plugin sources.",
    run,
  );
}

export async function withPluginUpdateClient<T>(
  target: DaemonTarget,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  // COMPAT(pluginSourceUpdates): added in v0.8.0; remove after 2027-03-16 once daemon floor supports reviewed updates.
  return withPluginClient(
    target,
    "pluginSourceUpdates",
    "Update the host to review plugin updates.",
    run,
  );
}
