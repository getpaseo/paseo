import type { Command } from "commander";
import { describePluginReads, queryPluginRead } from "@getpaseo/client/node/lean";
import { withOutput, type CommandOptions, type SingleResult } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { withPluginManagementClient } from "./shared.js";

export async function readPluginInput(source: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > 16384) throw new Error("Plugin read input exceeds 16 KiB");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Expected JSON on standard input");
  }
}

type Catalog = Awaited<ReturnType<typeof describePluginReads>>;
type Answer = Awaited<ReturnType<typeof queryPluginRead>>;

export async function listReads(
  pluginId: string,
  options: CommandOptions,
): Promise<SingleResult<Catalog>> {
  const data = await withPluginManagementClient(options.daemonTarget, (client) =>
    describePluginReads(client, pluginId),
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
          ...data.reads.map((read) => `${read.id}  ${JSON.stringify(read.description)}`),
          data.reads.length ? "Use --json for input and output schemas." : "No reads registered.",
        ].join("\n"),
    },
  };
}

export async function runRead(
  pluginId: string,
  id: string,
  options: CommandOptions,
): Promise<SingleResult<Answer>> {
  if (typeof options.serverId !== "string") throw new Error("Pass --server-id from plugin reads");
  const serverId = options.serverId;
  const input = options.stdin ? await readPluginInput(process.stdin) : {};
  const data = await withPluginManagementClient(options.daemonTarget, (client) =>
    queryPluginRead(client, { serverId, pluginId, id, input }),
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

export function addPluginReads(plugin: Command) {
  addJsonAndDaemonHostOptions(
    plugin
      .command("reads")
      .description("Discover reads published by a trusted plugin")
      .argument("<plugin>"),
  ).action(withOutput<Catalog, [string]>(listReads));
  addJsonAndDaemonHostOptions(
    plugin
      .command("read")
      .description("Query a published read on the host where it was discovered")
      .argument("<plugin>")
      .argument("<read-id>")
      .requiredOption("--server-id <id>", "Server ID from plugin reads")
      .option("--stdin", "Read a JSON object from stdin (default: {})"),
  ).action(withOutput<Answer, [string, string]>(runRead));
}
