import type { DaemonClientCore } from "../daemon-client-core.js";

type CommandClient = Pick<DaemonClientCore, "getLastServerInfoMessage" | "invokePluginRpc">;
type JsonObject = Record<string, unknown>;

export interface PluginCommandDescriptor {
  id: string;
  effect: "read";
  description: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
}

function isObject(value: unknown): value is JsonObject {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

function bounded(value: unknown, bytes: number): value is JsonObject {
  return isObject(value) && Buffer.byteLength(JSON.stringify(value)) <= bytes;
}

function identity(client: CommandClient): string {
  const id = client.getLastServerInfoMessage()?.serverId;
  if (typeof id !== "string" || !id.trim()) throw new Error("Missing host identity");
  return id;
}

/** Query only the selected installation, without enumerating other plugins. */
export async function listPluginCommands(client: CommandClient, pluginId: string) {
  const serverId = identity(client);
  // The read catalog predates explicit effect annotations. Only this RPC implies read access.
  const result = await client.invokePluginRpc(pluginId, "reads.describe.v1", {}).catch(() => {
    throw new Error("Plugin command catalog unavailable. Check the installation and your access.");
  });
  if (
    identity(client) !== serverId ||
    !bounded(result, 65536) ||
    !Array.isArray(result.reads) ||
    result.reads.length > 32
  ) {
    throw new Error("Invalid plugin command catalog");
  }
  const commands: PluginCommandDescriptor[] = [];
  for (const entry of result.reads) {
    if (!isObject(entry)) throw new Error("Invalid plugin command descriptor");
    const { id, description, inputSchema, outputSchema } = entry;
    if (
      (entry.effect !== undefined && entry.effect !== "read") ||
      typeof id !== "string" ||
      !/^[a-z][a-z0-9_.-]{0,95}\.v[1-9]\d{0,3}$/.test(id) ||
      commands.some((read) => read.id === id) ||
      typeof description !== "string" ||
      description.length > 500 ||
      !isObject(inputSchema) ||
      inputSchema.type !== "object" ||
      !isObject(outputSchema) ||
      outputSchema.type !== "object"
    ) {
      throw new Error("Invalid plugin command descriptor");
    }
    commands.push({ id, effect: "read", description, inputSchema, outputSchema });
  }
  return { serverId, pluginId, commands };
}

/** Refresh on each call. A reload can remove reads or replace the installation. */
export async function runPluginCommand(
  client: CommandClient,
  request: {
    serverId: string;
    pluginId: string;
    id: string;
    effect: "read";
    input?: unknown;
  },
) {
  const { serverId, pluginId, id, input = {} } = request;
  if (request.effect !== "read") throw new Error("Only read-only plugin commands are supported");
  if (identity(client) !== serverId) throw new Error("Host changed. Discover commands again.");
  if (!bounded(input, 16384)) throw new Error("Expected a JSON object of at most 16 KiB");
  const catalog = await listPluginCommands(client, pluginId);
  if (
    catalog.serverId !== serverId ||
    !catalog.commands.some((command) => command.id === id && command.effect === request.effect)
  ) {
    throw new Error("Command unavailable. Discover commands again.");
  }
  // V1 uses the fixed read RPC even if a plugin reloads between discovery and dispatch.
  // An effectful command must never share this entry point.
  const result = await client
    .invokePluginRpc(pluginId, "reads.query.v1", { id, input })
    .catch(() => {
      throw new Error("Plugin command failed. Check your access and input.");
    });
  if (
    identity(client) !== serverId ||
    !isObject(result) ||
    result.id !== id ||
    !bounded(result.data, 524288)
  ) {
    throw new Error("Invalid plugin command response");
  }
  return { serverId, pluginId, id, data: result.data };
}
