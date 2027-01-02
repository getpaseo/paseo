import path from "node:path";
import { expandUserPath } from "../../classify.js";
import { createInterface } from "node:readline/promises";
import { reviewPluginUpdates, type UpdateOutcome } from "./update.js";
import { Command } from "commander";
import {
  PluginIdSchema,
  type PluginListItem,
  type PluginLogEntry,
} from "@getpaseo/protocol/messages";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { readPersistedConfig, savePersistedConfig } from "@getpaseo/server/configuration";
import {
  formatPluginSourceReference,
  parsePluginSourceReference,
  formatPluginIdentity,
} from "@getpaseo/protocol/plugin-source-reference";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  CommandError,
  CommandOptions,
  ListResult,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions, addJsonOption } from "../../utils/command-options.js";
import { scaffoldPluginDirectory, type PluginScaffold } from "./scaffold.js";
import {
  assertPluginRequiredSupport,
  withPluginLogsClient,
  withPluginUpdateClient,
  withPluginManagementClient,
  withPluginRequiredClient,
  withPluginSourceClient,
} from "./shared.js";

interface PluginOptions extends CommandOptions {
  host?: string;
  id?: string;
  ref?: string;
  path?: string;
  all?: boolean;
  version?: string;
  check?: boolean;
  yes?: boolean;
  serverOnly?: boolean;
  offline?: boolean;
  require?: boolean;
}

const pluginSchema: OutputSchema<PluginListItem> = {
  idField: "id",
  columns: [
    { header: "PLUGIN", field: "id", width: 20 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "ENABLED", field: (plugin) => (plugin.enabled ? "yes" : "no"), width: 8 },
    { header: "REQUIRED", field: (plugin) => (plugin.required ? "yes" : "no"), width: 9 },
    {
      header: "SOURCE",
      field: (plugin) =>
        plugin.installation ? formatPluginIdentity(plugin.installation.identity) : "-",
      width: 40,
    },
    {
      header: "REVISION",
      field: (plugin) => plugin.installation?.currentRevision ?? "-",
      width: 16,
    },
    { header: "DIRECTORY", field: "path", width: 40 },
    { header: "ERROR", field: (plugin) => plugin.error ?? "", width: 40 },
  ],
};

interface OfflinePluginItem {
  id: string;
  enabled: boolean;
  required?: boolean;
  path: string;
}

const offlinePluginSchema: OutputSchema<OfflinePluginItem> = {
  idField: "id",
  columns: [
    { header: "PLUGIN", field: "id", width: 20 },
    { header: "ENABLED", field: (plugin) => (plugin.enabled ? "yes" : "no"), width: 8 },
    { header: "REQUIRED", field: (plugin) => (plugin.required ? "yes" : "no"), width: 9 },
    { header: "DIRECTORY", field: "path", width: 40 },
  ],
};

const scaffoldSchema: OutputSchema<PluginScaffold> = {
  idField: "id",
  columns: [
    { header: "PLUGIN", field: "id", width: 20 },
    { header: "DIRECTORY", field: "directory", width: 60 },
  ],
};

/** The inline icon is for app clients; CLI output keeps the manifest path in `icon`. */
function withoutIconData<T extends { iconDataUrl?: string }>(plugin: T): Omit<T, "iconDataUrl"> {
  const { iconDataUrl: _iconDataUrl, ...rest } = plugin;
  return rest;
}

const pluginLogsSchema: OutputSchema<PluginLogEntry> = {
  idField: (entry) => String(entry.sequence),
  columns: [
    { header: "TIME", field: "timestamp", width: 24 },
    { header: "STREAM", field: "stream", width: 8 },
    { header: "MESSAGE", field: "message", width: 80 },
  ],
};

const pluginUpdateSchema: OutputSchema<UpdateOutcome> = {
  idField: "id",
  columns: [
    { header: "PLUGIN", field: "id", width: 24 },
    { header: "RESULT", field: "outcome", width: 18 },
    {
      header: "DETAIL",
      field: (item) =>
        item.error ?? item.warning ?? item.plugin?.installation?.currentRevision ?? "",
      width: 50,
    },
  ],
};

export async function runPluginInitCommand(
  directory: string,
  options: PluginOptions,
  _command: Command,
): Promise<SingleResult<PluginScaffold>> {
  return {
    type: "single",
    data: await scaffoldPluginDirectory(directory, {
      id: options.id,
      serverOnly: options.serverOnly,
    }),
    schema: scaffoldSchema,
  };
}

export async function runPluginListCommand(
  pluginId: string | undefined,
  options: PluginOptions,
  _command: Command,
): Promise<ListResult<PluginListItem>> {
  const plugins = await withPluginManagementClient(options.daemonTarget, (client) =>
    client.listPlugins(),
  );
  const data = (pluginId ? plugins.filter((plugin) => plugin.id === pluginId) : plugins).map(
    withoutIconData,
  );
  if (pluginId && data.length === 0) throw new Error(`Plugin is not configured: ${pluginId}`);
  return { type: "list", data, schema: pluginSchema };
}

export async function runPluginLogsCommand(
  pluginId: string,
  options: PluginOptions,
  _command: Command,
): Promise<ListResult<PluginLogEntry>> {
  const data = await withPluginLogsClient(options.daemonTarget, (client) =>
    client.getPluginLogs(pluginId),
  );
  return { type: "list", data, schema: pluginLogsSchema };
}

async function requireInstalledPlugin(
  client: DaemonClient,
  pluginId: string,
): Promise<PluginListItem> {
  try {
    return await client.setPluginRequired(pluginId, true);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw {
      code: "PLUGIN_REQUIRE_FAILED",
      // The daemon can save the flag and still fail the request, so do not claim it is unset.
      message: `Installed plugin "${pluginId}", but could not confirm it is required: ${reason}`,
      details: `Check REQUIRED in "paseo plugin ls" on the same host. If it is "no", fix the cause and run: paseo plugin require ${pluginId}`,
    } satisfies CommandError;
  }
}

export async function runPluginInstallCommand(
  source: string,
  options: PluginOptions,
  _command: Command,
): Promise<SingleResult<PluginListItem>> {
  process.stderr.write(
    "Trusting plugin code: server code and preparation commands run unsandboxed on the daemon host; client code runs inside Paseo. Dependencies and future updates are part of the codebase you trust.\n",
  );
  const reference = parsePluginSourceReference(source);
  let resolvedSource = source;
  if (reference.kind === "directory") {
    const directory = expandUserPath(reference.source);
    // An absolute path can target a daemon on a different operating system.
    const absoluteDirectory =
      path.posix.isAbsolute(directory) || path.win32.isAbsolute(directory)
        ? directory
        : path.resolve(directory);
    resolvedSource = formatPluginSourceReference(absoluteDirectory, reference.pluginPath);
  }
  const sourceReference = formatPluginSourceReference(resolvedSource, options.path);
  const data = await withPluginSourceClient(options.daemonTarget, async (client) => {
    // Checked before installing, so an older host never installs what it cannot require.
    if (options.require) assertPluginRequiredSupport(client);
    const installed = await client.installPluginSource({
      source: sourceReference,
      ...(options.id ? { id: options.id } : {}),
      ...(options.ref ? { ref: options.ref } : {}),
    });
    return options.require ? requireInstalledPlugin(client, installed.id) : installed;
  });
  return { type: "single", data: withoutIconData(data), schema: pluginSchema };
}

export async function runPluginUpdateCommand(
  pluginId: string | undefined,
  options: PluginOptions,
  _command: Command,
): Promise<ListResult<UpdateOutcome>> {
  const data = await withPluginUpdateClient(options.daemonTarget, (client) =>
    reviewPluginUpdates(
      client,
      { ...options, pluginId },
      {
        interactive: process.stdin.isTTY === true,
        structured:
          options.json === true ||
          ["json", "yaml"].includes(options.format?.trim().toLowerCase() ?? ""),
        write: (text) => process.stderr.write(text),
        confirm: async (message) => {
          const prompt = createInterface({ input: process.stdin, output: process.stderr });
          try {
            return /^(y|yes)$/i.test((await prompt.question(message)).trim());
          } catch {
            return false;
          } finally {
            prompt.close();
          }
        },
      },
    ),
  );
  if (data.some((item) => item.outcome === "error")) process.exitCode = 1;
  for (const item of data) if (item.plugin) item.plugin = withoutIconData(item.plugin);
  return { type: "list", data, schema: pluginUpdateSchema };
}

async function act(
  action: "reload" | "enable" | "disable",
  pluginId: string,
  options: PluginOptions,
): Promise<SingleResult<PluginListItem>> {
  const data = await withPluginManagementClient(options.daemonTarget, (client) =>
    client[`${action}Plugin`](pluginId),
  );
  return { type: "single", data: withoutIconData(data), schema: pluginSchema };
}

export async function runPluginSetRequiredCommand(
  pluginId: string,
  required: boolean,
  options: PluginOptions,
): Promise<SingleResult<PluginListItem> | SingleResult<OfflinePluginItem>> {
  if (options.offline) {
    if (options.daemonTarget.kind !== "instance") {
      throw new Error("Offline plugin configuration requires a local daemon (--home), not --host");
    }
    const home = options.daemonTarget.home;
    const instance = await readDaemonInstance(home);
    if (instance) {
      throw new Error("Daemon is running; omit --offline to update the running daemon.");
    }
    PluginIdSchema.parse(pluginId);
    const persisted = readPersistedConfig(home);
    const source = persisted.plugins?.[pluginId];
    if (!source) {
      throw new Error(`Plugin is not configured: ${pluginId}`);
    }
    const { required: _ignored, ...rest } = source;
    const nextSource = required ? { ...rest, required: true } : rest;
    savePersistedConfig(home, {
      ...persisted,
      plugins: {
        ...persisted.plugins,
        [pluginId]: nextSource,
      },
    });
    return {
      type: "single",
      data: {
        id: pluginId,
        path: nextSource.path,
        enabled: nextSource.enabled !== false,
        required,
      },
      schema: offlinePluginSchema,
    };
  }
  try {
    const data = await withPluginRequiredClient(options.daemonTarget, (client) =>
      client.setPluginRequired(pluginId, required),
    );
    return { type: "single", data: withoutIconData(data), schema: pluginSchema };
  } catch (error) {
    if (options.daemonTarget.kind === "instance") {
      const instance = await readDaemonInstance(options.daemonTarget.home).catch(() => null);
      if (!instance) {
        const subcommand = required ? "require" : "unrequire";
        throw new Error(
          `Daemon is not running. Pass --offline to edit config.json directly: paseo plugin ${subcommand} ${pluginId} --offline`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

async function remove(
  pluginId: string,
  options: PluginOptions,
  _command: Command,
): Promise<SingleResult<PluginListItem>> {
  const data = await withPluginManagementClient(options.daemonTarget, async (client) => {
    const current = (await client.listPlugins()).find((plugin) => plugin.id === pluginId);
    if (!current) throw new Error(`Plugin is not configured: ${pluginId}`);
    await client.removePlugin(pluginId);
    return { ...current, enabled: false, status: "disabled" as const };
  });
  return { type: "single", data: withoutIconData(data), schema: pluginSchema };
}

export function createPluginCommand(): Command {
  const plugin = new Command("plugin").description("Manage trusted, unsandboxed plugins");
  addJsonOption(
    plugin
      .command("init")
      .description("Create a typecheckable local plugin")
      .argument("<directory>")
      .option("--id <id>", "Manifest plugin ID (defaults to the directory name)")
      .option(
        "--server-only",
        "Create a server-only plugin without client UI files or React dependencies",
      ),
  ).action(withOutput(runPluginInitCommand));
  addJsonAndDaemonHostOptions(
    plugin.command("ls").description("List configured plugins").argument("[id]"),
  ).action(withOutput(runPluginListCommand));
  addJsonAndDaemonHostOptions(plugin.command("status", { hidden: true }).argument("[id]")).action(
    withOutput(runPluginListCommand),
  );
  addJsonAndDaemonHostOptions(
    plugin.command("logs").description("Show recent plugin output").argument("<id>"),
  ).action(withOutput(runPluginLogsCommand));
  addJsonAndDaemonHostOptions(
    plugin
      .command("install")
      .alias("add")
      .description(
        "Trust and install a plugin from a registry, directory, Git repository, or npm package",
      )
      .argument(
        "<source>",
        "Registry owner/slug or host/owner/slug, host directory, explicit git:owner/repo or Git URL, or npm: source",
      )
      .option("--id <id>", "Runtime plugin ID (defaults to paseo-plugin.json id)")
      .option("--ref <ref>", "Git branch, tag, or commit")
      .option("--path <path>", "Legacy form of the :plugin/path source suffix")
      .option("--require", "Mark the plugin as required for the daemon to start and stay running"),
  ).action(withOutput(runPluginInstallCommand));
  addJsonAndDaemonHostOptions(
    plugin
      .command("update")
      .description("Review and update installed plugins")
      .argument("[id]")
      .option("--all", "Review all configured plugins")
      .option("--check", "Show available updates without installing")
      .option("--yes", "Apply displayed updates without asking")
      .option("--ref <ref>", "Apply a Git branch, tag, or commit without asking")
      .option("--version <version>", "Apply an npm version, tag, or range without asking"),
  ).action(withOutput(runPluginUpdateCommand));
  for (const action of ["reload", "enable", "disable"] as const) {
    addJsonAndDaemonHostOptions(
      plugin.command(action).description(`${action} a plugin`).argument("<id>"),
    ).action(
      withOutput((id: string, options: PluginOptions, _command: Command) =>
        act(action, id, options),
      ),
    );
  }
  addJsonAndDaemonHostOptions(
    plugin
      .command("require")
      .description("Mark a plugin as required for the daemon to start and stay running")
      .argument("<id>")
      .option("--offline", "Edit local config.json directly when the daemon is stopped"),
  ).action(
    withOutput<PluginListItem | OfflinePluginItem, [string]>(
      (id: string, options: PluginOptions, _command: Command) =>
        runPluginSetRequiredCommand(id, true, options),
    ),
  );
  addJsonAndDaemonHostOptions(
    plugin
      .command("unrequire")
      .description("Clear the required flag from a plugin")
      .argument("<id>")
      .option("--offline", "Edit local config.json directly when the daemon is stopped"),
  ).action(
    withOutput<PluginListItem | OfflinePluginItem, [string]>(
      (id: string, options: PluginOptions, _command: Command) =>
        runPluginSetRequiredCommand(id, false, options),
    ),
  );
  addJsonAndDaemonHostOptions(
    plugin.command("remove").description("Remove plugin configuration").argument("<id>"),
  ).action(withOutput(remove));
  return plugin;
}
