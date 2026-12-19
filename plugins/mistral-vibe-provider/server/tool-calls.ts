import type { AcpToolCallContext, AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const textContentBlockSchema = z.object({
  type: z.literal("content"),
  content: z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
});

const shellOutputSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  output: z.string().optional(),
});

// Track source content array references already merged into `previous` so non-content
// updates (where ACP's snapshot keeps the previous source.content reference) do not re-append
// the final streamed chunk.
const seenSourceContents = new WeakSet<object>();

function extractTextContent(content: AcpToolCallSnapshot["content"]): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let combined = "";
  let hasText = false;
  for (const item of content) {
    const parsed = textContentBlockSchema.safeParse(item);
    if (!parsed.success) continue;
    combined += parsed.data.content.text;
    hasText = true;
  }
  return hasText ? combined : undefined;
}

function wrapTextContent(text: string): NonNullable<AcpToolCallSnapshot["content"]> {
  return [{ type: "content", content: { type: "text", text } }];
}

function shellOutputTranscript(output: AcpToolCallSnapshot["output"]): string | undefined {
  const parsed = shellOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  const { stdout, stderr, output: streamed } = parsed.data;
  if (streamed && streamed.length > 0) return streamed;
  if (stdout.length > 0 && stderr.length > 0 && !stdout.endsWith("\n")) {
    return `${stdout}\n${stderr}`;
  }
  return `${stdout}${stderr}`;
}

/**
 * Vibe sends only the newly appended delta in each streaming shell `tool_call_update.content`,
 * whereas ACP replaces `content` on each update. Accumulate streamed chunks into a single
 * text block and prefer Vibe's complete `rawOutput` transcript on completion.
 */
export function mapToolCall(
  toolCall: AcpToolCallSnapshot,
  context: AcpToolCallContext,
): AcpToolCallSnapshot {
  if (toolCall.kind !== "execute") return toolCall;

  const previousText = extractTextContent(context.previous?.content);
  const transcript = shellOutputTranscript(toolCall.output);
  if (transcript !== undefined && transcript.length > 0) {
    if (Array.isArray(toolCall.content)) seenSourceContents.add(toolCall.content);
    return { ...toolCall, content: wrapTextContent(transcript) };
  }

  let nextText = previousText;
  if (Array.isArray(toolCall.content) && !seenSourceContents.has(toolCall.content)) {
    seenSourceContents.add(toolCall.content);
    const chunkText = extractTextContent(toolCall.content);
    if (chunkText !== undefined) {
      nextText = previousText === undefined ? chunkText : `${previousText}${chunkText}`;
    }
  }

  if (nextText === undefined) return toolCall;
  return { ...toolCall, content: wrapTextContent(nextText) };
}
