import type { AcpContext, AcpTurnEndContext, AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type {
  ProviderError,
  ProviderModel,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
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

const positiveTokens = z.number().int().positive().optional().catch(undefined);

const sessionNotificationSchema = z.object({
  update: z.object({
    sessionUpdate: z.string(),
    prompt_id: z.string().min(1).optional().catch(undefined),
    type: z.string().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
    usage: usageSchema.optional().catch(undefined),
    model_id: z.string().min(1).optional().catch(undefined),
    context_window_selection: positiveTokens,
    context_window: positiveTokens,
    tokens_used: tokenCount,
    tokens_before: tokenCount,
  }),
});

const resultMetaSchema = z.object({
  promptId: z.string().min(1).optional().catch(undefined),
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

interface TurnCachedTokens {
  promptId: string;
  cachedInputTokens: number | undefined;
}

/** A window Grok reported as active, and the model it belongs to. */
interface ActiveContextWindow {
  modelId: string | undefined;
  tokens: number;
}

interface PendingModelSelection {
  previousStateModel: string | undefined;
  modelId: string;
}

interface SessionModelState {
  modelId: string | undefined;
  /** The last raw model ID reported by ACP before pending selection reconciliation. */
  lastStateModel: string | undefined;
  contextWindows: Map<string, number>;
  activeContextWindow?: ActiveContextWindow;
  /** Incremented only on authoritative `model_changed` notifications, not compaction updates. */
  modelChangedRevision: number;
  pendingModel?: PendingModelSelection;
  turnCached?: TurnCachedTokens;
  compactionCount: number;
  /** The compaction Grok has started and not yet finished. */
  activeCompactionId?: string;
}

export interface GrokModelSelectionHandle {
  commit(): void;
  rollback(): void;
}

export interface GrokTurnUsage {
  /** Reconciles any pending model switch, records the session's model windows, and returns the active state. */
  recordSessionConfig(
    sessionId: string,
    stateModel: string | undefined,
    models: readonly ProviderModel[],
  ): { modelId: string | undefined; activeContextWindow: number | undefined };
  beginModelSelection(
    sessionId: string,
    modelId: string,
    contextWindow: number,
  ): GrokModelSelectionHandle;
  clearPendingModel(sessionId: string): void;
  forgetSession(sessionId: string): void;
  clear(): void;
  notification(
    notification: { method: string; params: unknown },
    context: AcpContext,
  ): AcpVendorUpdate | null;
  turnEnd(context: AcpTurnEndContext): { state: "failed"; error: ProviderError } | undefined;
}

function reportedContextWindow(
  update: z.infer<typeof sessionNotificationSchema>["update"],
): { modelId?: string; tokens: number } | null {
  if (update.sessionUpdate === "model_changed" && update.context_window_selection) {
    return { modelId: update.model_id, tokens: update.context_window_selection };
  }
  if (update.sessionUpdate === "auto_compact_started" && update.context_window) {
    return { tokens: update.context_window };
  }
  return null;
}

/** Keeps a reported window only while the session stays on the model it was reported for. */
function carryContextWindow(
  active: ActiveContextWindow | undefined,
  modelId: string | undefined,
): ActiveContextWindow | undefined {
  if (!active) return undefined;
  // A window reported before the session's first config belongs to that config's model.
  if (active.modelId !== undefined && active.modelId !== modelId) return undefined;
  return { modelId, tokens: active.tokens };
}

function resolveContextWindowMax(
  metaModelId: string | undefined,
  session: SessionModelState | undefined,
  contextWindowFor: (modelId: string | undefined) => number | undefined,
): number | undefined {
  const modelId = metaModelId ?? session?.modelId;
  const active = session?.activeContextWindow;
  if (active && active.modelId === modelId) return active.tokens;
  return (modelId ? session?.contextWindows.get(modelId) : undefined) ?? contextWindowFor(modelId);
}

function buildTurnResultUsage(
  meta: z.infer<typeof resultMetaSchema>,
  session: SessionModelState | undefined,
  turnCached: TurnCachedTokens | undefined,
  contextWindowFor: (modelId: string | undefined) => number | undefined,
): ProviderUsage {
  const cumulative = meta.usage ? toCumulativeUsage(meta.usage) : null;
  const usage: ProviderUsage = cumulative ? { ...cumulative } : {};
  const matchesTurn = meta.promptId !== undefined && turnCached?.promptId === meta.promptId;
  if (
    cumulative &&
    cumulative.cachedInputTokens === undefined &&
    matchesTurn &&
    turnCached.cachedInputTokens !== undefined
  ) {
    usage.cachedInputTokens = turnCached.cachedInputTokens;
  }
  // On 2.0.31, `_meta.totalTokens` is last-call context size, not cumulative total tokens.
  if ((meta.totalTokens ?? 0) > 0) {
    usage.contextWindowUsedTokens = meta.totalTokens;
    usage.contextWindowMaxTokens = resolveContextWindowMax(meta.modelId, session, contextWindowFor);
  }
  return usage;
}

type CompactionItem = Extract<ProviderTimelineItem, { type: "compaction" }>;

// Grok sends the same events for `/compact` as for an automatic compaction, so no `trigger`.
function compaction(
  id: string,
  status: CompactionItem["status"],
  preTokens?: number,
): CompactionItem {
  return { id, type: "compaction", status, ...(preTokens === undefined ? {} : { preTokens }) };
}

/** Maps Grok's compaction notifications onto one row per compaction, loading then completed. */
function compactionItem(
  session: SessionModelState,
  update: z.infer<typeof sessionNotificationSchema>["update"],
): CompactionItem | null {
  const nextId = () => `grok-compact:${++session.compactionCount}`;
  const activeId = session.activeCompactionId;
  switch (update.sessionUpdate) {
    case "auto_compact_started":
      // Always a new row: an explicit Stop skips `turnEnd`, so `activeId` can be stale.
      session.activeCompactionId = nextId();
      return compaction(session.activeCompactionId, "loading", update.tokens_used);
    case "auto_compact_completed":
      session.activeCompactionId = undefined;
      return compaction(activeId ?? nextId(), "completed", update.tokens_before);
    case "compaction_recorded":
      return compaction(nextId(), "completed");
    case "auto_compact_failed":
    case "auto_compact_cancelled":
      session.activeCompactionId = undefined;
      // The row has no failed state, and completing it is what stops it loading.
      return activeId ? compaction(activeId, "completed") : null;
    default:
      return null;
  }
}

/** Tracks per-session model IDs and context windows, mapping notifications and results to usage/errors. */
export function createGrokTurnUsage(
  contextWindowFor: (modelId: string | undefined) => number | undefined,
): GrokTurnUsage {
  const sessions = new Map<string, SessionModelState>();

  function sessionState(sessionId: string): SessionModelState {
    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        modelId: undefined,
        lastStateModel: undefined,
        contextWindows: new Map(),
        modelChangedRevision: 0,
        compactionCount: 0,
      };
      sessions.set(sessionId, session);
    }
    return session;
  }

  // A side effect only: the same notification stays free to map to a timeline or usage update.
  function trackContextWindow(
    sessionId: string,
    update: z.infer<typeof sessionNotificationSchema>["update"],
  ): void {
    const reported = reportedContextWindow(update);
    if (!reported) return;
    const session = sessionState(sessionId);
    // Grok can report the model being switched to before Paseo records the new config.
    const modelId = reported.modelId ?? session.modelId;
    if (update.sessionUpdate === "model_changed") {
      session.modelChangedRevision += 1;
    }
    session.activeContextWindow = { modelId, tokens: reported.tokens };
  }

  return {
    recordSessionConfig(sessionId, stateModel, models) {
      const contextWindows = new Map<string, number>();
      for (const model of models) {
        if (model.contextWindowMaxTokens !== undefined) {
          contextWindows.set(model.id, model.contextWindowMaxTokens);
        }
      }
      const session = sessionState(sessionId);
      session.lastStateModel = stateModel;
      const pending = session.pendingModel;
      let modelId = stateModel;
      if (pending) {
        if (
          stateModel === pending.modelId ||
          (pending.previousStateModel !== undefined && stateModel !== pending.previousStateModel)
        ) {
          session.pendingModel = undefined;
        } else {
          if (pending.previousStateModel === undefined) {
            pending.previousStateModel = stateModel;
          }
          modelId = pending.modelId;
        }
      }
      session.modelId = modelId;
      session.contextWindows = contextWindows;
      session.activeContextWindow = carryContextWindow(session.activeContextWindow, modelId);
      return {
        modelId,
        activeContextWindow: session.activeContextWindow?.tokens,
      };
    },

    beginModelSelection(sessionId, modelId, contextWindow) {
      const session = sessionState(sessionId);
      const previousActiveWindow = session.activeContextWindow;
      const previousPendingModel = session.pendingModel;
      const revision = session.modelChangedRevision;
      session.pendingModel = { previousStateModel: session.lastStateModel, modelId };
      return {
        commit() {
          if (sessions.get(sessionId) !== session) return;
          if (session.modelChangedRevision === revision) {
            session.activeContextWindow = { modelId, tokens: contextWindow };
          }
        },
        rollback() {
          if (sessions.get(sessionId) !== session) return;
          session.pendingModel = previousPendingModel;
          if (session.modelChangedRevision === revision) {
            session.activeContextWindow = previousActiveWindow;
          }
        },
      };
    },

    clearPendingModel(sessionId) {
      const session = sessions.get(sessionId);
      if (session) session.pendingModel = undefined;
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
      trackContextWindow(context.sessionId, update);
      if (update.sessionUpdate === "turn_completed" && update.usage) {
        const usage = toCumulativeUsage(update.usage);
        if (usage) {
          const session = sessions.get(context.sessionId);
          if (session) {
            session.turnCached = update.prompt_id
              ? { promptId: update.prompt_id, cachedInputTokens: usage.cachedInputTokens }
              : undefined;
          }
          return { type: "usage", usage };
        }
        return null;
      }
      const item = compactionItem(sessionState(context.sessionId), update);
      if (item) return { type: "timeline", item };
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
      const session = sessions.get(context.sessionId);
      const turnCached = session?.turnCached;
      if (session) {
        session.turnCached = undefined;
        // The turn's end already closed its rows, so a later turn must not reuse this one.
        session.activeCompactionId = undefined;
      }
      const parsed = resultMetaSchema.safeParse(context.resultMeta);
      if (!parsed.success) return undefined;
      const meta = parsed.data;
      const usage = buildTurnResultUsage(meta, session, turnCached, contextWindowFor);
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
