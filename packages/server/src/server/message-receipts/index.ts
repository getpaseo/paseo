import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed"]),
  agentId: z.string(),
});
interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /**
   * Delivers the message. It awaits `beforeDispatch` immediately before the provider can receive
   * the message; a failure before that call proves nothing was submitted and leaves no receipt.
   */
  send: (
    beforeDispatch: () => Promise<void>,
    /** Call when the message was refused after `beforeDispatch` and nothing can submit it. */
    discard: () => Promise<void>,
  ) => Promise<void>;
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly directory: string) {}

  /** The identity of a send's receipt, for whoever finishes it after a restart. */
  keyFor(agentId: string, messageId: string): string {
    // Preserve the existing on-disk identity and shape across daemon upgrades.
    return digest(["send", agentId, messageId]);
  }

  send(input: SendMessageInput): Promise<void> {
    const key = this.keyFor(input.agentId, input.messageId);
    return this.inOrder(key, () => this.sendOnce(key, input));
  }

  /** Complete a pending receipt whose message was delivered outside its original `send`. */
  complete(key: string): Promise<void> {
    return this.inOrder(key, async () => {
      const existing = await readReceipt(this.fileFor(key));
      if (existing?.state !== "pending") return;
      await writeJsonFileAtomic(this.fileFor(key), { ...existing, state: "completed" });
    });
  }

  /** Remove a pending receipt whose message will never be submitted, so a retry sends it. */
  discard(key: string): Promise<void> {
    return this.inOrder(key, async () => {
      const existing = await readReceipt(this.fileFor(key));
      if (existing?.state === "pending") await rm(this.fileFor(key), { force: true });
    });
  }

  private fileFor(key: string): string {
    return path.join(this.directory, `${key}.json`);
  }

  private inOrder(key: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(operation);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const file = this.fileFor(key);
    const fingerprint = digest(input.request);
    const existing = await readReceipt(file);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
      if (existing.state === "completed") return;
      // A provider may have accepted the message before its receipt was committed.
      throw new Error("agent_request_outcome_unknown");
    }
    const receipt = { fingerprint, agentId: input.agentId };
    let pending: Promise<void> | null = null;
    await input.send(
      () => {
        pending ??= writeJsonFileAtomic(file, { ...receipt, state: "pending" });
        return pending;
      },
      async () => {
        await pending;
        await rm(file, { force: true });
      },
    );
    await writeJsonFileAtomic(file, { ...receipt, state: "completed" });
  }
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
