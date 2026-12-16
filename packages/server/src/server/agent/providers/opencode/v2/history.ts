import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { V2Api } from "./api.js";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import { isAssistantSettled, type V2Timeline } from "./timeline.js";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { replayedTurnMetrics, sessionMetrics } from "./metrics.js";

const TAIL_PAGE_LIMIT = 25;
const MAX_TAIL_PAGES = 8;
const MIN_PARENT_HISTORY_TAIL = 32;
const MAX_PARENT_HISTORY_RETAINED = 2_048;

export interface TailSyncResult {
  history: SessionMessageInfo[];
  startIndex: number;
}

export async function messages(
  client: V2Api,
  sessionID: string,
  options?: { signal?: AbortSignal },
): Promise<SessionMessageInfo[]> {
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  const result: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.message.list(
      {
        sessionID,
        ...(cursor ? { cursor } : { order: "asc" }),
        limit: 100,
      },
      requestOptions,
    );
    result.push(...page.data);
    cursor = page.cursor.next ?? undefined;
  } while (cursor);
  return result;
}

/**
 * Fetches only the newest tail of a session's messages in descending order until it
 * overlaps already-synced history, avoiding O(N) full-history reloads on live events.
 * When starting from an empty history, loads ascending directly instead of burning
 * descending pages that cannot overlap.
 */
export async function syncTailMessages(
  client: V2Api,
  sessionID: string,
  existing: readonly SessionMessageInfo[],
  options?: { limit?: number; maxPages?: number; signal?: AbortSignal },
): Promise<TailSyncResult> {
  if (existing.length === 0) {
    const full = await messages(client, sessionID, options);
    return { history: full, startIndex: 0 };
  }
  const limit = options?.limit ?? TAIL_PAGE_LIMIT;
  const maxPages = options?.maxPages ?? MAX_TAIL_PAGES;
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  const indexById = new Map<string, number>();
  for (let i = 0; i < existing.length; i++) indexById.set(existing[i].id, i);

  const descending: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    // OpenCode rejects combining cursor with order (InvalidCursorError).
    const page = await client.message.list(
      {
        sessionID,
        ...(cursor ? { cursor } : { order: "desc" }),
        limit,
      },
      requestOptions,
    );
    descending.push(...page.data);
    cursor = page.cursor.next ?? undefined;

    const oldest = descending.at(-1);
    if (oldest && indexById.has(oldest.id)) {
      const overlapIndex = indexById.get(oldest.id)!;
      const tail = descending.toReversed();
      return {
        history: [...existing.slice(0, overlapIndex), ...tail],
        startIndex: overlapIndex,
      };
    }
    if (!cursor) {
      return {
        history: descending.toReversed(),
        startIndex: 0,
      };
    }
  }

  const full = await messages(client, sessionID, options);
  return { history: full, startIndex: 0 };
}

/**
 * Fetches only messages from the tail until overlapping one of `knownIds`, without
 * retaining prior `SessionMessageInfo` payloads in memory.
 */
export async function syncTailMessagesByIds(
  client: V2Api,
  sessionID: string,
  knownIds: readonly string[],
  options?: { limit?: number; maxPages?: number; signal?: AbortSignal },
): Promise<SessionMessageInfo[]> {
  if (knownIds.length === 0) {
    return messages(client, sessionID, options);
  }
  const limit = options?.limit ?? TAIL_PAGE_LIMIT;
  const maxPages = options?.maxPages ?? MAX_TAIL_PAGES;
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  const known = new Set(knownIds);

  const descending: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await client.message.list(
      {
        sessionID,
        ...(cursor ? { cursor } : { order: "desc" }),
        limit,
      },
      requestOptions,
    );
    descending.push(...page.data);
    cursor = page.cursor.next ?? undefined;

    const oldest = descending.at(-1);
    if ((oldest && known.has(oldest.id)) || !cursor) {
      return descending.toReversed();
    }
  }

  return messages(client, sessionID, options);
}

/**
 * Strips bulky text, reasoning, and tool output payloads from settled messages while
 * preserving the fields needed by tail-overlap sync, turn/session metrics, and structured
 * output validation.
 */
function compactSettledMessage(message: SessionMessageInfo): SessionMessageInfo {
  if (message.type === "user") {
    const schema = message.metadata?.paseoOutputSchema;
    return {
      ...message,
      text: "",
      ...(schema !== undefined
        ? { metadata: { paseoOutputSchema: schema } }
        : { metadata: undefined }),
    };
  }
  if (message.type !== "assistant" || !isAssistantSettled(message)) return message;
  const compactedTools: Extract<SessionMessageInfo, { type: "assistant" }>["content"] = [];
  for (const part of message.content) {
    if (part.type !== "tool") continue;
    const structured =
      part.name === STRUCTURED_OUTPUT_TOOL && part.state.status === "completed"
        ? part.state.metadata?.paseoStructuredOutput
        : undefined;
    if (part.state.status === "completed") {
      compactedTools.push({
        ...part,
        state: {
          status: "completed",
          input: {},
          content: [{ type: "text", text: "" }],
          metadata: structured !== undefined ? { paseoStructuredOutput: structured } : {},
        },
      });
    } else if (part.state.status === "error") {
      compactedTools.push({
        ...part,
        state: {
          status: "error",
          input: {},
          error: part.state.error,
          metadata: {},
        },
      });
    }
  }
  return {
    ...message,
    content: compactedTools,
  };
}

/**
 * Bounds retained parent history to a compact tail window that keeps enough context for:
 * - tail overlap detection in syncTailMessages (at least MIN_PARENT_HISTORY_TAIL entries)
 * - latestTurnMetrics (current or most recent turn, including a prior idle marker when present)
 * - structuredOutput.assert (from the latest user message forward)
 */
export function retainParentHistory(history: readonly SessionMessageInfo[]): SessionMessageInfo[] {
  if (history.length === 0) return [];
  const last = history.at(-1);
  const isIdle = last?.type === "idle";

  let turnStart = Math.max(0, history.length - MIN_PARENT_HISTORY_TAIL);
  if (isIdle) {
    // Keep the full just-completed turn back to the prior idle marker so
    // latestTurnMetrics and structuredOutput.assert see the entire turn even
    // when it spans more than 64 steps, while evicting earlier turns.
    for (let i = history.length - 2; i >= 0; i--) {
      if (history[i].type === "idle") {
        turnStart = Math.min(turnStart, i);
        break;
      }
      if (i === 0) turnStart = 0;
    }
  } else {
    // Active turn: keep back to the last idle marker (preserving non-legacy idle detection)
    // or the latest user/synthetic input if no idle markers exist.
    let foundBoundary = false;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].type === "idle") {
        turnStart = Math.min(turnStart, i);
        foundBoundary = true;
        break;
      }
    }
    if (!foundBoundary) {
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].type === "user" || history[i].type === "synthetic") {
          turnStart = Math.min(turnStart, i);
          break;
        }
      }
    }
  }

  const start = Math.max(turnStart, history.length - MAX_PARENT_HISTORY_RETAINED);
  return history.slice(start).map(compactSettledMessage);
}

export async function replayHistoryTimeline(
  history: V2Timeline,
  list: SessionMessageInfo[],
  info: SessionInfo | null,
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  const turnMetrics = replayedTurnMetrics(list);
  await history.messages(
    list,
    (event) => {
      events.push(event);
    },
    (message) => {
      const metrics = turnMetrics.get(message.id);
      if (metrics) events.push({ type: "turn_completed", provider: "opencode", metrics });
    },
  );
  const metrics = info ? sessionMetrics(info, list) : [];
  if (metrics.length > 0) {
    events.push({ type: "session_metrics_updated", provider: "opencode", metrics });
  }
  return events;
}
