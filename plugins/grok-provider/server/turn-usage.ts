import type { AcpContext, AcpTurnEndContext, AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { ProviderError, ProviderModel, ProviderUsage } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const SESSION_NOTIFICATION_METHODS = new Set([
  "_x.ai/session_notification",
  "_x.ai/session/update",
]);

const tokenCount = z.number().int().nonnegative().optional().catch(undefined);

const usageSchema = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cachedReadTokens: tokenCount,
  cacheCreationTokens: tokenCount,
  reasoningTokens: tokenCount,
  totalTokens: tokenCount,
});

const sessionNotificationSchema = z.object({
  update: z.object({
    sessionUpdate: z.string(),
    type: z.string().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
    usage: usageSchema.optional().catch(undefined),
  }),
});

const resultMetaSchema = z.object({
  modelId: z.string().min(1).optional().catch(undefined),
  totalTokens: tokenCount,
  usage: usageSchema.optional().catch(undefined),
  cancellationCategory: z.string().optional().catch(undefined),
  cancellationContext: z
    .object({ reason: z.string().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

function toCumulativeUsage(raw: z.infer<typeof usageSchema>): ProviderUsage | null {
  const hasMappedPositive =
    (raw.inputTokens ?? 0) > 0 || (raw.outputTokens ?? 0) > 0 || (raw.cachedReadTokens ?? 0) > 0;
  // Ignore all-zero payloads so they never overwrite real counts from the turn.
  if (!hasMappedPositive) return null;
  const usage: ProviderUsage = {
    // Set explicitly so an omitted count clears the previous turn's value when ACP merges usage.
    cachedInputTokens: raw.cachedReadTokens,
  };
  if (raw.inputTokens !== undefined) usage.inputTokens = raw.inputTokens;
  if (raw.outputTokens !== undefined) usage.outputTokens = raw.outputTokens;
  return usage;
}

interface SessionModelState {
  modelId: string | undefined;
  contextWindows: Map<string, number>;
  turnCachedInputTokens?: number;
}

export interface GrokTurnUsage {
  recordSessionConfig(
    sessionId: string,
    modelId: string | undefined,
    models: readonly ProviderModel[],
  ): void;
  forgetSession(sessionId: string): void;
  clear(): void;
  notification(
    notification: { method: string; params: unknown },
    context: AcpContext,
  ): AcpVendorUpdate | null;
  turnEnd(context: AcpTurnEndContext): { state: "failed"; error: ProviderError } | undefined;
}

function buildTurnResultUsage(
  meta: z.infer<typeof resultMetaSchema>,
  session: SessionModelState | undefined,
  turnCachedInputTokens: number | undefined,
  contextWindowFor: (modelId: string | undefined) => number | undefined,
): ProviderUsage {
  const cumulative = meta.usage ? toCumulativeUsage(meta.usage) : null;
  const usage: ProviderUsage = cumulative ? { ...cumulative } : {};
  if (
    cumulative &&
    cumulative.cachedInputTokens === undefined &&
    turnCachedInputTokens !== undefined
  ) {
    usage.cachedInputTokens = turnCachedInputTokens;
  }
  // On 2.0.31, `_meta.totalTokens` is last-call context size, not cumulative total tokens.
  if ((meta.totalTokens ?? 0) > 0) {
    usage.contextWindowUsedTokens = meta.totalTokens;
    const modelId = meta.modelId ?? session?.modelId;
    const sessionWindow = modelId ? session?.contextWindows.get(modelId) : undefined;
    usage.contextWindowMaxTokens = sessionWindow ?? contextWindowFor(modelId);
  }
  return usage;
}

/** Tracks per-session model IDs and context windows, mapping notifications and results to usage/errors. */
export function createGrokTurnUsage(
  contextWindowFor: (modelId: string | undefined) => number | undefined,
): GrokTurnUsage {
  const sessions = new Map<string, SessionModelState>();

  return {
    recordSessionConfig(sessionId, modelId, models) {
      const contextWindows = new Map<string, number>();
      for (const model of models) {
        if (model.contextWindowMaxTokens !== undefined) {
          contextWindows.set(model.id, model.contextWindowMaxTokens);
        }
      }
      const existing = sessions.get(sessionId);
      sessions.set(sessionId, {
        modelId,
        contextWindows,
        turnCachedInputTokens: existing?.turnCachedInputTokens,
      });
    },

    forgetSession(sessionId) {
      sessions.delete(sessionId);
    },

    clear() {
      sessions.clear();
    },

    notification({ method, params }, context) {
      if (!SESSION_NOTIFICATION_METHODS.has(method)) return null;
      const parsed = sessionNotificationSchema.safeParse(params);
      if (!parsed.success) return null;
      const { update } = parsed.data;
      if (update.sessionUpdate === "turn_completed" && update.usage) {
        const usage = toCumulativeUsage(update.usage);
        if (usage) {
          const session = sessions.get(context.sessionId);
          if (session) session.turnCachedInputTokens = usage.cachedInputTokens;
          return { type: "usage", usage };
        }
        return null;
      }
      if (update.sessionUpdate === "retry_state" && update.type === "failed") {
        const description = update.message?.trim();
        return {
          type: "notice",
          notice: {
            id: `grok:retry-failed:${context.sessionId}`,
            severity: "error",
            title: "Request failed after retries",
            ...(description ? { description } : {}),
          },
        };
      }
      return null;
    },

    turnEnd(context) {
      const parsed = resultMetaSchema.safeParse(context.resultMeta);
      if (!parsed.success) return undefined;
      const meta = parsed.data;
      const session = sessions.get(context.sessionId);
      const turnCachedInputTokens = session?.turnCachedInputTokens;
      if (session) session.turnCachedInputTokens = undefined;
      const usage = buildTurnResultUsage(meta, session, turnCachedInputTokens, contextWindowFor);
      if (Object.keys(usage).length > 0) {
        context.emit?.({ type: "usage", usage });
      }
      if (meta.cancellationCategory === "HookDenied") {
        const reason = meta.cancellationContext?.reason?.trim();
        return { state: "failed", error: { message: reason || "Blocked by hook" } };
      }
      return undefined;
    },
  };
}
