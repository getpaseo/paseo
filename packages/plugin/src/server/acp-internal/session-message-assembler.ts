export type AcpSessionMessageDirection = "outgoing" | "incoming" | "unknown";

export interface AcpSessionMessageUpsertInput {
  sessionUpdate: "session_message";
  messageId: string;
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  content?: readonly unknown[] | null;
}

export interface AcpSessionMessageChunkInput {
  sessionUpdate: "session_message_chunk";
  messageId: string;
  content: unknown;
}

export type AcpSessionMessageInput = AcpSessionMessageUpsertInput | AcpSessionMessageChunkInput;

export interface AcpAssembledMessage {
  targetSessionId: string;
  messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  /** The text its next row adds: the whole message at first, then only what is new. */
  text: string;
  direction: AcpSessionMessageDirection;
}

interface MessageRecord {
  senderSessionId: string | null;
  recipientSessionId: string | null;
  text: string;
  /** What the message's rows already say; null before its first row. */
  shown: string | null;
  /** Locked by the first row, so a later header never retypes the message. */
  direction: AcpSessionMessageDirection | null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inferSessionMessageDirection(
  targetSessionId: string,
  senderSessionId: string | null | undefined,
  recipientSessionId: string | null | undefined,
): AcpSessionMessageDirection {
  // Matches Zed acp_thread.rs:413-425.
  if (senderSessionId === targetSessionId) return "outgoing";
  if (recipientSessionId === targetSessionId) return "incoming";
  if (senderSessionId != null) return "incoming";
  if (recipientSessionId != null) return "outgoing";
  return "unknown";
}

export function contentBlockToText(block: unknown): string {
  if (!isObjectRecord(block)) return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "resource_link":
      if (typeof block.title === "string") return block.title;
      if (typeof block.uri === "string") return block.uri;
      return "";
    case "resource": {
      const resource = isObjectRecord(block.resource) ? block.resource : null;
      if (!resource) return "";
      if (typeof resource.text === "string") return resource.text;
      const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
      return `[resource:${mimeType}]`;
    }
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}

/**
 * Assembles ACP v1 `session_message` upserts and `session_message_chunk` streams
 * per `(sessionId, messageId)`. A message keeps its record for as long as the
 * session lives: ACP never says a message has ended, so later text is only ever
 * added and interleaved messages stay whole.
 */
export class AcpSessionMessageAssembler {
  private readonly sessions = new Map<string, Map<string, MessageRecord>>();
  /** The messages a flush has to look at, so it does not revisit the whole history. */
  private readonly unflushed = new Map<string, Set<string>>();

  /**
   * Folds one update into its message. Returns true when it should be shown now:
   * a whole `session_message`, or more of the session's own reply, whose rows
   * merge. Other chunks wait for a flush, so a stream of them is one row.
   */
  apply(targetSessionId: string, update: AcpSessionMessageInput): boolean {
    const record = this.recordFor(targetSessionId, update.messageId);
    this.unflushedIn(targetSessionId).add(update.messageId);
    if (update.sessionUpdate === "session_message_chunk") {
      record.text += contentBlockToText(update.content);
      return record.direction === "outgoing";
    }
    if (update.senderSessionId !== undefined) {
      record.senderSessionId = update.senderSessionId;
    }
    if (update.recipientSessionId !== undefined) {
      record.recipientSessionId = update.recipientSessionId;
    }
    if (update.content !== undefined) {
      record.text = (update.content ?? []).map(contentBlockToText).join("");
    }
    return true;
  }

  flushMessage(targetSessionId: string, messageId: string): AcpAssembledMessage[] {
    this.unflushed.get(targetSessionId)?.delete(messageId);
    const record = this.sessions.get(targetSessionId)?.get(messageId);
    if (!record || record.text === "" || record.text === record.shown) return [];

    const { shown, text } = record;
    const direction =
      record.direction ??
      inferSessionMessageDirection(
        targetSessionId,
        record.senderSessionId,
        record.recipientSessionId,
      );
    let added = text;
    if (shown !== null && text.startsWith(shown)) {
      added = text.slice(shown.length);
    } else if (shown !== null && direction === "outgoing") {
      // A rewrite cannot replace rows already shown; reply rows merge, so set it apart.
      added = `\n\n${text}`;
    }
    record.shown = text;
    record.direction = direction;

    return [
      {
        targetSessionId,
        messageId,
        senderSessionId: record.senderSessionId,
        recipientSessionId: record.recipientSessionId,
        text: added,
        direction,
      },
    ];
  }

  flushSession(targetSessionId: string): AcpAssembledMessage[] {
    const messageIds = Array.from(this.unflushed.get(targetSessionId) ?? []);
    return messageIds.flatMap((messageId) => this.flushMessage(targetSessionId, messageId));
  }

  flushAll(): AcpAssembledMessage[] {
    return Array.from(this.unflushed.keys()).flatMap((sessionId) => this.flushSession(sessionId));
  }

  private unflushedIn(targetSessionId: string): Set<string> {
    let messageIds = this.unflushed.get(targetSessionId);
    if (!messageIds) {
      messageIds = new Set();
      this.unflushed.set(targetSessionId, messageIds);
    }
    return messageIds;
  }

  private recordFor(targetSessionId: string, messageId: string): MessageRecord {
    let messages = this.sessions.get(targetSessionId);
    if (!messages) {
      messages = new Map();
      this.sessions.set(targetSessionId, messages);
    }
    let record = messages.get(messageId);
    if (!record) {
      record = {
        senderSessionId: null,
        recipientSessionId: null,
        text: "",
        shown: null,
        direction: null,
      };
      messages.set(messageId, record);
    }
    return record;
  }
}
