import type {
  PaseoAgentQueueItem,
  PaseoAgentQueuePromoteResult,
  PaseoAgentQueueState,
  PaseoAgentQueueWithdrawResult,
} from "@getpaseo/client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";

export interface AgentQueuePort {
  list(): Promise<PaseoAgentQueueState>;
  withdraw(messageId: string): Promise<PaseoAgentQueueWithdrawResult>;
  promote(
    messageId: string,
    activeTurnBehavior: ActiveTurnBehavior,
  ): Promise<PaseoAgentQueuePromoteResult>;
  observe(callbacks: {
    snapshot(): void;
    disconnected(): void;
    failed(): void;
    update(queue: PaseoAgentQueueState): void;
  }): () => void;
}

export interface AgentQueueSnapshot {
  status: "loading" | "stale" | "ready" | "error";
  /** The host waits for Send now or the next prompt before it sends these. */
  held: boolean;
  /** Admission order. The first row is sent next. */
  items: PaseoAgentQueueItem[];
  /** Rows with a command in flight. */
  busy: ReadonlySet<string>;
}

/**
 * One agent's queue as the host holds it. The host is the only writer: every update replaces
 * the rows, and a command changes nothing here until the host answers it.
 */
export function createAgentQueueModel(port: AgentQueuePort) {
  let state: AgentQueueSnapshot = {
    status: "loading",
    held: false,
    items: [],
    busy: new Set(),
  };
  let hasRead = false;
  let sequence = 0;
  let stop: (() => void) | undefined;
  let observationFailed = false;
  const listeners = new Set<() => void>();

  const publish = (patch: Partial<AgentQueueSnapshot>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const replace = (queue: PaseoAgentQueueState) => {
    hasRead = true;
    publish({ status: "ready", held: queue.held, items: queue.items });
  };
  const pending = () => (hasRead ? "stale" : "loading");
  const refresh = async () => {
    const request = ++sequence;
    publish({ status: pending() });
    try {
      const queue = await port.list();
      if (request === sequence) replace(queue);
    } catch {
      if (request === sequence) publish({ status: "error" });
    }
  };
  const start = () => {
    observationFailed = false;
    stop = port.observe({
      snapshot: () => {
        void refresh();
      },
      disconnected: () => {
        sequence++;
        publish({ status: pending() });
      },
      failed: () => {
        observationFailed = true;
        sequence++;
        publish({ status: "error" });
      },
      update: (queue) => {
        sequence++;
        replace(queue);
      },
    });
  };

  /** Runs one command per row at a time. Returns null when the row cannot take one. */
  const command = async <T>(messageId: string, run: () => Promise<T>): Promise<T | null> => {
    const row = state.items.find((entry) => entry.id === messageId);
    if (!row || row.state === "dispatching" || state.busy.has(messageId)) return null;
    publish({ busy: new Set(state.busy).add(messageId) });
    try {
      return await run();
    } finally {
      const busy = new Set(state.busy);
      busy.delete(messageId);
      publish({ busy });
    }
  };

  return {
    getSnapshot: () => state,
    withdraw: (messageId: string) =>
      command(messageId, async () => {
        const result = await port.withdraw(messageId);
        // The host confirmed the removal. Drop the row now so it is not pressable again
        // between this answer and the next update.
        if (result.withdrawn) {
          publish({ items: state.items.filter((entry) => entry.id !== messageId) });
        }
        return result;
      }),
    promote: (messageId: string, activeTurnBehavior: ActiveTurnBehavior) =>
      command(messageId, () => port.promote(messageId, activeTurnBehavior)),
    retry: () => {
      if (observationFailed) {
        stop?.();
        stop = undefined;
        publish({ status: pending() });
        start();
      } else {
        void refresh();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!stop) start();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          sequence++;
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

export type AgentQueueModel = ReturnType<typeof createAgentQueueModel>;
