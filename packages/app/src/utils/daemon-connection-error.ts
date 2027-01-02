import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";

/** The request failed because its connection dropped, so the host may still have handled it. */
export function isDaemonConnectionLostError(error: unknown): boolean {
  return error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST";
}

/** The request may already have reached the host even though no reply arrived. */
export function isAmbiguousDeliveryError(error: unknown): boolean {
  if (error instanceof DaemonConnectionError && error.outcome === "unknown") {
    return true;
  }
  return error instanceof Error && error.message === "agent_request_outcome_unknown";
}

/** A connection error raised before the request frame reached the host. */
export function isPreSendConnectionError(error: unknown): boolean {
  return error instanceof DaemonConnectionError && error.outcome !== "unknown";
}
