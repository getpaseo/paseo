export interface AssistantMessageContentEvent {
  type: string;
  contentIndex?: number;
  delta?: string;
}

export interface AssistantMessageContentChunk {
  type: "text" | "thinking";
  text: string;
}

interface PendingContentBlock {
  chunks: AssistantMessageContentChunk[];
  complete: boolean;
  // True while every text chunk in this block is placeholder punctuation/whitespace (e.g. a lone
  // "." or "·" a model emits into the narration slot before a tool call). Held back from emission
  // until the block ends so the agent can drop it before a tool call yet keep an intentional one.
  placeholderOnly: boolean;
}

// Matches a block that carries no letters/digits/ideographs — only punctuation and whitespace.
// Used to detect placeholder narration like ".", "·", "…" that some models emit before tool calls.
const PLACEHOLDER_ONLY = /^[\s.!?,;:。，、·…—–~·''""\-–—_()（）\[\]{}<>《》]*$/u;

function isPlaceholderText(text: string): boolean {
  return text.length > 0 && PLACEHOLDER_ONLY.test(text);
}

// Pi and OMP identify every streamed content block with `contentIndex` and may emit deltas for
// an earlier index after a later block has already started. Paseo's timeline is append-only, so
// later blocks wait behind active earlier text/thinking blocks until those earlier blocks end
// (or the message/turn finishes). Non-streamed entries and tool-call blocks are not tracked as
// blockers so they never stall later text.
export class MessageContentStream {
  private readonly blocks = new Map<number, PendingContentBlock>();
  private readonly completedIndexes = new Set<number>();
  private completedPlaceholders: AssistantMessageContentChunk[] = [];

  update(event: AssistantMessageContentEvent): AssistantMessageContentChunk[] {
    const contentIndex = readContentIndex(event);

    if (event.type === "text_delta" || event.type === "thinking_delta") {
      const chunk: AssistantMessageContentChunk = {
        type: event.type === "text_delta" ? "text" : "thinking",
        text: event.delta ?? "",
      };
      if (contentIndex === null || this.completedIndexes.has(contentIndex)) {
        return [chunk];
      }
      const block = this.ensureBlock(contentIndex);
      if (chunk.type === "text") {
        block.placeholderOnly = block.placeholderOnly && isPlaceholderText(chunk.text);
      }
      block.chunks.push(chunk);
      // Hold back a still-placeholder text block instead of streaming a lone "." live; it is only
      // released when real prose arrives, the block completes, or the agent resolves it.
      if (block.chunks.every((c) => c.type === "text") && block.placeholderOnly) {
        return [];
      }
      return this.flushReadyBlocks();
    }

    if (contentIndex === null) {
      return [];
    }
    if (event.type === "text_start" || event.type === "thinking_start") {
      if (!this.completedIndexes.has(contentIndex)) {
        this.ensureBlock(contentIndex);
      }
      return this.flushReadyBlocks();
    }
    if (event.type === "text_end" || event.type === "thinking_end") {
      const existing = this.blocks.get(contentIndex);
      if (existing) {
        existing.complete = true;
      } else {
        this.completedIndexes.add(contentIndex);
      }
      return this.flushReadyBlocks();
    }
    return [];
  }

  finish(): AssistantMessageContentChunk[] {
    for (const block of this.blocks.values()) {
      block.complete = true;
    }
    const chunks = this.flushReadyBlocks();
    // The message/turn ended without a tool call: release parked placeholders so an intentional
    // lone "." or trailing "…" is preserved rather than swallowed.
    chunks.push(...this.completedPlaceholders.splice(0));
    this.reset();
    return chunks;
  }

  reset(): void {
    this.blocks.clear();
    this.completedIndexes.clear();
    this.completedPlaceholders = [];
  }

  private ensureBlock(contentIndex: number): PendingContentBlock {
    const existing = this.blocks.get(contentIndex);
    if (existing) {
      return existing;
    }
    const block: PendingContentBlock = { chunks: [], complete: false, placeholderOnly: true };
    this.blocks.set(contentIndex, block);
    return block;
  }

  private flushReadyBlocks(): AssistantMessageContentChunk[] {
    const chunks: AssistantMessageContentChunk[] = [];
    while (this.blocks.size > 0) {
      const contentIndex = Math.min(...this.blocks.keys());
      const block = this.blocks.get(contentIndex);
      if (!block) break;
      const textOnly = block.chunks.every((c) => c.type === "text");
      // A completed block that is still placeholder-only is parked in completedPlaceholders so the
      // agent can drop it before a tool call, or release it when the message ends without one.
      if (block.complete && textOnly && block.placeholderOnly) {
        this.completedPlaceholders.push(...block.chunks.splice(0));
        this.blocks.delete(contentIndex);
        this.completedIndexes.add(contentIndex);
        continue;
      }
      chunks.push(...block.chunks.splice(0));
      if (!block.complete) break;
      this.blocks.delete(contentIndex);
      this.completedIndexes.add(contentIndex);
    }
    return chunks;
  }

  // Drop any parked placeholder-only text. Called by the agent right before a tool call, where a
  // lone "." / "·" is placeholder narration rather than content the user asked for.
  dropPlaceholders(): void {
    this.completedPlaceholders = [];
    for (const block of this.blocks.values()) {
      if (block.placeholderOnly && block.chunks.every((c) => c.type === "text")) {
        block.chunks = [];
      }
    }
  }

  // Release parked placeholder-only text as real content. Called when a message/turn ends without
  // a tool call, so an intentional "." or a trailing "…" the user wanted is still shown.
  releasePlaceholders(): AssistantMessageContentChunk[] {
    const chunks = this.completedPlaceholders.splice(0);
    return chunks;
  }
}

function readContentIndex(event: AssistantMessageContentEvent): number | null {
  return typeof event.contentIndex === "number" &&
    Number.isInteger(event.contentIndex) &&
    event.contentIndex >= 0
    ? event.contentIndex
    : null;
}
