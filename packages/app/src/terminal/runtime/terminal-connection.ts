import type { TerminalStreamControllerStatus } from "./terminal-stream-controller";

/**
 * How a terminal on screen stands with its program on the host.
 * - `idle`: no stream, such as for a hidden pane or a pending creation.
 * - `attaching`: a first attach, with nothing on screen yet.
 * - `reconnecting`: the host dropped, and no attach has settled since.
 * - `gone`: it ended while the host was away. Its tab closes once the host lists its terminals.
 */
export type TerminalConnection =
  | { status: "idle" | "attaching" | "live" | "reconnecting" | "gone" }
  | { status: "failed"; error: string };

export type TerminalPendingPhase = "waiting" | "creating" | "failed";

export type TerminalInputDisposition = "send" | "queue" | "drop";

export type TerminalConnectionEvent =
  | { type: "reset" }
  | { type: "disconnected" }
  | { type: "stream"; stream: TerminalStreamControllerStatus };

export const INITIAL_TERMINAL_CONNECTION: TerminalConnection = { status: "idle" };
export const MAX_PENDING_TERMINAL_INPUT_QUEUE = 512;

export class TerminalInputQueue<T> {
  private entries: T[] = [];

  constructor(private readonly maxEntries = MAX_PENDING_TERMINAL_INPUT_QUEUE) {}

  get size(): number {
    return this.entries.length;
  }

  enqueue(entry: T): boolean {
    if (this.entries.length >= this.maxEntries) {
      return false;
    }
    this.entries.push(entry);
    return true;
  }

  drain(): T[] {
    if (this.entries.length === 0) {
      return [];
    }
    const next = this.entries;
    this.entries = [];
    return next;
  }

  clear(): void {
    this.entries = [];
  }
}

export function updateTerminalConnection(
  current: TerminalConnection,
  event: TerminalConnectionEvent,
): TerminalConnection {
  if (event.type === "reset") return INITIAL_TERMINAL_CONNECTION;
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
  /** True when the terminal accepts typing (`send` or `queue`). False when `drop`. */
  acceptsInput: boolean;
  /**
   * - `send`: stream is live; forward keystrokes immediately.
   * - `queue`: terminal is starting or performing its initial attach online; queue up to 512 entries.
   * - `drop`: host is disconnected/reconnecting, or terminal failed/gone; drop keystrokes.
   */
  inputMode: TerminalInputDisposition;
  error: string | null;
}

export function resolveTerminalConnectionView(input: {
  connection: TerminalConnection;
  isConnected: boolean;
  isConnectionRefused?: boolean;
  pendingPhase?: TerminalPendingPhase | null;
}): TerminalConnectionView {
  const { connection, isConnected, isConnectionRefused = false, pendingPhase = null } = input;
  if (pendingPhase === "failed") {
    return {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    };
  }
  if (pendingPhase === "waiting" || pendingPhase === "creating") {
    if (!isConnected) {
      return {
        isReconnecting: !isConnectionRefused,
        isAttaching: false,
        acceptsInput: false,
        inputMode: "drop",
        error: null,
      };
    }
    return {
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
      error: null,
    };
  }
  // The connection's own state follows a render behind the host's.
  const isDisconnected = !isConnected || connection.status === "reconnecting";
  const isReconnecting = isDisconnected && !isConnectionRefused;
  if (isDisconnected) {
    return {
      isReconnecting,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    };
  }
  if (connection.status === "gone") {
    return {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    };
  }
  if (connection.status === "failed") {
    return {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: connection.error,
    };
  }
  if (connection.status === "live") {
    return {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: true,
      inputMode: "send",
      error: null,
    };
  }
  return {
    isReconnecting: false,
    isAttaching: connection.status === "attaching",
    acceptsInput: true,
    inputMode: "queue",
    error: null,
  };
}
