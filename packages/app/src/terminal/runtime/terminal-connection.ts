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

/** The host sends this text and no code. */
const TERMINAL_NOT_FOUND = "Terminal not found";

export function updateTerminalConnection(
  current: TerminalConnection,
  event: TerminalConnectionEvent,
): TerminalConnection {
  if (event.type === "disconnected") return { status: "reconnecting" };

  const { terminalId, isAttaching, exited, error } = event.stream;
  const hostWasAway = current.status === "reconnecting" || current.status === "gone";
  if (exited) return { status: "gone" };
  if (error !== null) {
    if (hostWasAway && error === TERMINAL_NOT_FOUND) return { status: "gone" };
    return { status: "failed", error };
  }
  if (terminalId !== null && !isAttaching) return { status: "live" };
  // Neither letting go of a stream nor starting one brings the terminal back.
  if (hostWasAway) return current;
  return { status: isAttaching ? "attaching" : "idle" };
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
