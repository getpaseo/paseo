// The synchronous factory reads the inbox once, before it can acknowledge admissions.
// oxlint-disable-next-line paseo/no-sync-io
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentAttachmentSchema, UploadedImageSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../../private-files.js";
import { promptSourceSchema } from "./envelope.js";

const promptSchema = z.union([
  z.string(),
  z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
      AgentAttachmentSchema,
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
});

export type PendingAgentMessage = z.output<typeof pendingMessageSchema>;
type PendingAgentMessageInput = Omit<PendingAgentMessage, "uploadedImages"> & {
  uploadedImages?: Readonly<NonNullable<PendingAgentMessage["uploadedImages"]>>;
};

export class PendingInboxStore {
  private readonly filePath: string;
  private readError: Error | undefined;

  constructor(
    directory: string,
    private readonly warn: (error: unknown, message: string) => void,
  ) {
    this.filePath = join(directory, "pending-inboxes.json");
  }

  load(): PendingAgentMessage[] {
    let content: string;
    try {
      content = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.readError = new Error("Pending agent message file could not be read", {
          cause: error,
        });
        this.warn(this.readError, "Could not load pending agent messages");
      }
      return [];
    }

    try {
      const rows = z.array(z.unknown()).parse(JSON.parse(content));
      const messages: PendingAgentMessage[] = [];
      for (const row of rows) {
        const parsed = pendingMessageSchema.safeParse(row);
        if (parsed.success) messages.push(parsed.data);
        else this.warn(parsed.error, "Skipping invalid pending agent message");
      }
      return messages;
    } catch (error) {
      this.warn(error, "Ignoring corrupt pending agent message file");
      return [];
    }
  }

  /** Replace the snapshot in one operation. Array order is admission order within each inbox. */
  save(messages: readonly PendingAgentMessageInput[]): void {
    if (this.readError) throw this.readError;
    const parsed = z.array(pendingMessageSchema).parse(messages);
    writePrivateFileAtomicSync(this.filePath, JSON.stringify(parsed));
  }

  reportWriteFailure(error: unknown): void {
    this.warn(error, "Could not update pending agent message file");
  }
}
