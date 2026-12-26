import type { TerminalStreamControllerStatus } from "./terminal-stream-controller";

/**
 * How a terminal on screen stands with its program on the host.
 * - `idle`: no stream, such as for a hidden pane.
 * - `attaching`: a first attach, with nothing on screen yet.
 * - `reconnecting`: the host dropped, and no attach has settled since.
 * - `gone`: it ended while the host was away. Its tab closes once the host lists its terminals.
 */
export type TerminalConnection =
  | { status: "idle" | "attaching" | "live" | "reconnecting" | "gone" }
  | { status: "failed"; error: string };

export type TerminalConnectionEvent =
  | { type: "disconnected" }
  | { type: "stream"; stream: TerminalStreamControllerStatus };

export const INITIAL_TERMINAL_CONNECTION: TerminalConnection = { status: "idle" };

export function updateTerminalConnection(
  current: TerminalConnection,
  event: TerminalConnectionEvent,
): TerminalConnection {
  if (event.type === "disconnected") return { status: "reconnecting" };

  const hostWasAway = current.status === "reconnecting" || current.status === "gone";
  switch (event.stream.status) {
    case "exited":
      return { status: "gone" };
    case "missing":
      return hostWasAway ? { status: "gone" } : { status: "failed", error: event.stream.error };
    case "failed":
      return { status: "failed", error: event.stream.error };
    case "attached":
      return { status: "live" };
    case "attaching":
    case "idle":
      // Neither letting go of a stream nor starting one brings the terminal back.
      return hostWasAway ? current : { status: event.stream.status };
  }
}

export interface TerminalConnectionView {
  isReconnecting: boolean;
  isAttaching: boolean;
  /** Typing is dropped without this. The host would run a queued command out of context. */
  acceptsInput: boolean;
  error: string | null;
}

export function resolveTerminalConnectionView(input: {
  connection: TerminalConnection;
  isConnected: boolean;
  isConnectionRefused?: boolean;
}): TerminalConnectionView {
  const { connection, isConnected, isConnectionRefused = false } = input;
  // The connection's own state follows a render behind the host's.
  const isDisconnected = !isConnected || connection.status === "reconnecting";
  const isReconnecting = isDisconnected && !isConnectionRefused;
  return {
    isReconnecting,
    isAttaching: !isDisconnected && connection.status === "attaching",
    acceptsInput: !isDisconnected && connection.status !== "gone" && connection.status !== "failed",
    error: !isDisconnected && connection.status === "failed" ? connection.error : null,
  };
}
