import type {
  DaemonPermission,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { McpServerError, type PaseoMcpServer } from "./index.js";

type McpServerRequest<T extends SessionInboundMessage["type"]> = Extract<
  SessionInboundMessage,
  { type: T }
>;

/**
 * Adapts the MCP Server to a Paseo client session. A client grants an app at most the permissions
 * its own session holds.
 */
export class McpServerSession {
  constructor(
    private readonly mcpServer: PaseoMcpServer,
    private readonly delivery: SessionDelivery,
    private readonly emit: (message: SessionOutboundMessage) => void,
    private readonly permissions: () => readonly DaemonPermission[],
  ) {}

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    if (!message.type.startsWith("mcp_server.")) return;
    return this.handle(message);
  }

  private async handle(message: SessionInboundMessage): Promise<void> {
    try {
      await this.execute(message);
    } catch (error) {
      this.fail(message, error);
    }
  }

  private fail(message: SessionInboundMessage, error: unknown): void {
    if (!("requestId" in message) || !message.requestId) return;
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: message.requestId,
        requestType: message.type,
        code: error instanceof McpServerError ? error.code : "mcp_server_error",
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  private grantor(): ReadonlySet<DaemonPermission> {
    return new Set(this.permissions());
  }

  private async execute(message: SessionInboundMessage): Promise<void> {
    switch (message.type) {
      case "mcp_server.get_status.request":
        return this.getStatus(message);
      case "mcp_server.configure.request": {
        const status = await this.mcpServer.configure(
          {
            enabled: message.enabled,
            listenHost: message.listenHost,
            port: message.port,
            tunnelProviderId: message.tunnelProviderId,
            publicUrl: message.publicUrl,
            auth: message.auth,
          },
          this.grantor(),
        );
        this.emit({
          type: "mcp_server.configure.response",
          payload: { requestId: message.requestId, status },
        });
        return;
      }
      case "mcp_server.access.list.request":
        return this.listAccess(message);
      case "mcp_server.tokens.create.request": {
        const issued = await this.mcpServer.createToken({
          label: message.label,
          permissions: message.permissions,
          expiresAt: message.expiresAt ?? null,
          grantor: this.grantor(),
        });
        this.emit({
          type: "mcp_server.tokens.create.response",
          payload: { requestId: message.requestId, ...issued },
        });
        return;
      }
      case "mcp_server.credentials.revoke.request": {
        const revoked = await this.mcpServer.revoke(message.credentialId);
        this.emit({
          type: "mcp_server.credentials.revoke.response",
          payload: { requestId: message.requestId, credentialId: message.credentialId, revoked },
        });
        return;
      }
      case "mcp_server.approvals.decide.request": {
        if (message.decision === "approve" && !message.permissions) {
          throw new McpServerError("invalid_config", "Choose what the app may do.");
        }
        this.mcpServer.decideApproval(
          message.approvalId,
          message.decision === "approve"
            ? { kind: "approve", permissions: message.permissions ?? [] }
            : { kind: "deny" },
          this.grantor(),
        );
        this.emit({
          type: "mcp_server.approvals.decide.response",
          payload: { requestId: message.requestId, approvalId: message.approvalId },
        });
        return;
      }
      case "mcp_server.approval_codes.create.request": {
        const code = this.mcpServer.createApprovalCode(message.permissions, this.grantor());
        this.emit({
          type: "mcp_server.approval_codes.create.response",
          payload: { requestId: message.requestId, ...code },
        });
        return;
      }
    }
  }

  private getStatus(message: McpServerRequest<"mcp_server.get_status.request">): void {
    if (!message.observe) {
      this.emit({
        type: "mcp_server.get_status.response",
        payload: { requestId: message.requestId, status: this.mcpServer.getStatus() },
      });
      return;
    }
    let stop = () => {};
    const owner = this.delivery.begin("mcp_server.status", undefined, () => stop());
    stop = this.mcpServer.subscribeStatus((status) => {
      owner.emit({
        type: "mcp_server.status.changed",
        payload: { subscriptionId: owner.id, status },
      });
    });
    this.emit({
      type: "mcp_server.get_status.response",
      payload: {
        requestId: message.requestId,
        subscriptionId: owner.id,
        status: this.mcpServer.getStatus(),
      },
    });
  }

  private listAccess(message: McpServerRequest<"mcp_server.access.list.request">): void {
    if (!message.observe) {
      this.emit({
        type: "mcp_server.access.list.response",
        payload: { requestId: message.requestId, ...this.mcpServer.getAccess() },
      });
      return;
    }
    let stop = () => {};
    const owner = this.delivery.begin("mcp_server.access", undefined, () => stop());
    stop = this.mcpServer.subscribeAccess((access) => {
      owner.emit({
        type: "mcp_server.access.changed",
        payload: { subscriptionId: owner.id, ...access },
      });
    });
    this.emit({
      type: "mcp_server.access.list.response",
      payload: {
        requestId: message.requestId,
        subscriptionId: owner.id,
        ...this.mcpServer.getAccess(),
      },
    });
  }
}
