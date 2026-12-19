import type { z } from "zod";
import type {
  AgentCreateFailedStatusPayloadSchema,
  AgentCreatedStatusPayloadSchema,
  AgentRefreshedStatusPayloadSchema,
  AgentResumedStatusPayloadSchema,
  AgentSnapshotPayload,
  DaemonUpdateResponse,
  RestartRequestedStatusPayloadSchema,
  ServerInfoStatusPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  ShutdownRequestedStatusPayloadSchema,
  WSOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { WirePath } from "@getpaseo/protocol/validation/unknown-variants";

export type OutboundValidationResult =
  /** `skipped`: paths of list elements dropped because their variant is unknown to this client. */
  | { success: true; data: WSOutboundMessage; skipped: readonly WirePath[] }
  | { success: false; error: { message: string } };

export type AgentCreatedStatusPayload = z.infer<typeof AgentCreatedStatusPayloadSchema>;
export type AgentCreateFailedStatusPayload = z.infer<typeof AgentCreateFailedStatusPayloadSchema>;
export type AgentResumedStatusPayload = z.infer<typeof AgentResumedStatusPayloadSchema>;
export type AgentRefreshedStatusPayload = z.infer<typeof AgentRefreshedStatusPayloadSchema>;
export type RestartRequestedStatusPayload = z.infer<typeof RestartRequestedStatusPayloadSchema>;
export type ShutdownRequestedStatusPayload = z.infer<typeof ShutdownRequestedStatusPayloadSchema>;

export interface DaemonProtocolCodec {
  validateOutbound(
    input: unknown,
    onUnsupportedWorkspaceTabs?: (messageType: SessionOutboundMessage["type"]) => void,
  ): OutboundValidationResult;
  parseInbound(message: unknown): SessionInboundMessage;
  parseServerInfo(payload: unknown): ServerInfoStatusPayload | null;
  parseAgentCreatedStatus(payload: unknown): AgentCreatedStatusPayload | null;
  parseAgentCreateFailedStatus(payload: unknown): AgentCreateFailedStatusPayload | null;
  parseAgentResumedStatus(payload: unknown): AgentResumedStatusPayload | null;
  parseAgentRefreshedStatus(payload: unknown): AgentRefreshedStatusPayload | null;
  parseRestartRequestedStatus(payload: unknown): RestartRequestedStatusPayload | null;
  parseShutdownRequestedStatus(payload: unknown): ShutdownRequestedStatusPayload | null;
  parseDaemonUpdateResponse(message: unknown): DaemonUpdateResponse | null;
  parseAgentSnapshot(value: unknown): AgentSnapshotPayload;
  matchesBrowserRegistration(advertised: unknown, request: Record<string, unknown>): boolean;
}
