import type {
  DaemonPermission,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { ExternalMcpError, type ExternalMcp } from "./index.js";

type ExternalMcpRequest<T extends SessionInboundMessage["type"]> = Extract<
  SessionInboundMessage,
  { type: T }
>;

/**
 * Adapts External MCP to a Paseo client session. A client grants an app at most the permissions
 * its own session holds.
 */
export class ExternalMcpSession {
  constructor(
    private readonly externalMcp: ExternalMcp,
    private readonly delivery: SessionDelivery,
    private readonly emit: (message: SessionOutboundMessage) => void,
    private readonly permissions: () => readonly DaemonPermission[],
  ) {}

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    if (!message.type.startsWith("external_mcp.")) return;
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
        code: error instanceof ExternalMcpError ? error.code : "external_mcp_error",
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  private grantor(): ReadonlySet<DaemonPermission> {
    return new Set(this.permissions());
  }

  private async execute(message: SessionInboundMessage): Promise<void> {
    switch (message.type) {
      case "external_mcp.get_status.request":
        return this.getStatus(message);
      case "external_mcp.configure.request": {
        const status = await this.externalMcp.configure({
          enabled: message.enabled,
          listenHost: message.listenHost,
          port: message.port,
          tunnelProviderId: message.tunnelProviderId,
          publicUrl: message.publicUrl,
        });
        this.emit({
          type: "external_mcp.configure.response",
          payload: { requestId: message.requestId, status },
        });
        return;
      }
      case "external_mcp.access.list.request":
        return this.listAccess(message);
      case "external_mcp.tokens.create.request": {
        const issued = await this.externalMcp.createToken({
          label: message.label,
          permissions: message.permissions,
          expiresAt: message.expiresAt ?? null,
          grantor: this.grantor(),
        });
        this.emit({
          type: "external_mcp.tokens.create.response",
          payload: { requestId: message.requestId, ...issued },
        });
        return;
      }
      case "external_mcp.credentials.revoke.request": {
        const revoked = await this.externalMcp.revoke(message.credentialId);
        this.emit({
          type: "external_mcp.credentials.revoke.response",
          payload: { requestId: message.requestId, credentialId: message.credentialId, revoked },
        });
        return;
      }
      case "external_mcp.approvals.decide.request": {
        if (message.decision === "approve" && !message.permissions) {
          throw new ExternalMcpError("invalid_config", "Choose what the app may do.");
        }
        this.externalMcp.decideApproval(
          message.approvalId,
          message.decision === "approve"
            ? { kind: "approve", permissions: message.permissions ?? [] }
            : { kind: "deny" },
          this.grantor(),
        );
        this.emit({
          type: "external_mcp.approvals.decide.response",
          payload: { requestId: message.requestId, approvalId: message.approvalId },
        });
        return;
      }
      case "external_mcp.approval_codes.create.request": {
        const code = this.externalMcp.createApprovalCode(message.permissions, this.grantor());
        this.emit({
          type: "external_mcp.approval_codes.create.response",
          payload: { requestId: message.requestId, ...code },
        });
        return;
      }
    }
  }

  private getStatus(message: ExternalMcpRequest<"external_mcp.get_status.request">): void {
    if (!message.observe) {
      this.emit({
        type: "external_mcp.get_status.response",
        payload: { requestId: message.requestId, status: this.externalMcp.getStatus() },
      });
      return;
    }
    let stop = () => {};
    const owner = this.delivery.begin("external_mcp.status", undefined, () => stop());
    stop = this.externalMcp.subscribeStatus((status) => {
      owner.emit({
        type: "external_mcp.status.changed",
        payload: { subscriptionId: owner.id, status },
      });
    });
    this.emit({
      type: "external_mcp.get_status.response",
      payload: {
        requestId: message.requestId,
        subscriptionId: owner.id,
        status: this.externalMcp.getStatus(),
      },
    });
  }

  private listAccess(message: ExternalMcpRequest<"external_mcp.access.list.request">): void {
    if (!message.observe) {
      this.emit({
        type: "external_mcp.access.list.response",
        payload: { requestId: message.requestId, ...this.externalMcp.getAccess() },
      });
      return;
    }
    let stop = () => {};
    const owner = this.delivery.begin("external_mcp.access", undefined, () => stop());
    stop = this.externalMcp.subscribeAccess((access) => {
      owner.emit({
        type: "external_mcp.access.changed",
        payload: { subscriptionId: owner.id, ...access },
      });
    });
    this.emit({
      type: "external_mcp.access.list.response",
      payload: {
        requestId: message.requestId,
        subscriptionId: owner.id,
        ...this.externalMcp.getAccess(),
      },
    });
  }
}
