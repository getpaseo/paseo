import { mapOpencodeToolCall } from "../tool-call-mapper.js";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../../provider-image-output.js";
import type { SessionMessageAssistantTool } from "@opencode/client";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import type { SessionMessageInfo } from "@opencode/client";
import type { AgentStreamEvent, AgentTimelineItem } from "../../../agent-sdk-types.js";

function textPartKey(messageID: string, part: "text" | "reasoning", ordinal: number): string {
  return `${messageID}:${part}:${ordinal}`;
}

// A `slice` can share its source's storage, so every streamed chunk kept by the timeline
// store would hold the whole text it was cut from. Copying the UTF-16 code units makes
// the chunk independent; UTF-8 would corrupt a surrogate pair split across chunks.
function detachedSuffix(text: string, start: number): string {
  return Buffer.from(text.slice(start), "utf16le").toString("utf16le");
}

// Text and reasoning each number parts from zero, independent of snapshot position.
export class V2Timeline {
  private readonly content = new Map<string, string>();
  private readonly streams = new Map<string, string>();
  private readonly settledAssistants = new Set<string>();
  private readonly acceptedStructuredTurns = new Set<string>();
  // Tool parts published as ended because no turn was active, keyed like `content`.
  private readonly ended = new Map<string, string>();

  resetStreams() {
    this.streams.clear();
    this.ended.clear();
  }

  startPart(part: TextPartIdentity) {
    this.streams.set(textPartKey(part.assistantMessageID, part.type, part.ordinal), "");
  }

  constructor(private readonly includeClientMessageId = true) {}

  delta(event: TextPartDelta): AgentStreamEvent | null {
    const key = textPartKey(event.assistantMessageID, event.type, event.ordinal);
    const streamed = this.streams.get(key);
    // Deltas are ephemeral and have no offset. After reconnect, only stream
    // parts whose start we observed; snapshots recover any interrupted part.
    if (streamed === undefined || event.delta.length === 0) return null;
    const text = streamed + event.delta;
    this.streams.set(key, text);
    const emitted = this.content.get(key) ?? "";
    if (text.length <= emitted.length) return null;
    if (!text.startsWith(emitted))
      throw new Error("OpenCode changed previously emitted message content");
    this.content.set(key, text);
    const suffix = detachedSuffix(text, emitted.length);
    const item: AgentTimelineItem =
      event.type === "text"
        ? { type: "assistant_message", text: suffix, messageId: event.assistantMessageID }
        : { type: "reasoning", text: suffix };
    return { type: "timeline", provider: "opencode", item, timestamp: new Date().toISOString() };
  }

  private pendingMessages: Promise<unknown> = Promise.resolve();

  // Publish each cursor advance in the same synchronous step. Buffering snapshot
  // events until image IO finishes lets live deltas overtake already committed text.
  // `published` runs once a message's items are out, so a caller can place its own
  // events between messages.
  //
  // OpenCode can leave a part in a non-terminal state forever (interrupt, cancel,
  // crash). `activeTurn: false` states that nothing is executing, so such a part is
  // published once as ended. A part stays ended while it is unchanged, even when a
  // later turn is active, so a stale part can never look live again.
  messages(
    messages: SessionMessageInfo[],
    publish: (event: AgentStreamEvent) => void,
    published?: (message: SessionMessageInfo) => void,
    options?: { startIndex?: number; activeTurn?: boolean },
  ): Promise<void> {
    const result = this.pendingMessages.then(() =>
      this.publishMessages(
        messages,
        publish,
        published,
        options?.startIndex ?? 0,
        options?.activeTurn !== false,
      ),
    );
    this.pendingMessages = result.catch(() => {});
    return result;
  }

  private async publishMessages(
    messages: SessionMessageInfo[],
    publish: (event: AgentStreamEvent) => void,
    published?: (message: SessionMessageInfo) => void,
    rawStartIndex = 0,
    activeTurn = true,
  ): Promise<void> {
    const startIndex = Math.max(0, Math.min(rawStartIndex, messages.length));
    const state: TimelineState = { structured: false, accepted: false, userId: undefined };
    for (let i = startIndex - 1; i >= 0; i--) {
      const prior = messages[i];
      if (prior.type === "user") {
        state.userId = prior.id;
        state.structured = prior.metadata?.paseoOutputSchema !== undefined;
        state.accepted = this.acceptedStructuredTurns.has(prior.id);
        break;
      }
    }
    for (let i = startIndex; i < messages.length; i++) {
      const message = messages[i];
      const timestamp = new Date(message.time.created).toISOString();
      const push = (item: AgentTimelineItem) =>
        publish({ type: "timeline", provider: "opencode", item, timestamp });
      if (message.type === "user") this.userMessage(message, state, push);
      else if (message.type === "assistant")
        await this.assistantMessage(message, state, push, activeTurn);
      else if (message.type === "compaction") this.compactionMessage(message, push, activeTurn);
      published?.(message);
    }
  }

  private userMessage(
    message: Extract<SessionMessageInfo, { type: "user" }>,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    state.userId = message.id;
    state.structured = message.metadata?.paseoOutputSchema !== undefined;
    state.accepted = this.acceptedStructuredTurns.has(message.id);
    if (this.content.has(message.id)) return;
    this.content.set(message.id, message.text);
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
    activeTurn: boolean,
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
        await this.toolPart(message.id, partIndex, part, push, activeTurn);
      }
    }
    if (isAssistantSettled(message)) {
      this.settledAssistants.add(message.id);
      for (const [partIndex, part] of message.content.entries()) {
        if (part.type === "tool") this.content.delete(`${message.id}:${partIndex}`);
      }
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
    const suffix = detachedSuffix(part.text, previous.length);
    if (part.type === "text")
      push({ type: "assistant_message", text: suffix, messageId: messageID });
    else push({ type: "reasoning", text: suffix });
  }

  private async toolPart(
    messageID: string,
    partIndex: number,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "tool" }
    >,
    push: (item: AgentTimelineItem) => void,
    activeTurn: boolean,
  ) {
    const key = `${messageID}:${partIndex}`;
    const serialized = JSON.stringify(part);
    const settled = !activeTurn && isUnsettledToolStatus(part.state.status);
    // An unchanged part yields nothing, and one published as ended stays ended.
    if (serialized === this.content.get(key) && (!settled || this.ended.get(key) === serialized))
      return;
    if (settled) this.ended.set(key, serialized);
    else this.ended.delete(key);
    this.content.set(key, serialized);
    const { output, images } = splitToolContent(part.state);
    const item = toolFromV2(part, output, settled);
    if (item) push(item);
    // Images follow their tool call as markdown, as Claude and Codex emit them,
    // so base64 never reaches the tool output.
    for (const [index, image] of images.entries()) {
      const imageKey = `${key}:image:${index}`;
      if (this.content.has(imageKey)) continue;
      this.content.set(imageKey, "");
      const imageItem = await renderProviderImageOutputAsAssistantMarkdown(
        { url: image.uri, mimeType: image.mime },
        { materialize: materializeProviderImage },
      );
      if (imageItem) push(imageItem);
    }
  }

  private compactionMessage(
    message: Extract<SessionMessageInfo, { type: "compaction" }>,
    push: (item: AgentTimelineItem) => void,
    activeTurn: boolean,
  ) {
    const status = message.status === "running" && activeTurn ? "loading" : "completed";
    if (this.content.get(message.id) === status) return;
    this.content.set(message.id, status);
    push({ type: "compaction", status });
  }
}

interface TimelineState {
  structured: boolean;
  accepted: boolean;
  userId: string | undefined;
}

function isAssistantSettled(message: Extract<SessionMessageInfo, { type: "assistant" }>): boolean {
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

function toolStatus(status: string): string {
  return status === "error" ? "failed" : status;
}

function isUnsettledToolStatus(status: string): boolean {
  return status === "pending" || status === "running";
}

function toolFromV2(
  tool: SessionMessageAssistantTool,
  output: string | undefined,
  settled = false,
): AgentTimelineItem | null {
  const state = tool.state;
  return mapOpencodeToolCall({
    toolName: tool.name,
    callId: tool.id,
    input: state.input,
    status: settled ? "canceled" : toolStatus(state.status),
    output,
    error: state.status === "error" ? state.error : undefined,
    metadata: "metadata" in state ? state.metadata : undefined,
  });
}
