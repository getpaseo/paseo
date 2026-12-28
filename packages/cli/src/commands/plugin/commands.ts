import type { Command } from "commander";
import { listPluginCommands, runPluginCommand } from "@getpaseo/client/node/lean";
import { withOutput, type CommandOptions, type SingleResult } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { withPluginManagementClient } from "./shared.js";

export async function readCommandInput(source: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > 16384) throw new Error("Plugin command input exceeds 16 KiB");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Expected JSON on standard input");
  }
}

type Catalog = Awaited<ReturnType<typeof listPluginCommands>>;
type Answer = Awaited<ReturnType<typeof runPluginCommand>>;

export async function listCommands(
  pluginId: string,
  options: CommandOptions,
): Promise<SingleResult<Catalog>> {
  const data = await withPluginManagementClient(options.daemonTarget, (client) =>
    listPluginCommands(client, pluginId),
  );
  return {
    type: "single",
    data,
    schema: {
      idField: "pluginId",
      columns: [],
      renderHuman: () =>
        [
          `Server ${JSON.stringify(data.serverId)}`,
          ...data.commands.map(
            (command) =>
              `${command.id}  [${command.effect}]  ${JSON.stringify(command.description)}`,
          ),
          data.commands.length
            ? "Use --json for input and output schemas."
            : "No commands registered.",
        ].join("\n"),
    },
  };
}

export async function runCommand(
  pluginId: string,
  id: string,
  options: CommandOptions,
): Promise<SingleResult<Answer>> {
  if (typeof options.serverId !== "string")
    throw new Error("Pass --server-id from plugin commands");
  const serverId = options.serverId;
  const input = options.stdin ? await readCommandInput(process.stdin) : {};
  const data = await withPluginManagementClient(options.daemonTarget, (client) =>
    runPluginCommand(client, { serverId, pluginId, id, effect: "read", input }),
  );
  return {
    type: "single",
    data,
    schema: {
      idField: "id",
      columns: [],
      renderHuman: () => JSON.stringify(data.data, null, 2),
    },
  };
}

export function addPluginCommands(plugin: Command) {
  addJsonAndDaemonHostOptions(
    plugin
      .command("commands")
      .description("List read-only commands published by a trusted plugin")
      .argument("<plugin>"),
  ).action(withOutput<Catalog, [string]>(listCommands));
  addJsonAndDaemonHostOptions(
    plugin
      .command("run")
      .description("Run a published read-only command on the host where it was discovered")
      .argument("<plugin>")
      .argument("<command-id>")
      .requiredOption("--server-id <id>", "Server ID from plugin commands")
      .option("--stdin", "Read a JSON object from stdin (default: {})"),
  ).action(withOutput<Answer, [string, string]>(runCommand));
}
