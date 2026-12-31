import { randomUUID } from "node:crypto";
import {
  createHostChannelTransport,
  createLeanHostClient,
  type DaemonClientCore,
} from "@getpaseo/client/node/lean";
import type { CommandOptions, ListResult } from "../output/index.js";
import { resolveCliVersion } from "../version.js";
import { cliCapabilities, connectToDaemon } from "./client.js";

function routedClient(origin: DaemonClientCore, serverId: string) {
  const scope = randomUUID();
  return createLeanHostClient("localhost:1", {
    clientId: scope,
    clientType: "cli",
    appVersion: resolveCliVersion(),
    capabilities: cliCapabilities,
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(origin, serverId, scope, null),
  });
}

/** Keep the CLI list shape. Report incomplete coverage separately on stderr. */
export async function listAcrossHosts<T extends { id: string; serverId?: string }>(
  options: CommandOptions,
  read: (client: DaemonClientCore) => Promise<ListResult<T>>,
  connect = connectToDaemon,
  route = routedClient,
): Promise<ListResult<T>> {
  const origin = await connect({ target: options.daemonTarget });
  try {
    const { self, hosts } = await origin.listHosts();
    const { data, schema } = await read(origin);
    for (const row of data) row.serverId = self.serverId;
    const targets = new Set<string>();
    const unavailable: string[] = [];
    for (const host of hosts) {
      if (host.status === "disabled" || host.serverId === self.serverId) continue;
      if (host.status === "online" && host.serverId) targets.add(host.serverId);
      else unavailable.push(host.serverId ?? host.registrationId);
    }

    // Each virtual session occupies one of the origin's limited route slots.
    const queue = [...targets].entries();
    const results: T[][] = [];
    const worker = async () => {
      for (const [index, serverId] of queue) {
        try {
          const client = route(origin, serverId);
          try {
            await client.connect();
            if (client.getLastServerInfoMessage()?.serverId !== serverId)
              throw new Error("Host identity changed");
            const result = await read(client);
            for (const row of result.data) row.serverId = serverId;
            results[index] = result.data;
          } finally {
            await client.close();
          }
        } catch {
          unavailable.push(serverId);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, targets.size) }, worker));
    if (unavailable.length) {
      process.stderr.write(`Unavailable hosts: ${JSON.stringify(unavailable)}\n`);
    }
    return {
      type: "list",
      data: [...data, ...results.flat()],
      schema: {
        ...schema,
        idField: (row) => `${row.serverId}:${row.id}`,
        columns: [{ header: "SERVER", field: (row) => row.serverId }, ...schema.columns],
      },
    };
  } finally {
    await origin.close();
  }
}
