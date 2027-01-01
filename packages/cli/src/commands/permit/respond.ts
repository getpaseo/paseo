import type { Command } from "commander";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandError, CommandOptions, ListResult, OutputSchema } from "../../output/index.js";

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
    { header: "REQUEST ID", field: "requestId", width: 12 },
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

export interface PermitResponseOptions extends CommandOptions {
  all?: boolean;
  host?: string;
}

export type PermitResponseResult = ListResult<PermissionResponseItem>;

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

export type PermissionTarget = { kind: "all" } | { kind: "id"; id: string };

type PermitAction = "allow" | "deny";

function usageDetails(action: PermitAction): string {
  return `Usage: paseo permit ${action} <agent> <req_id> or paseo permit ${action} <agent> --all`;
}

function missingArgumentError(action?: PermitAction): CommandError {
  return {
    code: "MISSING_ARGUMENT",
    message: "Request ID is required unless --all is specified",
    ...(action ? { details: usageDetails(action) } : {}),
  };
}

export function parsePermissionTarget(
  action: PermitAction,
  reqId: string | undefined,
  all: boolean | undefined,
): PermissionTarget {
  const id = reqId?.trim() || undefined;
  const details = usageDetails(action);

  if (!id && !all) {
    throw missingArgumentError(action);
  }

  if (id && all) {
    const error: CommandError = {
      code: "INVALID_OPTIONS",
      message: "Specify either a request ID or --all, not both",
      details,
    };
    throw error;
  }

  return id ? { kind: "id", id } : { kind: "all" };
}

export function resolvePermission(
  pendingPermissions: AgentPermissionRequest[],
  reqId: string,
): AgentPermissionRequest {
  const id = reqId.trim();
  if (!id) {
    throw missingArgumentError();
  }

  const exact = pendingPermissions.find((p) => p.id === id);
  if (exact) {
    return exact;
  }

  const matches = pendingPermissions.filter((p) => p.id.startsWith(id));
  if (matches.length === 1) {
    return matches[0]!;
  }

  if (matches.length > 1) {
    const error: CommandError = {
      code: "AMBIGUOUS_PERMISSION",
      message: `Ambiguous permission request ID: ${id}`,
      details: `Matching requests: ${matches.map((p) => p.id).join(", ")}`,
    };
    throw error;
  }

  const error: CommandError = {
    code: "PERMISSION_NOT_FOUND",
    message: `Permission request not found: ${id}`,
    details: `Available requests: ${pendingPermissions.map((p) => p.id).join(", ")}`,
  };
  throw error;
}

type AllowResponseFields = Omit<
  Extract<AgentPermissionResponse, { behavior: "allow" }>,
  "behavior"
>;
type DenyResponseFields = Omit<Extract<AgentPermissionResponse, { behavior: "deny" }>, "behavior">;

export type PermitResponseCommandConfig<TOptions extends PermitResponseOptions> =
  | {
      action: "allow";
      prepareFields: (options: TOptions) => AllowResponseFields;
      connect?: PermitClientConnector;
    }
  | {
      action: "deny";
      prepareFields: (options: TOptions) => DenyResponseFields;
      connect?: PermitClientConnector;
    };

export function createPermissionResponseCommand<TOptions extends PermitResponseOptions>(
  config: PermitResponseCommandConfig<TOptions>,
) {
  const connect = config.connect ?? connectToDaemon;
  const resultLabel = config.action === "allow" ? "allowed" : "denied";
  const failedCode =
    config.action === "allow" ? "ALLOW_PERMISSION_FAILED" : "DENY_PERMISSION_FAILED";

  return async function runPermissionResponseCommand(
    agentIdOrPrefix: string,
    reqId: string | undefined,
    options: TOptions,
    _command: Command,
  ): Promise<PermitResponseResult> {
    const target = parsePermissionTarget(config.action, reqId, options.all);
    const response: AgentPermissionResponse =
      config.action === "allow"
        ? { behavior: "allow", ...config.prepareFields(options) }
        : { behavior: "deny", ...config.prepareFields(options) };
    const client = await connect({ target: options.daemonTarget });

    try {
      const fetchResult = await client.fetchAgent({ agentId: agentIdOrPrefix });
      if (!fetchResult) {
        const error: CommandError = {
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${agentIdOrPrefix}`,
          details: 'Use "paseo ls" to list available agents',
        };
        throw error;
      }
      const agent = fetchResult.agent;
      const resolvedAgentId = agent.id;

      const pendingPermissions = agent.pendingPermissions || [];
      if (pendingPermissions.length === 0) {
        const error: CommandError = {
          code: "NO_PENDING_PERMISSIONS",
          message: `No pending permissions for agent ${agent.id.slice(0, 7)}`,
        };
        throw error;
      }

      const permissionsToAnswer =
        target.kind === "all"
          ? pendingPermissions
          : [resolvePermission(pendingPermissions, target.id)];

      const results: PermissionResponseItem[] = await Promise.all(
        permissionsToAnswer.map(async (permission) => {
          try {
            await client.respondToPermissionAndWait(resolvedAgentId, permission.id, response);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const error: CommandError = {
              code: "PERMISSION_RESPONSE_UNCONFIRMED",
              message: `Permission response unconfirmed for request ${permission.id}: ${message}`,
              details: 'Use "paseo permit ls" to check whether the request is still pending',
            };
            throw error;
          }
          return toPermissionResponseItem(resolvedAgentId, permission, resultLabel);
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
      if (err && typeof err === "object" && "code" in err) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const error: CommandError = {
        code: failedCode,
        message: `Failed to ${config.action} permission: ${message}`,
      };
      throw error;
    }
  };
}
