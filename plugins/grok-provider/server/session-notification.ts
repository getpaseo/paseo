import { z } from "zod";

/** Grok sends its own session updates under either name. */
export const GROK_SESSION_NOTIFICATION_METHODS = [
  "_x.ai/session_notification",
  "_x.ai/session/update",
] as const;

const sessionNotificationMethods = new Set<string>(GROK_SESSION_NOTIFICATION_METHODS);

export const tokenCount = z.number().int().nonnegative().optional().catch(undefined);

export const usageSchema = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cachedReadTokens: tokenCount,
  cacheCreationTokens: tokenCount,
  reasoningTokens: tokenCount,
  totalTokens: tokenCount,
});

const positiveTokens = z.number().int().positive().optional().catch(undefined);
const text = z.string().optional().catch(undefined);

const sessionNotificationSchema = z.object({
  update: z.object({
    sessionUpdate: z.string(),
    prompt_id: z.string().min(1).optional().catch(undefined),
    type: text,
    message: text,
    usage: usageSchema.optional().catch(undefined),
    model_id: z.string().min(1).optional().catch(undefined),
    context_window_selection: positiveTokens,
    context_window: positiveTokens,
    tokens_used: tokenCount,
    tokens_before: tokenCount,
    stop_reason: text,
    agent_result: text,
  }),
});

export type GrokSessionUpdate = z.infer<typeof sessionNotificationSchema>["update"];

/** Reads the update in one of Grok's session notifications, or `null` for any other message. */
export function readGrokSessionUpdate(notification: {
  method: string;
  params: unknown;
}): GrokSessionUpdate | null {
  if (!sessionNotificationMethods.has(notification.method)) return null;
  const parsed = sessionNotificationSchema.safeParse(notification.params);
  return parsed.success ? parsed.data.update : null;
}
