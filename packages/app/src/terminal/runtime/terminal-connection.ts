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

/** Phases of a pending creation that still mount the live terminal view. */
export type TerminalPendingPhase = "waiting" | "creating";

export type TerminalInputDisposition = "send" | "queue" | "drop";

export type TerminalConnectionEvent =
  | { type: "reset" }
  | { type: "disconnected" }
  | { type: "stream"; stream: TerminalStreamControllerStatus };

export const INITIAL_TERMINAL_CONNECTION: TerminalConnection = { status: "idle" };
export const MAX_PENDING_TERMINAL_INPUT_QUEUE = 512;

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
  /** `send` when live + client-ready; `queue` while starting/attaching online; `drop` otherwise. */
  inputMode: TerminalInputDisposition;
  error: string | null;
}

function view(
  inputMode: TerminalInputDisposition,
  options?: { isReconnecting?: boolean; isAttaching?: boolean; error?: string | null },
): TerminalConnectionView {
  return {
    isReconnecting: options?.isReconnecting ?? false,
    isAttaching: options?.isAttaching ?? false,
    acceptsInput: inputMode !== "drop",
    inputMode,
    error: options?.error ?? null,
  };
}

export function resolveTerminalConnectionView(input: {
  connection: TerminalConnection;
  isConnected: boolean;
  isConnectionRefused?: boolean;
  hasClient?: boolean;
  pendingPhase?: TerminalPendingPhase | null;
}): TerminalConnectionView {
  const {
    connection,
    isConnected,
    isConnectionRefused = false,
    hasClient = true,
    pendingPhase = null,
  } = input;
  if (pendingPhase === "waiting" || pendingPhase === "creating") {
    return isConnected
      ? view("queue", { isAttaching: true })
      : view("drop", { isReconnecting: !isConnectionRefused });
  }
  // The connection's own state follows a render behind the host's.
  if (!isConnected || connection.status === "reconnecting") {
    return view("drop", { isReconnecting: !isConnectionRefused });
  }
  if (connection.status === "gone") return view("drop");
  if (connection.status === "failed") return view("drop", { error: connection.error });
  if (connection.status === "live") return view(hasClient ? "send" : "queue");
  return view("queue", { isAttaching: connection.status === "attaching" });
}

export interface TerminalConnectionHostSnapshot {
  streamKey: string;
  isConnected: boolean;
  isConnectionRefused?: boolean;
  hasClient?: boolean;
  pendingPhase?: TerminalPendingPhase | null;
}

/** Multiline commits (e.g. Android keyboard clipboard paste) cannot queue before bracketed paste is known. */
export function isQueueableTerminalData(data: string): boolean {
  return data.length <= 1 || (!data.includes("\r") && !data.includes("\n"));
}

/** Owns connection transitions together with early-typing queueing, FIFO flushing, and disposal. */
export class TerminalConnectionSession<T> {
  private connection: TerminalConnection = INITIAL_TERMINAL_CONNECTION;
  private host: Omit<TerminalConnectionHostSnapshot, "streamKey"> & { streamKey: string | null } = {
    streamKey: null,
    isConnected: false,
    isConnectionRefused: false,
    hasClient: false,
    pendingPhase: null,
  };
  private queue: T[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly deliver: (entry: T) => void;
  private readonly canQueue?: (entry: T) => boolean;
  private readonly maxQueueEntries: number;

  constructor(options: {
    deliver: (entry: T) => void;
    canQueue?: (entry: T) => boolean;
    maxQueueEntries?: number;
  }) {
    this.deliver = options.deliver;
    this.canQueue = options.canQueue;
    this.maxQueueEntries = options.maxQueueEntries ?? MAX_PENDING_TERMINAL_INPUT_QUEUE;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getConnection = (): TerminalConnection => this.connection;

  getView(host?: Omit<TerminalConnectionHostSnapshot, "streamKey">): TerminalConnectionView {
    return resolveTerminalConnectionView({
      connection: this.connection,
      isConnected: host?.isConnected ?? this.host.isConnected,
      isConnectionRefused: host?.isConnectionRefused ?? this.host.isConnectionRefused,
      hasClient: host?.hasClient ?? this.host.hasClient,
      pendingPhase: host !== undefined ? (host.pendingPhase ?? null) : this.host.pendingPhase,
    });
  }

  sync(next: TerminalConnectionHostSnapshot): void {
    let changed = false;
    if (this.host.streamKey !== null && this.host.streamKey !== next.streamKey) {
      this.queue = [];
      if (this.connection !== INITIAL_TERMINAL_CONNECTION) {
        this.connection = INITIAL_TERMINAL_CONNECTION;
        changed = true;
      }
    }
    this.host = {
      streamKey: next.streamKey,
      isConnected: next.isConnected,
      isConnectionRefused: next.isConnectionRefused ?? false,
      hasClient: next.hasClient ?? true,
      pendingPhase: next.pendingPhase ?? null,
    };
    this.reconcileQueue();
    if (changed) this.notify();
  }

  dispatch(event: TerminalConnectionEvent): void {
    const next = updateTerminalConnection(this.connection, event);
    const changed = next !== this.connection;
    this.connection = next;
    this.reconcileQueue();
    if (changed) this.notify();
  }

  submit(entry: T): "sent" | "queued" | "dropped" {
    const { inputMode } = this.getView();
    if (inputMode === "drop") return "dropped";
    if (inputMode === "queue") {
      if ((this.canQueue && !this.canQueue(entry)) || this.queue.length >= this.maxQueueEntries) {
        return "dropped";
      }
      this.queue.push(entry);
      return "queued";
    }
    this.flush();
    this.deliver(entry);
    return "sent";
  }

  dispose(): void {
    this.queue = [];
    this.listeners.clear();
  }

  private reconcileQueue(): void {
    const { inputMode } = this.getView();
    if (inputMode === "drop") this.queue = [];
    else if (inputMode === "send") this.flush();
  }

  private flush(): void {
    if (this.queue.length === 0) return;
    const entries = this.queue;
    this.queue = [];
    for (const entry of entries) this.deliver(entry);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
