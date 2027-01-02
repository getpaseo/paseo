import {
  AcpSessionMessageAssembler,
  type AcpAssembledMessage,
  type AcpSessionMessageInput,
} from "./session-message-assembler.js";
import { extractSessionContentIds } from "./session-tool-content.js";
import {
  AcpSubagentRegistry,
  type AcpSubagentRecord,
  type AcpSubagentUpdateInput,
  type AcpSubagentUpsertPatch,
} from "./subagent-registry.js";

export type AcpSubagentSessionUpdate =
  | (AcpSubagentUpdateInput & { sessionUpdate: "subagent_update" })
  | AcpSessionMessageInput;

/** A transcript row that child sessions or their messages produce. */
export type AcpSubagentRow =
  | { type: "assistant_message"; messageId: string; text: string }
  | { type: "user_message"; messageId: string; text: string }
  | { type: "notification"; level: "info"; message: string }
  | { type: "error"; message: string };

/** What the adapter does with the coordinator's output, called in transcript order. */
export interface AcpSubagentSink {
  upsert(patch: AcpSubagentUpsertPatch): void;
  /** `childSessionId` is null for the root transcript. */
  row(childSessionId: string | null, row: AcpSubagentRow): void;
  /** Withdraws the permission requests a child is still waiting on. */
  cancelPermissions(childSessionId: string): void;
  cancelOpenToolCalls(childSessionId: string): void;
}

export interface AcpSubagentSessionsOptions {
  sink: AcpSubagentSink;
  onWarning?: (message: string) => void;
}

/** A chunk stream has no end marker, so one that stops this long is shown as it is. */
const STREAM_QUIET_MS = 2_000;

/**
 * The child sessions of one ACP session: which exist, what state they are in, and
 * in what order their updates and messages reach the transcripts. One instance
 * serves one provider session; the adapter supplies transport and the sink.
 *
 * The adapter feeds `subagent_update` and `session_message(_chunk)` to `receive`,
 * and calls `flushSession` before handling any other update of a session, so a
 * streamed message is complete before what follows it. Where nothing follows, the
 * message shows once its stream goes quiet.
 */
export class AcpSubagentSessions {
  private readonly sink: AcpSubagentSink;
  private readonly registry: AcpSubagentRegistry;
  private readonly messages = new AcpSessionMessageAssembler();
  private readonly quietStreams = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: AcpSubagentSessionsOptions) {
    this.sink = options.sink;
    this.registry = new AcpSubagentRegistry({ onWarning: options.onWarning });
  }

  /** The root session is known, from `session/new`, `session/resume`, or before a load. */
  open(rootSessionId: string, rootCwd: string | null): void {
    this.registry.setRoot(rootSessionId, rootCwd);
  }

  /** What arrives until `endReplay` is history, never live activity. */
  beginReplay(): void {
    this.registry.beginReplay();
  }

  /** Flushes what the replay left buffered while it still counts as history. */
  endReplay(): void {
    this.flushAll();
    this.registry.endReplay();
  }

  get isReplaying(): boolean {
    return this.registry.isReplaying;
  }

  receive(sessionId: string, update: AcpSubagentSessionUpdate): void {
    if (update.sessionUpdate === "subagent_update") {
      this.applySubagentUpdate(sessionId, update);
      return;
    }
    if (!this.registry.isKnownSession(sessionId)) return;
    const showNow = this.messages.apply(sessionId, update);
    // Replayed messages are settled history, so they are assembled whole instead.
    if (this.isReplaying) return;
    if (showNow) {
      this.show(this.messages.flushMessage(sessionId, update.messageId));
    } else {
      this.showWhenQuiet(sessionId, update.messageId);
    }
  }

  flushSession(sessionId: string): void {
    this.show(this.messages.flushSession(sessionId));
  }

  flushAll(): void {
    for (const timer of this.quietStreams.values()) {
      clearTimeout(timer);
    }
    this.quietStreams.clear();
    this.show(this.messages.flushAll());
  }

  /** The agent is gone: shows what is buffered and settles the active children. */
  disconnect(): void {
    this.flushAll();
    for (const settlement of this.registry.disconnect()) {
      this.sink.cancelPermissions(settlement.childSessionId);
      this.sink.cancelOpenToolCalls(settlement.childSessionId);
      this.sink.upsert(settlement.upsertPatch);
    }
  }

  /** Ties children named by a tool call's content to the call that spawned them. */
  linkToolCall(
    ownerSessionId: string,
    toolCallId: string,
    content: readonly unknown[] | null | undefined,
  ): void {
    for (const childSessionId of extractSessionContentIds(content)) {
      const patch = this.registry.linkToolCallId(ownerSessionId, childSessionId, toolCallId);
      if (patch) this.sink.upsert(patch);
    }
  }

  getChild(sessionId: string): AcpSubagentRecord | undefined {
    return this.registry.getChild(sessionId);
  }

  isKnownSession(sessionId: string): boolean {
    return this.registry.isKnownSession(sessionId);
  }

  getEffectiveCwd(sessionId: string): string | null {
    return this.registry.getEffectiveCwd(sessionId);
  }

  hasActiveChildren(): boolean {
    return this.registry.hasActiveChildren();
  }

  private applySubagentUpdate(outerSessionId: string, update: AcpSubagentUpdateInput): void {
    this.flushSession(outerSessionId);
    this.flushSession(update.sessionId);
    const { upserts, effects } = this.registry.applySubagentUpdate(outerSessionId, update);
    for (const patch of upserts) {
      this.sink.upsert(patch);
    }
    for (const effect of effects) {
      switch (effect.type) {
        case "cancel_own_permissions":
          this.sink.cancelPermissions(effect.sessionId);
          break;
        case "mark_open_tool_calls_canceled":
          this.sink.cancelOpenToolCalls(effect.sessionId);
          break;
        case "emit_error":
          this.sink.row(effect.sessionId, { type: "error", message: effect.message });
          break;
      }
    }
  }

  private showWhenQuiet(sessionId: string, messageId: string): void {
    const stream = JSON.stringify([sessionId, messageId]);
    clearTimeout(this.quietStreams.get(stream));
    const timer = setTimeout(() => {
      this.quietStreams.delete(stream);
      this.show(this.messages.flushMessage(sessionId, messageId));
    }, STREAM_QUIET_MS);
    this.quietStreams.set(stream, timer);
  }

  private show(messages: AcpAssembledMessage[]): void {
    for (const message of messages) {
      const childSessionId = this.registry.isRoot(message.targetSessionId)
        ? null
        : message.targetSessionId;
      const row = this.rowFor(message, childSessionId);
      if (row) this.sink.row(childSessionId, row);
    }
  }

  private rowFor(
    message: AcpAssembledMessage,
    childSessionId: string | null,
  ): AcpSubagentRow | null {
    const { direction, messageId, text } = message;
    if (direction === "outgoing") {
      const recipient = message.recipientSessionId;
      // The parent's prompt to a child shows on the child, not as the parent's reply.
      if (childSessionId === null && recipient !== null && this.registry.getChild(recipient)) {
        return null;
      }
      return { type: "assistant_message", messageId, text };
    }
    if (direction === "incoming" && childSessionId !== null) {
      return { type: "user_message", messageId, text };
    }
    return { type: "notification", level: "info", message: this.noticeText(message) };
  }

  /** What one agent told another. The parent's view of a child's note names the child. */
  private noticeText(message: AcpAssembledMessage): string {
    const { direction, senderSessionId, text } = message;
    if (direction !== "incoming" || senderSessionId === null) return text;
    const label = this.registry.getChild(senderSessionId)?.displayLabel ?? senderSessionId;
    return `From ${label}:\n${text}`;
  }
}
