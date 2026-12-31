import type { Command } from "commander";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";

/** Permission response item for display */
export interface PermissionResponseItem {
  requestId: string;
  agentId: string;
  agentShortId: string;
  name: string;
  result: string;
}

/** Schema for permit allow/deny output */
export const permitResponseSchema: OutputSchema<PermissionResponseItem> = {
  idField: "requestId",
  columns: [
    { header: "REQUEST ID", field: (item) => item.requestId.slice(0, 8), width: 12 },
    { header: "AGENT", field: "agentShortId", width: 10 },
    { header: "TOOL", field: "name", width: 20 },
    {
      header: "RESULT",
      field: "result",
      width: 10,
      color: (value) => {
        if (value === "allowed") return "green";
        if (value === "denied") return "red";
        return undefined;
      },
    },
  ],
};

/** Transform a permission the agent answered to a response item */
export function toPermissionResponseItem(
  agentId: string,
  permission: AgentPermissionRequest,
  result: "allowed" | "denied",
): PermissionResponseItem {
  return {
    requestId: permission.id,
    agentId,
    agentShortId: agentId.slice(0, 7),
    name: permission.name,
    result,
  };
}

export type PermitAllowResult = ListResult<PermissionResponseItem>;

export interface PermitAllowOptions extends CommandOptions {
  all?: boolean;
  input?: string;
  host?: string;
}

export interface PermitClient {
  fetchAgent(options: { agentId: string }): Promise<{
    agent: { id: string; pendingPermissions?: AgentPermissionRequest[] };
  } | null>;
  respondToPermissionAndWait(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<unknown>;
  close(): Promise<void>;
}

export type PermitClientConnector = (
  options: Parameters<typeof connectToDaemon>[0],
) => Promise<PermitClient>;

export function createAllowCommand(connect: PermitClientConnector = connectToDaemon) {
  return async function runAllowCommand(
    agentIdOrPrefix: string,
    reqId: string | undefined,
    options: PermitAllowOptions,
    _command: Command,
  ): Promise<PermitAllowResult> {
    // Validate arguments
    if (!options.all && !reqId) {
      const error: CommandError = {
        code: "MISSING_ARGUMENT",
        message: "Request ID is required unless --all is specified",
        details: "Usage: paseo permit allow <agent> <req_id> or paseo permit allow <agent> --all",
      };
      throw error;
    }

    // Parse input JSON if provided
    let updatedInput: Record<string, unknown> | undefined;
    if (options.input) {
      try {
        updatedInput = JSON.parse(options.input);
      } catch (err) {
        const error: CommandError = {
          code: "INVALID_JSON",
          message: `Invalid JSON for --input: ${err instanceof Error ? err.message : String(err)}`,
          details: 'Provide valid JSON, e.g., --input \'{"key": "value"}\'',
        };
        throw error;
      }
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

      // Determine which permissions to allow
      let permissionsToAllow: AgentPermissionRequest[];
      if (options.all) {
        permissionsToAllow = pendingPermissions;
      } else {
        // Find permission by ID prefix
        const permission = pendingPermissions.find(
          (p) => p.id === reqId || p.id.startsWith(reqId!),
        );
        if (!permission) {
          await client.close();
          const error: CommandError = {
            code: "PERMISSION_NOT_FOUND",
            message: `Permission request not found: ${reqId}`,
            details: `Available requests: ${pendingPermissions.map((p) => p.id.slice(0, 8)).join(", ")}`,
          };
          throw error;
        }
        permissionsToAllow = [permission];
      }

      // Allow permissions
      const results: PermissionResponseItem[] = await Promise.all(
        permissionsToAllow.map(async (permission) => {
          try {
            await client.respondToPermissionAndWait(resolvedAgentId, permission.id, {
              behavior: "allow",
              ...(updatedInput ? { updatedInput } : {}),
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
          return toPermissionResponseItem(resolvedAgentId, permission, "allowed");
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
        code: "ALLOW_PERMISSION_FAILED",
        message: `Failed to allow permission: ${message}`,
      };
      throw error;
    }
  };
}

export const runAllowCommand = createAllowCommand();
