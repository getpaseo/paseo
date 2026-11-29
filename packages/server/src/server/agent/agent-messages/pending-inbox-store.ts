// The synchronous factory reads the inbox once, before it can acknowledge admissions.
// oxlint-disable-next-line paseo/no-sync-io
import { readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { AgentAttachmentSchema, UploadedImageSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../../private-files.js";
import { promptSourceSchema } from "./envelope.js";

const MiB = 1024 * 1024;

export interface PendingInboxLimits {
  /** One serialized row: prompt text, inline images, attachments and metadata. */
  messageBytes: number;
  rowsPerRecipient: number;
  /** Across every recipient. */
  rows: number;
  /** Serialized rows across every recipient. */
  snapshotBytes: number;
  /**
   * A file above this size is not read. It leaves room above `snapshotBytes` for the dispatch and
   * hold state that rows gain after admission.
   */
  fileBytes: number;
}

export const PENDING_INBOX_LIMITS: PendingInboxLimits = {
  messageBytes: 32 * MiB,
  rowsPerRecipient: 200,
  rows: 1000,
  snapshotBytes: 64 * MiB,
  fileBytes: 72 * MiB,
};

/** Quarantined rows kept for inspection. The oldest go first. */
const QUARANTINE_ROWS = 200;

const promptSchema = z.union([
  z.string(),
  z.array(
    z.union([
      // Attachments first: the plain text block would match a text attachment and strip its fields.
      AgentAttachmentSchema,
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
    ]),
  ),
]);

const pendingMessageSchema = z.object({
  recipientId: z.string().min(1),
  messageId: z.string(),
  prompt: promptSchema,
  uploadedImages: z.array(UploadedImageSchema).optional(),
  source: promptSourceSchema.optional(),
  activeTurnBehavior: z.enum(["queue", "steer", "interrupt"]).default("queue"),
  sessionMode: z.string().optional(),
  unarchive: z.boolean().optional(),
  clearPendingPermissions: z.boolean().optional(),
  held: z.boolean().default(false),
  releasedAfterStop: z.literal(true).optional(),
  admittedAt: z.iso.datetime(),
  /** "dispatching": handed to a provider, and not known to have been refused. Absent: queued. */
  status: z.enum(["queued", "dispatching"]).optional(),
  dispatchId: z.string().optional(),
  dispatchedAt: z.iso.datetime().optional(),
  /** The request receipt a delivery of this row completes. */
  receiptKey: z.string().optional(),
  /** A producer's identity for what this row reports. A pending key is not admitted twice. */
  dedupeKeys: z.array(z.string()).optional(),
});

export type PendingAgentMessage = z.output<typeof pendingMessageSchema>;
export type PendingAgentMessageInput = Omit<PendingAgentMessage, "uploadedImages"> & {
  uploadedImages?: Readonly<NonNullable<PendingAgentMessage["uploadedImages"]>>;
};

export class PendingInboxBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PendingInboxBudgetError";
  }
}

export function pendingMessageBytes(message: PendingAgentMessageInput): number {
  return Buffer.byteLength(JSON.stringify(message));
}

export class PendingInboxStore {
  private readonly filePath: string;
  private readonly quarantinePath: string;
  private readError: Error | undefined;
  /** The snapshot this instance set aside and has not yet superseded. */
  private ownStalePath: string | undefined;
  readonly limits: PendingInboxLimits;

  constructor(
    private readonly directory: string,
    private readonly warn: (error: unknown, message: string) => void,
    limits: Partial<PendingInboxLimits> = {},
  ) {
    this.filePath = join(directory, "pending-inboxes.json");
    this.quarantinePath = join(directory, "pending-inboxes.quarantine.json");
    this.limits = { ...PENDING_INBOX_LIMITS, ...limits };
  }

  load(): PendingAgentMessage[] {
    const stale = this.staleSnapshots();
    if (stale.length) {
      this.warn(
        new Error(`Messages were not replayed; inspect ${stale.join(", ")}`),
        "A pending agent message snapshot was set aside after a failed Stop write",
      );
    }
    const content = this.read(this.filePath);
    if (content === undefined) return [];

    let rows: unknown[];
    try {
      rows = z.array(z.unknown()).parse(JSON.parse(content));
    } catch (error) {
      this.reject(error, "Ignoring corrupt pending agent message file");
      return [];
    }
    const messages: PendingAgentMessage[] = [];
    const perRecipient = new Map<string, number>();
    let bytes = 0;
    for (const row of rows) {
      const parsed = pendingMessageSchema.safeParse(row);
      if (!parsed.success) {
        this.warn(parsed.error, "Skipping invalid pending agent message");
        continue;
      }
      const size = pendingMessageBytes(parsed.data);
      const count = perRecipient.get(parsed.data.recipientId) ?? 0;
      // Dispatch and hold state may take a row admitted at the limit slightly past it.
      if (
        size > this.limits.messageBytes + 1024 ||
        count >= this.limits.rowsPerRecipient ||
        messages.length >= this.limits.rows ||
        bytes + size > this.limits.fileBytes
      ) {
        this.warn(
          new PendingInboxBudgetError(`Message ${parsed.data.messageId} exceeds the inbox budget`),
          "Skipping over-budget pending agent message",
        );
        continue;
      }
      perRecipient.set(parsed.data.recipientId, count + 1);
      bytes += size;
      messages.push(parsed.data);
    }
    return messages;
  }

  /** Throws when adding `message` to `pending` would pass a budget. */
  assertAdmissible(
    message: PendingAgentMessageInput,
    pending: ReadonlyArray<{ recipientId: string; bytes: number }>,
  ): number {
    const size = pendingMessageBytes(message);
    const { limits } = this;
    if (size > limits.messageBytes) {
      throw new PendingInboxBudgetError(
        `Agent message is too large to queue: ${size} bytes, limit ${limits.messageBytes}`,
      );
    }
    const own = pending.filter((entry) => entry.recipientId === message.recipientId).length;
    if (own >= limits.rowsPerRecipient) {
      throw new PendingInboxBudgetError(
        `Agent ${message.recipientId} already has ${own} pending messages`,
      );
    }
    if (pending.length >= limits.rows) {
      throw new PendingInboxBudgetError(`The daemon already holds ${pending.length} messages`);
    }
    const total = pending.reduce((sum, entry) => sum + entry.bytes, size);
    if (total > limits.snapshotBytes) {
      throw new PendingInboxBudgetError(
        `Pending agent messages would take ${total} bytes, limit ${limits.snapshotBytes}`,
      );
    }
    return size;
  }

  /** Replace the snapshot in one operation. Array order is admission order within each inbox. */
  save(messages: readonly PendingAgentMessageInput[]): void {
    if (this.readError) throw this.readError;
    const parsed = z.array(pendingMessageSchema).parse(messages);
    writePrivateFileAtomicSync(this.filePath, JSON.stringify(parsed));
    if (this.ownStalePath) {
      // The new snapshot supersedes the one a failed write set aside. Earlier runs' files stay.
      const superseded = this.ownStalePath;
      this.ownStalePath = undefined;
      rmSync(superseded, { force: true });
    }
  }

  /**
   * Keep the snapshot on disk from replaying, for a change that could not be written to it. The
   * rename needs no free space. Returns false when the snapshot could still replay.
   */
  setAsideSnapshot(): boolean {
    try {
      const stalePath = this.unusedAsidePath("stale");
      renameSync(this.filePath, stalePath);
      this.ownStalePath = stalePath;
      return true;
    } catch (error) {
      // No snapshot on disk: nothing can replay.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      this.warn(error, "Could not set aside the pending agent message file");
      return false;
    }
  }

  /** Rows that will not replay, kept for inspection. */
  loadQuarantine(): PendingAgentMessage[] {
    const content = this.read(this.quarantinePath);
    if (content === undefined) return [];
    try {
      return z
        .array(z.unknown())
        .parse(JSON.parse(content))
        .flatMap((row) => pendingMessageSchema.safeParse(row).data ?? []);
    } catch (error) {
      this.warn(error, "Ignoring corrupt quarantined agent message file");
      return [];
    }
  }

  quarantine(messages: readonly PendingAgentMessageInput[]): void {
    let rows: PendingAgentMessageInput[] = [...this.loadQuarantine()];
    const added = new Set(messages.map((message) => message.messageId));
    rows = [...rows.filter((row) => !added.has(row.messageId)), ...messages];
    rows = rows.slice(-QUARANTINE_ROWS);
    const sizes = rows.map(pendingMessageBytes);
    // An array adds its brackets and one comma between rows.
    let bytes = sizes.reduce((sum, size) => sum + size + 1, 1);
    let oldest = 0;
    while (oldest < rows.length - 1 && bytes > this.limits.fileBytes) {
      bytes -= sizes[oldest++]! + 1;
    }
    writePrivateFileAtomicSync(this.quarantinePath, JSON.stringify(rows.slice(oldest)));
  }

  reportWriteFailure(error: unknown): void {
    this.warn(error, "Could not update pending agent message file");
  }

  report(error: unknown, message: string): void {
    this.warn(error, message);
  }

  private staleSnapshots(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.startsWith("pending-inboxes.stale.") && name.endsWith(".json"))
      .sort()
      .map((name) => join(this.directory, name));
  }

  /** A timestamped name that no earlier set-aside file holds, so none is overwritten. */
  private unusedAsidePath(kind: "stale" | "rejected"): string {
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const base = join(this.directory, `pending-inboxes.${kind}.${stamp}`);
    let path = `${base}.json`;
    for (let copy = 1; this.fileSize(path) !== undefined; copy++) path = `${base}-${copy}.json`;
    return path;
  }

  private fileSize(path: string): number | undefined {
    try {
      return statSync(path).size;
    } catch {
      return undefined;
    }
  }

  /** Bounded read. Undefined when there is nothing usable. */
  private read(path: string): string | undefined {
    try {
      const { size } = statSync(path);
      if (size <= this.limits.fileBytes) return readFileSync(path, "utf8");
      const error = new PendingInboxBudgetError(
        `${path} is ${size} bytes, limit ${this.limits.fileBytes}`,
      );
      if (path === this.filePath) this.reject(error, "Ignoring oversized pending message file");
      else this.warn(error, "Ignoring oversized pending agent message file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      const failure = new Error("Pending agent message file could not be read", { cause: error });
      // An unread snapshot must not be overwritten.
      if (path === this.filePath) this.readError = failure;
      this.warn(failure, "Could not load pending agent messages");
    }
    return undefined;
  }

  /** Move an unusable snapshot out of the way, so the next save cannot destroy it. */
  private reject(error: unknown, message: string): void {
    this.warn(error, message);
    try {
      renameSync(this.filePath, this.unusedAsidePath("rejected"));
    } catch (renameError) {
      this.readError = new Error("Unusable pending agent message file could not be moved", {
        cause: renameError,
      });
      this.warn(this.readError, "Could not move the unusable pending agent message file");
    }
  }
}
