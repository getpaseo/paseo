import type { AcpSteerContext } from "@getpaseo/plugin/server/acp";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const queuedSchema = z.object({ status: z.literal("queued") });
// Live 2.0.31 wraps the reply under a second `result`; accept the unwrapped shape too.
const interjectResultSchema = z.union([z.object({ result: queuedSchema }), queuedSchema]);

function textOnlyPrompt(prompt: ProviderPrompt): string | null {
  if (prompt.input.type !== "message") return null;
  const parts: string[] = [];
  for (const part of prompt.input.content) {
    if (part.type !== "text") return null;
    parts.push(part.text);
  }
  const text = parts.join("\n");
  return text.trim().length > 0 ? text : null;
}

/** Sends a text-only follow-up into the active Grok turn, or passes so Paseo queues it. */
export async function steerGrokPrompt(
  prompt: ProviderPrompt,
  context: AcpSteerContext,
): Promise<"steered" | "pass"> {
  const text = textOnlyPrompt(prompt);
  if (text === null) return "pass";
  try {
    const response = await context.request("_x.ai/interject", {
      sessionId: context.nativeSessionId,
      text,
    });
    return interjectResultSchema.safeParse(response).success ? "steered" : "pass";
  } catch {
    return "pass";
  }
}
