import type { Logger } from "pino";

/** How many provider histories import at once. Each may start a short-lived provider process. */
const DEFAULT_CONCURRENCY = 2;

export interface StoredHistoryBackfillStatus {
  /** Agents queued or importing. */
  pending: number;
  /** Agents whose history could not be read: their provider is gone or failed to replay. */
  failed: number;
}

/**
 * Brings the history of agents that predate the timeline store into it, so every session can
 * be read and searched from Paseo's own store. Imports newest first, a few at a time, each in
 * its agent's lifecycle lane (`AgentManager.importStoredHistory`). An agent is attempted once
 * per daemon run: a failure is a provider that cannot replay, which retrying would not change,
 * and an agent that never had a provider session has nothing to import.
 */
export class StoredHistoryBackfill {
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private readonly failures = new Map<string, string>();
  /** Agents that never had a provider session: nothing to import, nothing to retry. */
  private readonly empty = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private running = 0;
  private stopped = false;

  constructor(
    private readonly deps: {
      importStoredHistory(agentId: string): Promise<"imported" | "present" | "none">;
      logger: Logger;
      concurrency?: number;
    },
  ) {}

  /** Queues agents in the given order, skipping ones queued, importing, settled, or failed. */
  request(agentIds: Iterable<string>): void {
    if (this.stopped) return;
    for (const agentId of agentIds) {
      if (this.queued.has(agentId) || this.failures.has(agentId) || this.empty.has(agentId)) {
        continue;
      }
      this.queued.add(agentId);
      this.queue.push(agentId);
    }
    this.pump();
  }

  /** Whether the agent is queued or importing. */
  isPending(agentId: string): boolean {
    return this.queued.has(agentId);
  }

  /** Why the agent's history could not be imported, or null. */
  failure(agentId: string): string | null {
    return this.failures.get(agentId) ?? null;
  }

  status(): StoredHistoryBackfillStatus {
    return { pending: this.queued.size, failed: this.failures.size };
  }

  /** Called after each agent settles, imported or failed. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stops starting imports. Imports already running finish in their lanes. */
  stop(): void {
    this.stopped = true;
    for (const agentId of this.queue.splice(0)) this.queued.delete(agentId);
  }

  private pump(): void {
    const concurrency = this.deps.concurrency ?? DEFAULT_CONCURRENCY;
    while (!this.stopped && this.running < concurrency && this.queue.length > 0) {
      const agentId = this.queue.shift()!;
      this.running += 1;
      void this.importOne(agentId);
    }
  }

  private async importOne(agentId: string): Promise<void> {
    try {
      if ((await this.deps.importStoredHistory(agentId)) === "none") this.empty.add(agentId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.failures.set(agentId, reason);
      this.deps.logger.warn({ err: error, agentId }, "Failed to import a stored agent history");
    } finally {
      this.queued.delete(agentId);
      this.running -= 1;
      for (const listener of this.listeners) listener();
      this.pump();
    }
  }
}
