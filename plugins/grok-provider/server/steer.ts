import type { AcpSteerContext } from "@getpaseo/plugin/server/acp";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

// Grok 2.0.31 wraps extension responses under an inner `result`; tolerate unwrapped too.
const interjectStatusSchema = z.union([
  z.object({ result: z.object({ status: z.string() }) }).transform((v) => v.result.status),
  z.object({ status: z.string() }).transform((v) => v.status),
]);

function extractTextOnly(prompt: ProviderPrompt): string | null {
  if (prompt.input.type !== "message") return null;
  const parts: string[] = [];
  for (const block of prompt.input.content) {
    if (block.type !== "text") return null;
    parts.push(block.text);
  }
  const text = parts.join("\n").trim();
  return text.length > 0 ? text : null;
}

/**
 * Steers a running Grok turn with `_x.ai/interject` when the follow-up is plain text.
 * Non-text prompts, unsupported methods, or errors return `"pass"` so Paseo queues cleanly.
 */
export async function steerGrokPrompt(
  prompt: ProviderPrompt,
  context: AcpSteerContext,
): Promise<"steered" | "pass"> {
  const text = extractTextOnly(prompt);
  if (!text) return "pass";
  try {
    const response = await context.request("_x.ai/interject", {
      sessionId: context.nativeSessionId,
      text,
    });
    const status = interjectStatusSchema.safeParse(response);
    return status.success && status.data === "queued" ? "steered" : "pass";
  } catch {
    return "pass";
  }
}
