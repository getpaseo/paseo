import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";

/** The request failed because its connection dropped, so the host may still have handled it. */
export function isDaemonConnectionLostError(error: unknown): boolean {
  return error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST";
}
