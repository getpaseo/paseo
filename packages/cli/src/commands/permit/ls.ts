import type { Command } from "commander";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { listAcrossHosts } from "../../utils/list-hosts.js";
import { fetchAllAgents, type AgentDirectoryClient } from "../../utils/agent-directory.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";

/** Permission list item for display */
export interface PermissionListItem {
  id: string;
  serverId?: string;
  agentId: string;
  agentShortId: string;
  name: string;
  description: string;
}

/** Schema for permit ls output */
export const permitLsSchema: OutputSchema<PermissionListItem> = {
  idField: "id",
  columns: [
    { header: "AGENT", field: "agentShortId", width: 12 },
    { header: "REQ_ID", field: (item) => item.id.slice(0, 8), width: 12 },
    { header: "TOOL", field: "name", width: 20 },
    { header: "DESCRIPTION", field: "description", width: 50 },
  ],
};

/** Transform agent snapshot + permission to list item */
function toListItem(
  agent: AgentSnapshotPayload,
  permission: AgentPermissionRequest,
): PermissionListItem {
  return {
    id: permission.id,
    agentId: agent.id,
    agentShortId: agent.id.slice(0, 7),
    name: permission.name,
    description: permission.description ?? permission.title ?? "-",
  };
}

export type PermitLsResult = ListResult<PermissionListItem>;

/** Collect the pending permissions of every agent */
export function listPendingPermissions(
  agents: AgentSnapshotPayload[],
  includeDescriptions = true,
): PermitLsResult {
  const items: PermissionListItem[] = [];
  for (const agent of agents) {
    for (const permission of agent.pendingPermissions ?? []) {
      const item = toListItem(agent, permission);
      if (!includeDescriptions) item.description = "-";
      items.push(item);
    }
  }

  return {
    type: "list",
    data: items,
    schema: permitLsSchema,
  };
}

export interface PermitAgentsClient extends AgentDirectoryClient {
  supportsBackgroundWorkspaces(): boolean;
}

/**
 * Read every agent that can hold a pending permission: all pages, and background agents too,
 * since unattended workers are the ones most likely to be waiting on a prompt.
 */
export function fetchPermitAgents(client: PermitAgentsClient): Promise<AgentSnapshotPayload[]> {
  return fetchAllAgents(client, {
    filter: {
      includeArchived: true,
      ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
    },
  });
}

export interface PermitLsOptions extends CommandOptions {
  host?: string;
  allHosts?: boolean;
}

export async function runLsCommand(
  options: PermitLsOptions,
  _command: Command,
): Promise<PermitLsResult> {
  if (options.allHosts) {
    // Descriptions can contain arbitrary tool inputs from another host.
    return listAcrossHosts(options, async (client) =>
      listPendingPermissions(await fetchPermitAgents(client), false),
    );
  }
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const agents = await fetchPermitAgents(client);
    await client.close();

    return listPendingPermissions(agents);
  } catch (err) {
    await client.close().catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "LIST_PERMISSIONS_FAILED",
      message: `Failed to list permissions: ${message}`,
    };
    throw error;
  }
}
