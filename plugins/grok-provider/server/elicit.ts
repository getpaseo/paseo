import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const elicitRequestSchema = z.object({
  serverName: z.string(),
  message: z.string(),
  mode: z.string(),
  requestedSchema: z.record(z.string(), z.json()).optional(),
});

/** Bridges Grok's `_x.ai/mcp/elicit` request onto Paseo's form-elicitation card. */
export async function elicitGrokMcpForm(params: unknown, context: AcpRequestContext) {
  const parsed = elicitRequestSchema.safeParse(params);
  if (!parsed.success) return { outcome: "decline" as const };
  const { serverName, message, mode, requestedSchema } = parsed.data;
  if (mode !== "form" || !requestedSchema) return { outcome: "decline" as const };
  const response = await context.promptFormElicitation({
    title: serverName,
    message,
    requestedSchema,
  });
  if (response.action === "accept") {
    return { outcome: "accept" as const, content: response.content };
  }
  return { outcome: response.action };
}
