import { mapOpencodeToolCall } from "../tool-call-mapper.js";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../../provider-image-output.js";
import type { SessionMessageAssistantTool } from "@opencode/client";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import type { SessionMessageInfo } from "@opencode/client";
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  McpToolIdentity,
} from "../../../agent-sdk-types.js";
import type { SessionMcp } from "./session-mcp.js";
import type { PublishedMessages } from "./takeover.js";

function textPartKey(messageID: string, part: "text" | "reasoning", ordinal: number): string {
  return `${messageID}:${part}:${ordinal}`;
}

// A `slice` can share its source's storage, so every streamed chunk kept by the timeline
// store would hold the whole text it was cut from. Copying the UTF-16 code units makes
// the chunk independent; UTF-8 would corrupt a surrogate pair split across chunks.
function detachedSuffix(text: string, start: number): string {
  if (start === 0) return text;
  return Buffer.from(text.slice(start), "utf16le").toString("utf16le");
}

interface TextStreamState {
  part: TextPartIdentity;
  text: string;
  // True while `this.content.get(key) ?? ""` is an exact prefix of `text` with
  // `text === (this.content.get(key) ?? "") + pendingDelta`.
  synced: boolean;
  pendingDelta: string;
}

// Text and reasoning each number parts from zero, independent of snapshot position.
export class V2Timeline {
  private readonly content = new Map<string, string>();
  private readonly toolParts = new Map<string, SessionMessageAssistantTool>();
  private readonly streams = new Map<string, TextStreamState>();
  private readonly emittedUsers = new Set<string>();
  private readonly snapshotAssistants = new Set<string>();
  private readonly settledAssistants = new Set<string>();
  private readonly acceptedStructuredTurns = new Set<string>();
  private lastUserTurn: { userId: string; structured: boolean } | null = null;
  /** Everything up to this message is published. */
  private through: string | null = null;
  /** Later messages that are published whole. */
  private whole: string[] = [];
  /** Later messages of which only a part may be published. */
  private readonly partial = new Set<string>();
  /** Lengths of texts an earlier daemon published, until a snapshot shows those texts. */
  private readonly alreadyPublished = new Map<string, number>();

  /** What a later daemon needs to continue where this timeline stands. */
  published(): PublishedMessages {
    const parts: PublishedMessages["parts"] = {};
    for (const [key, text] of this.content) {
      const separator = key.indexOf(":");
      // A compaction has no parts: its entry is its state.
      if (separator < 0) parts[key] = text;
      else if (this.partial.has(key.slice(0, separator))) parts[key] = text.length;
    }
    for (const [key, length] of this.alreadyPublished) parts[key] = length;
    for (const [key, part] of this.toolParts)
      if (this.partial.has(key.slice(0, key.indexOf(":")))) parts[key] = part.state.status;
    return { through: this.through, whole: [...this.whole], parts };
  }

  /** Nothing in `history` will change any more, so it counts as published. */
  completeThrough(history: readonly SessionMessageInfo[]): void {
    this.through = history.at(-1)?.id ?? this.through;
    this.whole = [];
    this.partial.clear();
    this.alreadyPublished.clear();
  }

  /**
   * Rebuilds the timeline an earlier daemon had from `history`, then publishes what that daemon
   * did not. Throws when `history` no longer holds what it published.
   */
  async restore(
    history: SessionMessageInfo[],
    published: PublishedMessages,
    publish: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    const first = history.findLastIndex((message) => message.id === published.through) + 1;
    if (published.through !== null && first === 0)
      throw new Error("OpenCode no longer has the messages Paseo recorded");
    const whole = new Set(published.whole);
    for (const message of history.slice(first))
      if (!whole.has(message.id)) this.restoreParts(message, published.parts);
    this.through = published.through;
    let index = 0;
    await this.messages(
      history,
      (event) => {
        if (index >= first && !whole.has(history[index].id)) publish(event);
      },
      () => {
        index += 1;
      },
    );
  }

  private restoreParts(message: SessionMessageInfo, parts: PublishedMessages["parts"]): void {
    if (message.type === "compaction") {
      const state = parts[message.id];
      if (typeof state === "string") this.content.set(message.id, state);
      return;
    }
    if (message.type !== "assistant") return;
    for (const [key, value] of Object.entries(parts)) {
      if (!key.startsWith(`${message.id}:`) || typeof value !== "number") continue;
      if (key.includes(":image:")) this.content.set(key, "");
      else if (/:(?:text|reasoning):/.test(key)) this.alreadyPublished.set(key, value);
    }
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type !== "tool") continue;
      const key = `${message.id}:${partIndex}`;
      const { state } = part;
      const isFinal = state.status === "completed" || state.status === "error";
      if (isFinal && parts[key] === state.status) this.toolParts.set(key, structuredClone(part));
      if (part.name === STRUCTURED_OUTPUT_TOOL && typeof parts[key] === "number" && isFinal)
        this.content.set(key, JSON.stringify(state.metadata?.paseoStructuredOutput));
    }
  }

  private advance(messages: readonly SessionMessageInfo[]): void {
    let index = messages.findLastIndex((message) => message.id === this.through) + 1;
    while (index < messages.length && this.isPublishedWhole(messages[index])) {
      this.through = messages[index].id;
      index += 1;
    }
    this.whole = messages
      .slice(index)
      .filter((message) => this.isPublishedWhole(message))
      .map((message) => message.id);
  }

  private isPublishedWhole(message: SessionMessageInfo): boolean {
    if (message.type === "user") return this.emittedUsers.has(message.id);
    if (message.type === "assistant") return this.settledAssistants.has(message.id);
    if (message.type === "compaction") return this.content.get(message.id) === "completed";
    return true;
  }

  resetStreams() {
    this.streams.clear();
  }

  startPart(part: TextPartIdentity) {
    if (this.settledAssistants.has(part.assistantMessageID)) return;
    this.partial.add(part.assistantMessageID);
    const key = textPartKey(part.assistantMessageID, part.type, part.ordinal);
    const emitted = this.content.get(key);
    this.streams.set(key, {
      part,
      text: "",
      synced: emitted === undefined || emitted.length === 0,
      pendingDelta: "",
    });
  }

  isStreaming(part: TextPartIdentity): boolean {
    return this.streams.has(textPartKey(part.assistantMessageID, part.type, part.ordinal));
  }

  hasSnapshotAssistant(assistantMessageID: string): boolean {
    return this.snapshotAssistants.has(assistantMessageID);
  }

  hasUnsettledAssistants(): boolean {
    return this.snapshotAssistants.size > 0;
  }

  bufferDelta(event: TextPartDelta): boolean {
    if (this.settledAssistants.has(event.assistantMessageID)) return false;
    const key = textPartKey(event.assistantMessageID, event.type, event.ordinal);
    const stream = this.streams.get(key);
    if (!stream) return false;
    if (event.delta.length > 0) {
      stream.text += event.delta;
      if (stream.synced) {
        stream.pendingDelta =
          stream.pendingDelta.length === 0 ? event.delta : stream.pendingDelta + event.delta;
      }
    }
    return true;
  }

  flushStreams(publish: (event: AgentStreamEvent) => void): void {
    for (const [key, stream] of this.streams) {
      const { assistantMessageID, type } = stream.part;
      if (this.settledAssistants.has(assistantMessageID)) continue;
      if (!this.snapshotAssistants.has(assistantMessageID)) continue;
      if (this.lastUserTurn?.structured && type === "text") continue;
      const event = this.consumePending(key, stream);
      if (event) publish(event);
    }
  }

  constructor(
    private readonly includeClientMessageId = true,
    private readonly mcp?: Pick<SessionMcp, "identify">,
  ) {}

  delta(event: TextPartDelta): AgentStreamEvent | null {
    if (!event.delta || !this.bufferDelta(event)) return null;
    const key = textPartKey(event.assistantMessageID, event.type, event.ordinal);
    return this.consumePending(key, this.streams.get(key)!);
  }

  private consumePending(key: string, stream: TextStreamState): AgentStreamEvent | null {
    const emitted = this.content.get(key) ?? "";
    if (stream.text.length <= emitted.length) return null;
    if (!stream.synced && !stream.text.startsWith(emitted))
      throw new Error("OpenCode changed previously emitted message content");
    const suffix = stream.synced
      ? stream.pendingDelta
      : detachedSuffix(stream.text, emitted.length);
    stream.synced = true;
    stream.pendingDelta = "";
    this.content.set(key, stream.text);
    const { assistantMessageID, type, ordinal } = stream.part;
    const item = this.textItemFromSuffix({
      messageID: assistantMessageID,
      type,
      ordinal,
      suffix,
      isFirst: emitted.length === 0,
    });
    return { type: "timeline", provider: "opencode", item, timestamp: new Date().toISOString() };
  }

  private pendingMessages: Promise<unknown> = Promise.resolve();

  // Publish each cursor advance in the same synchronous step. Buffering snapshot
  // events until image IO finishes lets live deltas overtake already committed text.
  // `published` runs once a message's items are out, so a caller can place its own
  // events between messages.
  messages(
    messages: SessionMessageInfo[],
    publish: (event: AgentStreamEvent) => void,
    published?: (message: SessionMessageInfo) => void,
    options?: { startIndex?: number },
  ): Promise<void> {
    const result = this.pendingMessages.then(() =>
      this.publishMessages(messages, publish, published, options?.startIndex ?? 0),
    );
    this.pendingMessages = result.catch(() => {});
    return result;
  }

  private async publishMessages(
    messages: SessionMessageInfo[],
    publish: (event: AgentStreamEvent) => void,
    published?: (message: SessionMessageInfo) => void,
    rawStartIndex = 0,
  ): Promise<void> {
    const startIndex = Math.max(0, Math.min(rawStartIndex, messages.length));
    const state: TimelineState = { structured: false, accepted: false, userId: undefined };
    let foundPriorUser = false;
    for (let i = startIndex - 1; i >= 0; i--) {
      const prior = messages[i];
      if (prior.type === "user") {
        state.userId = prior.id;
        state.structured = prior.metadata?.paseoOutputSchema !== undefined;
        state.accepted = this.acceptedStructuredTurns.has(prior.id);
        foundPriorUser = true;
        break;
      }
    }
    if (!foundPriorUser && this.lastUserTurn) {
      state.userId = this.lastUserTurn.userId;
      state.structured = this.lastUserTurn.structured;
      state.accepted = this.acceptedStructuredTurns.has(this.lastUserTurn.userId);
    }
    for (let i = startIndex; i < messages.length; i++) {
      const message = messages[i];
      const timestamp = new Date(message.time.created).toISOString();
      const push = (item: AgentTimelineItem) =>
        publish({ type: "timeline", provider: "opencode", item, timestamp });
      if (message.type === "user") this.userMessage(message, state, push);
      else if (message.type === "assistant") await this.assistantMessage(message, state, push);
      else if (message.type === "compaction") this.compactionMessage(message, push);
      published?.(message);
    }
    this.advance(messages);
  }

  private userMessage(
    message: Extract<SessionMessageInfo, { type: "user" }>,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    const structured = message.metadata?.paseoOutputSchema !== undefined;
    state.userId = message.id;
    state.structured = structured;
    state.accepted = this.acceptedStructuredTurns.has(message.id);
    this.lastUserTurn = { userId: message.id, structured };
    if (this.emittedUsers.has(message.id)) return;
    this.emittedUsers.add(message.id);
    const clientMessageId = message.metadata?.paseoClientMessageId;
    push({
      type: "user_message",
      text: message.text,
      messageId: message.id,
      ...(this.includeClientMessageId && typeof clientMessageId === "string"
        ? { clientMessageId }
        : {}),
    });
  }

  private async assistantMessage(
    message: Extract<SessionMessageInfo, { type: "assistant" }>,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    if (this.settledAssistants.has(message.id)) {
      if (state.structured && state.userId && this.acceptedStructuredTurns.has(state.userId))
        state.accepted = true;
      return;
    }
    // Snapshot parts are indexed by position in `message.content`, but deltas
    // number text and reasoning separately. Track a per-type ordinal so both
    // paths address the same cursor entry.
    let textOrdinal = 0;
    let reasoningOrdinal = 0;
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type === "tool" && part.name === STRUCTURED_OUTPUT_TOOL) {
        this.structuredOutputPart(message.id, partIndex, part, state, push);
      } else if (part.type === "text" || part.type === "reasoning") {
        const ordinal = part.type === "text" ? textOrdinal++ : reasoningOrdinal++;
        this.textPart(message.id, part, ordinal, state, push);
      } else {
        await this.toolPart(message.id, partIndex, part, push);
      }
    }
    if (isAssistantSettled(message)) {
      this.settledAssistants.add(message.id);
      this.partial.delete(message.id);
      this.snapshotAssistants.delete(message.id);
      this.evictMessageContent(message, textOrdinal, reasoningOrdinal);
    } else {
      this.snapshotAssistants.add(message.id);
      this.partial.add(message.id);
    }
  }

  private evictMessageContent(
    message: Extract<SessionMessageInfo, { type: "assistant" }>,
    textCount: number,
    reasoningCount: number,
  ) {
    for (let ordinal = 0; ordinal < textCount; ordinal++) {
      const key = textPartKey(message.id, "text", ordinal);
      this.content.delete(key);
      this.streams.delete(key);
    }
    for (let ordinal = 0; ordinal < reasoningCount; ordinal++) {
      const key = textPartKey(message.id, "reasoning", ordinal);
      this.content.delete(key);
      this.streams.delete(key);
    }
    const prefix = `${message.id}:`;
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type !== "tool") continue;
      const key = `${message.id}:${partIndex}`;
      this.content.delete(key);
      this.toolParts.delete(key);
      if ("content" in part.state && part.state.content) {
        let imageIndex = 0;
        for (const item of part.state.content) {
          if (item.type === "file" && item.uri.startsWith("data:image/")) {
            this.content.delete(`${key}:image:${imageIndex}`);
            imageIndex += 1;
          }
        }
      }
    }
    for (const key of this.streams.keys()) {
      if (key.startsWith(prefix)) this.streams.delete(key);
    }
  }

  private structuredOutputPart(
    messageID: string,
    partIndex: number,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "tool" }
    >,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    if (!state.structured || state.accepted || part.state.status !== "completed") return;
    const value = part.state.metadata?.paseoStructuredOutput;
    if (value === undefined) return;
    state.accepted = true;
    if (state.userId) this.acceptedStructuredTurns.add(state.userId);
    const key = `${messageID}:${partIndex}`;
    const text = JSON.stringify(value);
    if (this.content.get(key) === text) return;
    this.content.set(key, text);
    push({ type: "assistant_message", text, messageId: messageID });
  }

  private textPart(
    messageID: string,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "text" } | { type: "reasoning" }
    >,
    ordinal: number,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    if (state.structured && part.type === "text") return;
    const key = textPartKey(messageID, part.type, ordinal);
    const alreadyPublished = this.alreadyPublished.get(key);
    if (alreadyPublished !== undefined) {
      if (part.text.length < alreadyPublished) return;
      this.alreadyPublished.delete(key);
      this.content.set(key, part.text.slice(0, alreadyPublished));
    }
    const previous = this.content.get(key) ?? "";
    // Upstream snapshots may briefly lag the volatile delta stream.
    if (part.text.length <= previous.length) return;
    if (!part.text.startsWith(previous))
      throw new Error("OpenCode changed previously emitted message content");
    this.content.set(key, part.text);
    const stream = this.streams.get(key);
    if (stream) {
      stream.synced = false;
      stream.pendingDelta = "";
    }
    push(
      this.textItemFromSuffix({
        messageID,
        type: part.type,
        ordinal,
        suffix: detachedSuffix(part.text, previous.length),
        isFirst: previous.length === 0,
      }),
    );
  }

  private textItemFromSuffix({
    messageID,
    type,
    ordinal,
    suffix,
    isFirst,
  }: {
    messageID: string;
    type: "text" | "reasoning";
    ordinal: number;
    suffix: string;
    isFirst: boolean;
  }): AgentTimelineItem {
    if (type === "reasoning") return { type: "reasoning", text: suffix };

    // Projection joins chunks with the same message ID. Separate OpenCode text parts
    // once, at the first emitted chunk, so live output and history replay agree.
    if (isFirst) {
      for (let earlier = ordinal - 1; earlier >= 0; earlier--) {
        if (this.content.has(textPartKey(messageID, "text", earlier))) {
          return { type: "assistant_message", text: `\n\n${suffix}`, messageId: messageID };
        }
      }
    }
    return { type: "assistant_message", text: suffix, messageId: messageID };
  }

  private async toolPart(
    messageID: string,
    partIndex: number,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "tool" }
    >,
    push: (item: AgentTimelineItem) => void,
  ) {
    const key = `${messageID}:${partIndex}`;
    const previous = this.toolParts.get(key);
    if (previous !== undefined && jsonValueEqual(previous, part)) return;
    this.toolParts.set(key, structuredClone(part));
    const { output, images } = splitToolContent(part.state);
    const item = toolFromV2(part, output, this.mcp?.identify(part.name));
    if (item) push(item);
    // Images follow their tool call as markdown, as Claude and Codex emit them,
    // so base64 never reaches the tool output.
    for (const [index, image] of images.entries()) {
      const imageKey = `${key}:image:${index}`;
      if (this.content.has(imageKey)) continue;
      const imageItem = await renderProviderImageOutputAsAssistantMarkdown(
        { url: image.uri, mimeType: image.mime },
        { materialize: materializeProviderImage, toolCallId: part.id, imageIndex: index },
      );
      this.content.set(imageKey, "");
      if (imageItem) push(imageItem);
    }
  }

  private compactionMessage(
    message: Extract<SessionMessageInfo, { type: "compaction" }>,
    push: (item: AgentTimelineItem) => void,
  ) {
    const status = message.status === "running" ? "loading" : "completed";
    if (this.content.get(message.id) === status) return;
    this.content.set(message.id, status);
    push({ type: "compaction", status });
  }
}

function jsonArrayEqual(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!jsonValueEqual(a[i], b[i])) return false;
  }
  return true;
}

function jsonObjectEqual(objA: Record<string, unknown>, objB: Record<string, unknown>): boolean {
  let countA = 0;
  for (const key in objA) {
    if (!Object.hasOwn(objA, key)) continue;
    const valA = objA[key];
    if (valA === undefined) continue;
    countA += 1;
    if (!Object.hasOwn(objB, key) || !jsonValueEqual(valA, objB[key])) {
      return false;
    }
  }
  let countB = 0;
  for (const key in objB) {
    if (!Object.hasOwn(objB, key)) continue;
    if (objB[key] !== undefined) countB += 1;
  }
  return countA === countB;
}

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && jsonArrayEqual(a, b);
  }
  if (Array.isArray(b)) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return jsonObjectEqual(a as Record<string, unknown>, b as Record<string, unknown>);
}

interface TimelineState {
  structured: boolean;
  accepted: boolean;
  userId: string | undefined;
}

export function isAssistantSettled(
  message: Extract<SessionMessageInfo, { type: "assistant" }>,
): boolean {
  if (message.time.completed === undefined) return false;
  return message.content.every(
    (part) =>
      part.type !== "tool" || part.state.status === "completed" || part.state.status === "error",
  );
}

interface TextPartIdentity {
  assistantMessageID: string;
  type: "text" | "reasoning";
  ordinal: number;
}

interface TextPartDelta extends TextPartIdentity {
  delta: string;
}
function splitToolContent(state: SessionMessageAssistantTool["state"]): {
  output: string | undefined;
  images: { uri: string; mime: string }[];
} {
  if (!("content" in state) || !state.content) return { output: undefined, images: [] };
  const images: { uri: string; mime: string }[] = [];
  const output = state.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (!part.uri.startsWith("data:image/")) return part.uri;
      images.push(part);
      return "[image]";
    })
    .join("\n");
  return { output, images };
}

function toolFromV2(
  tool: SessionMessageAssistantTool,
  output: string | undefined,
  mcp: McpToolIdentity | undefined,
): AgentTimelineItem | null {
  const state = tool.state;
  return mapOpencodeToolCall({
    toolName: tool.name,
    mcp,
    callId: tool.id,
    input: state.input,
    status: state.status === "error" ? "failed" : state.status,
    output,
    error: state.status === "error" ? state.error : undefined,
    metadata: "metadata" in state ? state.metadata : undefined,
  });
}
