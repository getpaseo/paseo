import { MessageDeliveryError } from "./outcome.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed"]),
  agentId: z.string(),
  notSubmitted: z.boolean().optional(),
});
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
  send: (beforeDispatch: () => Promise<void>) => Promise<"queued" | void>;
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

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly directory: string) {}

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
      if (!(await this.isDelivered(key, digest(input.request)))) await input.admit();
    });
  }

  /** Records the delivery of an accepted message, so a client's retry reads as done. */
  complete(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, () =>
      writeJsonFileAtomic(this.file(key), { fingerprint, agentId, state: "completed" }),
    );
  }

  /** One operation per message at a time. */
  private exclusive(key: string, action: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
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
    const key = receiptKey(input);
    const fingerprint = fingerprintRequest(input.request);
    const inspect = async () => {
      const row = await readReceipt(this.file(key));
      if (row && row.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
      return row;
    };
    const first = await inspect();
    if (first?.state === "completed") return { status: "accepted" as const };
    const queued = await input.queuedFingerprint();
    if (queued !== undefined) {
      if (queued !== fingerprint) throw new Error("agent_request_key_conflict");
      return { status: "accepted" as const };
    }
    if (this.pending.has(key)) return { status: "in_flight" as const };
    const last = await inspect();
    if (last?.state === "completed") return { status: "accepted" as const };
    if (last?.notSubmitted)
      return {
        status: "rejected" as const,
        failure: {
          outcome: "not_submitted" as const,
          message: "The message did not reach the provider.",
        },
      };
    return { status: "unknown" as const };
  }

  private file(key: string): string {
    return path.join(this.directory, `${key}.json`);
  }

  private async isDelivered(key: string, fingerprint: string): Promise<boolean> {
    const existing = await readReceipt(this.file(key));
    if (!existing) return false;
    if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    if (existing.state === "completed") return true;
    if (existing.notSubmitted) return false;
    // A provider may have accepted the message before its receipt was committed.
    throw new Error("agent_request_outcome_unknown");
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const file = this.file(key);
    const fingerprint = digest(input.request);
    if (await this.isDelivered(key, fingerprint)) return;
    const receipt = { fingerprint, agentId: input.agentId };
    let pending: Promise<void> | null = null;
    let outcome: "queued" | void;
    try {
      outcome = await input.send(() => {
        pending ??= writeJsonFileAtomic(file, { ...receipt, state: "pending" });
        return pending;
      });
    } catch (error) {
      if (
        pending ||
        !(error instanceof MessageDeliveryError) ||
        error.deliveryOutcome !== "not_submitted"
      )
        throw error;
      await writeJsonFileAtomic(file, { ...receipt, state: "pending", notSubmitted: true });
      throw new MessageDeliveryError({ outcome: "not_submitted", cause: error });
    }
    if (outcome !== "queued") {
      await writeJsonFileAtomic(file, { ...receipt, state: "completed" });
    }
  }
}

// Preserve the existing on-disk identity and shape across daemon upgrades.
function receiptKey(input: { agentId: string; messageId: string }): string {
  return digest(["send", input.agentId, input.messageId]);
}

async function readReceipt(file: string): Promise<z.infer<typeof ReceiptSchema> | null> {
  try {
    return ReceiptSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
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
