import { randomUUID } from "node:crypto";

export type AcpSessionMessageDirection = "outgoing" | "incoming" | "unknown";

export interface AcpSessionMessageUpsertInput {
  sessionUpdate: "session_message";
  messageId?: string | null;
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  senderMessageId?: string | null;
  recipientMessageId?: string | null;
  content?: readonly unknown[] | null;
}

export interface AcpSessionMessageChunkInput {
  sessionUpdate: "session_message_chunk";
  messageId?: string | null;
  content: unknown;
}

export type AcpSessionMessageInput = AcpSessionMessageUpsertInput | AcpSessionMessageChunkInput;

export interface AcpAssembledMessage {
  targetSessionId: string;
  messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  text: string;
  direction: AcpSessionMessageDirection;
  lockedDirection: AcpSessionMessageDirection;
  /** True when emitted as a delta continuation of an already-emitted message. */
  isContinuation?: boolean;
}

interface BufferedSessionMessage {
  targetSessionId: string;
  messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  content: unknown[];
  hasPendingEmit: boolean;
  sawUpsert: boolean;
}

interface EmittedSessionMessageRecord {
  direction: AcpSessionMessageDirection;
  lastText: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
}

const MAX_EMITTED_RECORDS_PER_SESSION = 512;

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

function renderSessionMessageContent(content: readonly unknown[]): string {
  return content.map(contentBlockToText).join("");
}

export interface AcpSessionMessageAssemblerOptions {
  createMessageId?: () => string;
}

/**
 * Single state machine assembling ACP v1 `session_message` upserts and
 * `session_message_chunk` streams per `(sessionId, messageId)`.
 *
 * Buffers chunks until flushed on a non-matching update, state/turn boundary,
 * or end of replay/turn. Retains participant-only headers across interleaved
 * message IDs until renderable content arrives. Never retypes an emitted row
 * and drops raw content blocks once emitted to bound memory.
 */
export class AcpSessionMessageAssembler {
  private readonly createMessageId: () => string;
  private readonly pendingBySession = new Map<string, Map<string, BufferedSessionMessage>>();
  private readonly activeMessageIdBySession = new Map<string, string>();
  private readonly emittedBySession = new Map<string, Map<string, EmittedSessionMessageRecord>>();

  constructor(options: AcpSessionMessageAssemblerOptions = {}) {
    this.createMessageId = options.createMessageId ?? (() => randomUUID());
  }

  apply(targetSessionId: string, update: AcpSessionMessageInput): AcpAssembledMessage[] {
    const flushed: AcpAssembledMessage[] = [];
    const hasExplicitId = typeof update.messageId === "string" && update.messageId.length > 0;
    const messageId = hasExplicitId ? update.messageId! : this.createMessageId();

    const activeMessageId = this.activeMessageIdBySession.get(targetSessionId);
    // Keep explicitly identified messages buffered across interleaving so
    // A -> B -> A assembles each message whole before flushing (avoiding both
    // duplicate rows and dropped suffixes on append-only timelines).
    if (!hasExplicitId && activeMessageId !== undefined) {
      this.flushSingleMessage(targetSessionId, activeMessageId, flushed);
    }

    const emittedRecord = hasExplicitId
      ? this.emittedBySession.get(targetSessionId)?.get(messageId)
      : undefined;

    if (emittedRecord) {
      this.applyToEmitted(targetSessionId, messageId, emittedRecord, update, flushed);
      return flushed;
    }

    const sessionPending = this.getOrCreatePendingMap(targetSessionId);
    let buffer = hasExplicitId ? sessionPending.get(messageId) : undefined;
    if (!buffer) {
      buffer = {
        targetSessionId,
        messageId,
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        content: [],
        hasPendingEmit: false,
        sawUpsert: false,
      };
      sessionPending.set(messageId, buffer);
    }

    if (update.sessionUpdate === "session_message") {
      buffer.sawUpsert = true;
      this.patchParticipants(buffer, update);
      if ("content" in update && update.content !== undefined) {
        buffer.content = update.content === null ? [] : [...update.content];
      }
      buffer.hasPendingEmit = true;
    } else {
      buffer.content.push(update.content);
      buffer.hasPendingEmit = true;
    }

    this.activeMessageIdBySession.set(targetSessionId, messageId);
    return flushed;
  }

  hasRenderableActiveMessage(targetSessionId: string, messageId?: string | null): boolean {
    const targetId =
      typeof messageId === "string" && messageId.length > 0
        ? messageId
        : this.activeMessageIdBySession.get(targetSessionId);
    if (targetId === undefined) return false;
    const buffer = this.pendingBySession.get(targetSessionId)?.get(targetId);
    if (!buffer || !buffer.hasPendingEmit) return false;
    return renderSessionMessageContent(buffer.content).length > 0;
  }

  getPendingSenderSessionId(targetSessionId: string, messageId?: string | null): string | null {
    const targetId =
      typeof messageId === "string" && messageId.length > 0
        ? messageId
        : this.activeMessageIdBySession.get(targetSessionId);
    if (targetId === undefined) return null;
    return this.pendingBySession.get(targetSessionId)?.get(targetId)?.senderSessionId ?? null;
  }

  flushMessage(targetSessionId: string, messageId?: string | null): AcpAssembledMessage[] {
    const targetId =
      typeof messageId === "string" && messageId.length > 0
        ? messageId
        : this.activeMessageIdBySession.get(targetSessionId);
    if (targetId === undefined) return [];
    const results: AcpAssembledMessage[] = [];
    this.flushSingleMessage(targetSessionId, targetId, results);
    return results;
  }

  /**
   * Flushes buffered messages that already received a `session_message` upsert
   * and have renderable text, leaving bare in-progress chunk streams buffered.
   */
  flushCompleteMessages(): AcpAssembledMessage[] {
    const results: AcpAssembledMessage[] = [];
    for (const [sessionId, sessionPending] of Array.from(this.pendingBySession.entries())) {
      for (const [messageId, buffer] of Array.from(sessionPending.entries())) {
        if (!buffer.sawUpsert) continue;
        if (renderSessionMessageContent(buffer.content).length === 0) continue;
        this.flushSingleMessage(sessionId, messageId, results);
      }
    }
    return results;
  }

  flushSession(targetSessionId: string): AcpAssembledMessage[] {
    const sessionPending = this.pendingBySession.get(targetSessionId);
    if (!sessionPending) return [];
    const results: AcpAssembledMessage[] = [];
    for (const messageId of Array.from(sessionPending.keys())) {
      this.flushSingleMessage(targetSessionId, messageId, results);
    }
    return results;
  }

  flushAll(): AcpAssembledMessage[] {
    const sessionIds = Array.from(this.pendingBySession.keys());
    const results: AcpAssembledMessage[] = [];
    for (const sessionId of sessionIds) {
      results.push(...this.flushSession(sessionId));
    }
    return results;
  }

  clearSession(targetSessionId: string): void {
    this.pendingBySession.delete(targetSessionId);
    this.activeMessageIdBySession.delete(targetSessionId);
    this.emittedBySession.delete(targetSessionId);
  }

  reset(): void {
    this.pendingBySession.clear();
    this.activeMessageIdBySession.clear();
    this.emittedBySession.clear();
  }

  private flushSingleMessage(
    targetSessionId: string,
    messageId: string,
    out: AcpAssembledMessage[],
  ): void {
    const sessionPending = this.pendingBySession.get(targetSessionId);
    const buffer = sessionPending?.get(messageId);
    if (!sessionPending || !buffer) return;

    if (this.activeMessageIdBySession.get(targetSessionId) === messageId) {
      this.activeMessageIdBySession.delete(targetSessionId);
    }

    const text = renderSessionMessageContent(buffer.content);
    if (!buffer.hasPendingEmit || text.length === 0) {
      // Keep participant-only headers until content arrives so interleaved
      // messages never drop sender/recipient attribution.
      return;
    }

    sessionPending.delete(messageId);
    if (sessionPending.size === 0) {
      this.pendingBySession.delete(targetSessionId);
    }

    const direction = inferSessionMessageDirection(
      targetSessionId,
      buffer.senderSessionId,
      buffer.recipientSessionId,
    );

    this.recordEmitted(targetSessionId, buffer.messageId, {
      direction,
      lastText: text,
      senderSessionId: buffer.senderSessionId,
      recipientSessionId: buffer.recipientSessionId,
      senderMessageId: buffer.senderMessageId,
      recipientMessageId: buffer.recipientMessageId,
    });

    out.push({
      targetSessionId,
      messageId: buffer.messageId,
      senderSessionId: buffer.senderSessionId,
      recipientSessionId: buffer.recipientSessionId,
      senderMessageId: buffer.senderMessageId,
      recipientMessageId: buffer.recipientMessageId,
      text,
      direction,
      lockedDirection: direction,
    });
  }

  private applyToEmitted(
    targetSessionId: string,
    messageId: string,
    record: EmittedSessionMessageRecord,
    update: AcpSessionMessageInput,
    out: AcpAssembledMessage[],
  ): void {
    if (update.sessionUpdate === "session_message") {
      this.patchParticipants(record, update);
      if (!("content" in update) || update.content === undefined) {
        return;
      }
      if (update.content === null || update.content.length === 0) {
        record.lastText = "";
        return;
      }
      const nextText = renderSessionMessageContent(update.content);
      const isGrowingSuffix =
        nextText.length > record.lastText.length && nextText.startsWith(record.lastText);
      const delta = isGrowingSuffix ? nextText.slice(record.lastText.length) : "";
      record.lastText = nextText;
      if (delta.length === 0) return;
      out.push({
        targetSessionId,
        messageId,
        senderSessionId: record.senderSessionId,
        recipientSessionId: record.recipientSessionId,
        senderMessageId: record.senderMessageId,
        recipientMessageId: record.recipientMessageId,
        text: delta,
        direction: record.direction,
        lockedDirection: record.direction,
        isContinuation: true,
      });
      return;
    }

    const chunkText = contentBlockToText(update.content);
    if (chunkText.length === 0) return;
    record.lastText += chunkText;
    out.push({
      targetSessionId,
      messageId,
      senderSessionId: record.senderSessionId,
      recipientSessionId: record.recipientSessionId,
      senderMessageId: record.senderMessageId,
      recipientMessageId: record.recipientMessageId,
      text: chunkText,
      direction: record.direction,
      lockedDirection: record.direction,
      isContinuation: true,
    });
  }

  private recordEmitted(
    targetSessionId: string,
    messageId: string,
    record: EmittedSessionMessageRecord,
  ): void {
    let map = this.emittedBySession.get(targetSessionId);
    if (!map) {
      map = new Map();
      this.emittedBySession.set(targetSessionId, map);
    }
    if (map.has(messageId)) {
      map.delete(messageId);
    }
    map.set(messageId, record);
    if (map.size > MAX_EMITTED_RECORDS_PER_SESSION) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        map.delete(oldest);
      }
    }
  }

  private patchParticipants(
    target: {
      senderSessionId: string | null;
      recipientSessionId: string | null;
      senderMessageId: string | null;
      recipientMessageId: string | null;
    },
    update: AcpSessionMessageUpsertInput,
  ): void {
    if ("senderSessionId" in update && update.senderSessionId !== undefined) {
      target.senderSessionId = update.senderSessionId;
    }
    if ("recipientSessionId" in update && update.recipientSessionId !== undefined) {
      target.recipientSessionId = update.recipientSessionId;
    }
    if ("senderMessageId" in update && update.senderMessageId !== undefined) {
      target.senderMessageId = update.senderMessageId;
    }
    if ("recipientMessageId" in update && update.recipientMessageId !== undefined) {
      target.recipientMessageId = update.recipientMessageId;
    }
  }

  private getOrCreatePendingMap(targetSessionId: string): Map<string, BufferedSessionMessage> {
    let map = this.pendingBySession.get(targetSessionId);
    if (!map) {
      map = new Map();
      this.pendingBySession.set(targetSessionId, map);
    }
    return map;
  }
}

export type AcpSessionMessageRenderIntent =
  | { kind: "omit" }
  | { kind: "assistant_message"; messageId: string; text: string }
  | { kind: "user_message"; messageId: string; text: string }
  | { kind: "notification"; level: "info"; message: string };

export function mapSessionMessageToRenderIntent(input: {
  message: AcpAssembledMessage;
  isRoot: boolean;
  isKnownChild: (sessionId: string) => boolean;
  getChildLabel: (sessionId: string) => string | undefined;
}): AcpSessionMessageRenderIntent {
  const { message, isRoot, isKnownChild, getChildLabel } = input;
  const direction = message.lockedDirection;

  if (!isRoot) {
    if (direction === "outgoing") {
      return { kind: "assistant_message", messageId: message.messageId, text: message.text };
    }
    if (direction === "incoming") {
      return { kind: "user_message", messageId: message.messageId, text: message.text };
    }
    return { kind: "notification", level: "info", message: message.text };
  }

  if (direction === "outgoing") {
    if (message.recipientSessionId !== null && isKnownChild(message.recipientSessionId)) {
      return { kind: "omit" };
    }
    return { kind: "assistant_message", messageId: message.messageId, text: message.text };
  }

  if (direction === "incoming") {
    const label =
      message.senderSessionId !== null
        ? (getChildLabel(message.senderSessionId) ?? message.senderSessionId)
        : null;
    return {
      kind: "notification",
      level: "info",
      message: label ? `From ${label}:\n${message.text}` : message.text,
    };
  }

  return { kind: "notification", level: "info", message: message.text };
}
