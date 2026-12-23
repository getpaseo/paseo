import type { DaemonClientCore } from "../daemon-client-core.js";

type ReadClient = Pick<DaemonClientCore, "getLastServerInfoMessage" | "invokePluginRpc">;
type JsonObject = Record<string, unknown>;

export interface PluginReadDescriptor {
  id: string;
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

function identity(client: ReadClient): string {
  const id = client.getLastServerInfoMessage()?.serverId;
  if (typeof id !== "string" || !id.trim()) throw new Error("Missing host identity");
  return id;
}

/** Query only the selected installation, without enumerating other plugins. */
export async function describePluginReads(client: ReadClient, pluginId: string) {
  const serverId = identity(client);
  const result = await client.invokePluginRpc(pluginId, "reads.describe.v1", {}).catch(() => {
    throw new Error("Plugin read catalog unavailable. Check the installation and your access.");
  });
  if (
    identity(client) !== serverId ||
    !bounded(result, 65536) ||
    !Array.isArray(result.reads) ||
    result.reads.length > 32
  ) {
    throw new Error("Invalid plugin read catalog");
  }
  const reads: PluginReadDescriptor[] = [];
  for (const entry of result.reads) {
    if (!isObject(entry)) throw new Error("Invalid plugin read descriptor");
    const { id, description, inputSchema, outputSchema } = entry;
    if (
      typeof id !== "string" ||
      !/^[a-z][a-z0-9_.-]{0,95}\.v[1-9]\d{0,3}$/.test(id) ||
      reads.some((read) => read.id === id) ||
      typeof description !== "string" ||
      description.length > 500 ||
      !isObject(inputSchema) ||
      inputSchema.type !== "object" ||
      !isObject(outputSchema) ||
      outputSchema.type !== "object"
    ) {
      throw new Error("Invalid plugin read descriptor");
    }
    reads.push({ id, description, inputSchema, outputSchema });
  }
  return { serverId, pluginId, reads };
}

/** Refresh on each call. A reload can remove reads or replace the installation. */
export async function queryPluginRead(
  client: ReadClient,
  request: {
    serverId: string;
    pluginId: string;
    id: string;
    input?: unknown;
  },
) {
  const { serverId, pluginId, id, input = {} } = request;
  if (identity(client) !== serverId) throw new Error("Host changed. Discover reads again.");
  if (!bounded(input, 16384)) throw new Error("Expected a JSON object of at most 16 KiB");
  const catalog = await describePluginReads(client, pluginId);
  if (catalog.serverId !== serverId || !catalog.reads.some((read) => read.id === id)) {
    throw new Error("Read unavailable. Discover reads again.");
  }
  // The read ID is data. Never dispatch an RPC by its name.
  const result = await client
    .invokePluginRpc(pluginId, "reads.query.v1", { id, input })
    .catch(() => {
      throw new Error("Plugin read failed. Check your access and input.");
    });
  if (
    identity(client) !== serverId ||
    !isObject(result) ||
    result.id !== id ||
    !bounded(result.data, 524288)
  ) {
    throw new Error("Invalid plugin read response");
  }
  return { serverId, pluginId, id, data: result.data };
}
