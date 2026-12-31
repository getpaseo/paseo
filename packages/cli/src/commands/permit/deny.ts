import { resolvePermission } from "./resolve-permission.js";
import type { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandOptions, ListResult, CommandError } from "../../output/index.js";
import {
  permitResponseSchema,
  toPermissionResponseItem,
  type PermissionResponseItem,
  type PermitClientConnector,
} from "./allow.js";

export type PermitDenyResult = ListResult<PermissionResponseItem>;

export interface PermitDenyOptions extends CommandOptions {
  all?: boolean;
  message?: string;
  interrupt?: boolean;
  host?: string;
}

export function createDenyCommand(connect: PermitClientConnector = connectToDaemon) {
  return async function runDenyCommand(
    agentIdOrPrefix: string,
    reqId: string | undefined,
    options: PermitDenyOptions,
    _command: Command,
  ): Promise<PermitDenyResult> {
    // Validate arguments
    if (!options.all && !reqId) {
      const error: CommandError = {
        code: "MISSING_ARGUMENT",
        message: "Request ID is required unless --all is specified",
        details: "Usage: paseo permit deny <agent> <req_id> or paseo permit deny <agent> --all",
      };
      throw error;
    }

    const client = await connect({ target: options.daemonTarget });

    try {
      const fetchResult = await client.fetchAgent({ agentId: agentIdOrPrefix });
      if (!fetchResult) {
        await client.close();
        const error: CommandError = {
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${agentIdOrPrefix}`,
          details: 'Use "paseo ls" to list available agents',
        };
        throw error;
      }
      const agent = fetchResult.agent;
      const resolvedAgentId = agent.id;

      // Get pending permissions for this agent
      const pendingPermissions = agent.pendingPermissions || [];
      if (pendingPermissions.length === 0) {
        await client.close();
        const error: CommandError = {
          code: "NO_PENDING_PERMISSIONS",
          message: `No pending permissions for agent ${agent.id.slice(0, 7)}`,
        };
        throw error;
      }

      const permissionsToDeny = options.all
        ? pendingPermissions
        : [resolvePermission(pendingPermissions, reqId!)];

      // Deny permissions
      const results: PermissionResponseItem[] = await Promise.all(
        permissionsToDeny.map(async (permission) => {
          try {
            await client.respondToPermissionAndWait(resolvedAgentId, permission.id, {
              behavior: "deny",
              ...(options.message ? { message: options.message } : {}),
              ...(options.interrupt ? { interrupt: true } : {}),
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const error: CommandError = {
              code: "PERMISSION_RESPONSE_UNCONFIRMED",
              message: `Permission response unconfirmed for request ${permission.id}: ${message}`,
              details: 'Use "paseo permit ls" to check whether the request is still pending',
            };
            throw error;
          }
          return toPermissionResponseItem(resolvedAgentId, permission, "denied");
        }),
      );

      await client.close();

      return {
        type: "list",
        data: results,
        schema: permitResponseSchema,
      };
    } catch (err) {
      await client.close().catch(() => {});
      // Re-throw CommandErrors
      if (err && typeof err === "object" && "code" in err) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const error: CommandError = {
        code: "DENY_PERMISSION_FAILED",
        message: `Failed to deny permission: ${message}`,
      };
      throw error;
    }
  };
}

export const runDenyCommand = createDenyCommand();
