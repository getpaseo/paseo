import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import { mapOpencodeToolCall, readOpencodeToolFallbackFilePath } from "../tool-call-mapper.js";
import {
  resolveToolResultImages,
  type materializeToolCallImages,
  type ProviderImageOutput,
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
  private readonly heldDeltaKeys = new Set<string>();
  private pendingToolPublish = false;
  private lastUserTurn: { userId: string; structured: boolean } | null = null;

  resetStreams() {
    this.streams.clear();
    this.heldDeltaKeys.clear();
  }

  startPart(part: TextPartIdentity) {
    if (this.settledAssistants.has(part.assistantMessageID)) return;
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
    private readonly options?: { materializeImages?: typeof materializeToolCallImages },
  ) {}

  delta(event: TextPartDelta): AgentStreamEvent | null {
    if (!event.delta || !this.bufferDelta(event)) return null;
    const key = textPartKey(event.assistantMessageID, event.type, event.ordinal);
    if (this.pendingToolPublish) {
      this.heldDeltaKeys.add(key);
      return null;
    }
    return this.consumePending(key, this.streams.get(key)!);
  }

  private flushHeldDeltas(publish: (event: AgentStreamEvent) => void): void {
    if (this.heldDeltaKeys.size === 0) return;
    const keys = [...this.heldDeltaKeys];
    this.heldDeltaKeys.clear();
    for (const key of keys) {
      const stream = this.streams.get(key);
      if (!stream) continue;
      const { assistantMessageID, type } = stream.part;
      if (this.settledAssistants.has(assistantMessageID)) continue;
      if (this.lastUserTurn?.structured && type === "text") continue;
      const event = this.consumePending(key, stream);
      if (event) publish(event);
    }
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
    try {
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
    } finally {
      this.pendingToolPublish = false;
      this.flushHeldDeltas(publish);
    }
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
      this.snapshotAssistants.delete(message.id);
      this.evictMessageContent(message, textOrdinal, reasoningOrdinal);
    } else {
      this.snapshotAssistants.add(message.id);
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
    const { outputWithoutImages, outputWithPlaceholders, rawImages } = splitToolContent(part.state);
    let output = outputWithPlaceholders;
    let attachedImages: ToolCallImage[] | undefined;
    if (rawImages.length > 0) {
      // Hold live text/reasoning deltas while image I/O runs so a subsequent reply cannot
      // overtake this settled tool call. `publishMessages` releases held deltas in `finally`.
      this.pendingToolPublish = true;
      const resolved = await resolveToolResultImages({
        rawImages,
        outputWithoutImages,
        outputWithPlaceholders,
        options: {
          fallbackFilePath: readOpencodeToolFallbackFilePath(part.state.input),
          callId: part.id,
        },
        materializeImages: this.options?.materializeImages,
      });
      attachedImages = resolved.images;
      output = resolved.output;
    }
    const item = toolFromV2(part, output, this.mcp?.identify(part.name), attachedImages);
    if (item) push(item);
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
  outputWithoutImages: string | undefined;
  outputWithPlaceholders: string | undefined;
  rawImages: ProviderImageOutput[];
} {
  if (!("content" in state) || !state.content) {
    return { outputWithoutImages: undefined, outputWithPlaceholders: undefined, rawImages: [] };
  }
  const rawImages: ProviderImageOutput[] = [];
  const partsWithoutImages: string[] = [];
  const partsWithPlaceholders: string[] = [];
  for (const part of state.content) {
    if (part.type === "text") {
      partsWithoutImages.push(part.text);
      partsWithPlaceholders.push(part.text);
      continue;
    }
    if (part.uri.toLowerCase().startsWith("data:image/")) {
      rawImages.push({ url: part.uri, mimeType: part.mime });
      partsWithPlaceholders.push("[image]");
      continue;
    }
    partsWithoutImages.push(part.uri);
    partsWithPlaceholders.push(part.uri);
  }
  return {
    outputWithoutImages: partsWithoutImages.length > 0 ? partsWithoutImages.join("\n") : undefined,
    outputWithPlaceholders:
      partsWithPlaceholders.length > 0 ? partsWithPlaceholders.join("\n") : undefined,
    rawImages,
  };
}

function toolFromV2(
  tool: SessionMessageAssistantTool,
  output: string | undefined,
  mcp: McpToolIdentity | undefined,
  images?: ToolCallImage[],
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
    images,
  });
}
