import { deliveryFailureOutcome, MessageDeliveryError } from "./outcome.js";
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { DaemonDatabase } from "../database/index.js";
import { ReceiptLifecycle } from "../receipt-lifecycle.js";
import { importLegacyReceipts } from "./legacy-import.js";
import { MessageReceiptsTable } from "./receipts-table.js";

export { messageReceiptsSchema } from "./receipts-table.js";

const PRUNE_BATCH_SIZE = 5000;

interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /**
   * Delivers the message. It awaits `beforeDispatch` immediately before the provider can receive
   * the message; a failure before that call proves nothing was submitted and leaves no receipt.
   * Returning `"queued"` hands delivery ownership to the queue, so no completed receipt is written
   * until `complete` is called on dispatch.
   */
  send: (
    beforeDispatch: () => Promise<void>,
    onProviderAccepted: () => void,
  ) => Promise<"queued" | void>;
}

interface AcceptMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Saves the message with its new owner. */
  admit: () => Promise<void>;
}

/** The identity `send` and `accept` compare a retried request against. */
export function fingerprintRequest(request: unknown): string {
  return digest(request);
}

export interface LegacyAgentCreation {
  fingerprint: string;
  agentId: string;
  /** `pending` when the daemon stopped before it knew whether the agent was created. */
  state: "pending" | "completed";
}

export interface MessageReceiptsOptions {
  database: DaemonDatabase;
  /** The JSON receipts of daemons from before `paseo.db`, imported once. */
  legacyDirectory: string;
  logger: Logger;
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly logger: Logger;
  private readonly table: MessageReceiptsTable;
  private readonly lifecycle: ReceiptLifecycle;

  constructor(options: MessageReceiptsOptions) {
    const { database, legacyDirectory } = options;
    const table = new MessageReceiptsTable(database);
    const logger = options.logger.child({ module: "message-receipts" });
    this.logger = logger;
    this.table = table;
    this.lifecycle = new ReceiptLifecycle({
      meta: table,
      legacyDirectory,
      logger,
      pruneBatchSize: PRUNE_BATCH_SIZE,
      prune: (beforeMs, limit) => table.pruneCompleted(beforeMs, limit),
      importLegacy: (cutoffMs, signal) =>
        importLegacyReceipts({ directory: legacyDirectory, table, cutoffMs, signal, logger }),
    });
  }

  /** Imports older receipts now instead of on the first message. */
  initialize(): Promise<void> {
    return this.lifecycle.ready();
  }

  /** Stops pruning. Call before closing the database. */
  close(): void {
    this.lifecycle.close();
  }

  // COMPAT(agentRequestReceipts): added in v0.8.0, remove after 2027-03-11 once old creation receipts can expire.
  /** The receipt of an agent created under `idempotencyKey` before creation had its own store. */
  async findLegacyAgentCreation(idempotencyKey: string): Promise<LegacyAgentCreation | null> {
    await this.lifecycle.ready();
    return this.table.get(digest(["create", idempotencyKey]));
  }

  send(input: SendMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, () => this.sendOnce(key, input));
  }

  /**
   * Hands a message to an owner that delivers it later. A delivered message is not handed over
   * again, and no receipt is written until that owner calls `complete`.
   */
  accept(input: AcceptMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      if (!this.isDelivered(key, digest(input.request))) await input.admit();
    });
  }

  /** Records the delivery of an accepted message, so a client's retry reads as done. */
  complete(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, async () =>
      this.table.save(key, { fingerprint, agentId, state: "completed" }),
    );
  }

  /** One operation per message at a time. */
  private exclusive(key: string, action: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => this.lifecycle.ready())
      .then(action);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  async getStatus(input: {
    agentId: string;
    messageId: string;
    request: unknown;
    queuedFingerprint: () => Promise<string | undefined>;
  }) {
    await this.lifecycle.ready();
    const key = receiptKey(input);
    const fingerprint = fingerprintRequest(input.request);
    const inspect = () => {
      const row = this.table.get(key);
      if (row && row.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
      return row;
    };
    const first = inspect();
    if (first?.state === "completed") return { status: "accepted" as const };
    const queued = await input.queuedFingerprint();
    if (queued !== undefined) {
      if (queued !== fingerprint) throw new Error("agent_request_key_conflict");
      return { status: "accepted" as const, deliveryStatus: "queued" as const };
    }
    if (this.pending.has(key)) return { status: "in_flight" as const };
    const last = inspect();
    if (last?.state === "completed") return { status: "accepted" as const };
    const failure = last ? undefined : this.table.failure(key);
    if (failure && failure.fingerprint !== fingerprint)
      throw new Error("agent_request_key_conflict");
    if (failure)
      return {
        status: "rejected" as const,
        failure: {
          outcome: failure.outcome,
          message: "The message did not reach the provider.",
        },
      };
    return { status: "unknown" as const };
  }

  private isDelivered(key: string, fingerprint: string): boolean {
    const existing = this.table.get(key);
    if (!existing) {
      const failure = this.table.failure(key);
      if (failure && failure.fingerprint !== fingerprint)
        throw new Error("agent_request_key_conflict");
      return false;
    }
    if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    if (existing.state === "completed") return true;
    // A provider may have accepted the message before its receipt was committed.
    throw new Error("agent_request_outcome_unknown");
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const fingerprint = digest(input.request);
    if (this.isDelivered(key, fingerprint)) return;
    const receipt = { fingerprint, agentId: input.agentId };
    let dispatched = false;
    let accepted = false;
    let refused = false;
    // The original key stays with this dispatch even if the prompt is quoted or rewritten.
    // The RPC can stop waiting before the native reply arrives.
    const onProviderAccepted = () => {
      if (!dispatched || accepted || refused) return;
      accepted = true;
      try {
        this.table.confirmPending(key, fingerprint);
      } catch (error) {
        this.logger.error(
          { err: error, agentId: input.agentId },
          "Could not record provider acceptance",
        );
      }
    };
    let outcome: "queued" | void;
    try {
      outcome = await input.send(async () => {
        this.table.save(key, { ...receipt, state: "pending" });
        dispatched = true;
      }, onProviderAccepted);
    } catch (error) {
      const failure = deliveryFailureOutcome(error);
      if (!accepted && failure !== "unknown") {
        refused = true;
        this.table.fail(key, fingerprint, failure);
      }
      if (accepted) throw new MessageDeliveryError({ outcome: "unknown", cause: error });
      throw error;
    }
    if (outcome !== "queued") this.table.save(key, { ...receipt, state: "completed" });
  }
}

// Preserve the existing on-disk identity and shape across daemon upgrades.
function receiptKey(input: { agentId: string; messageId: string }): string {
  return digest(["send", input.agentId, input.messageId]);
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, candidate: unknown) => {
        if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
          return Object.fromEntries(
            Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b)),
          );
        }
        return candidate;
      }),
    )
    .digest("hex");
}
