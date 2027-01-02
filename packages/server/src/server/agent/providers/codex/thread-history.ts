import { z } from "zod";

import { CodexAppServerResponseTooLargeError } from "./app-server-transport.js";
import { normalizeCodexThreadItemType } from "./thread-item-type.js";

// Codex clamps history pages to 100 rows.
const PAGE_SIZE = 100;

export interface CodexThreadHistoryClient {
  request(method: string, params?: unknown): Promise<unknown>;
}

export type CodexThreadHistoryMode = "legacy" | "paginated";
export type CodexHistoryStatus = "running" | "completed" | "failed" | "canceled";

interface TurnStatuses {
  latest: CodexHistoryStatus | null;
  previous: CodexHistoryStatus | null;
}

export interface CodexHistoryRow {
  item: unknown;
  turnId: string | undefined;
  /** The item's times on a paginated thread; its turn's on a legacy thread. */
  startedAt: unknown;
  completedAt: unknown;
  /**
   * Codex has not finished the item. A legacy turn has no per-item completion time, so its
   * last item is in flight while the turn is; an earlier item is done once a later one exists.
   */
  inFlight: boolean;
  /** Only a terminal turn status proves completion. Paginated item timestamps do not. */
  verifyLatestTurn?: (previousId?: string) => Promise<TurnStatuses | null>;
}

interface CodexThreadHistoryRead {
  rows: Iterable<CodexHistoryRow> | AsyncIterable<CodexHistoryRow>;
  status: CodexHistoryStatus | null;
}

/** A history reply over the line cap; the rows before it were already read. */
export class CodexThreadHistoryTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexThreadHistoryTooLargeError";
  }
}

const CodexThreadMetadataSchema = z
  .object({
    thread: z
      .object({
        historyMode: z.enum(["legacy", "paginated"]).optional(),
        status: z.unknown().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const CodexLegacyTurnSchema = z
  .object({
    id: z.string().optional(),
    startedAt: z.unknown().optional(),
    completedAt: z.unknown().optional(),
    status: z.unknown().optional(),
    items: z.array(z.unknown()).default([]),
  })
  .passthrough();

const CodexLegacyThreadReadSchema = z
  .object({
    thread: z
      .object({
        status: z.unknown().optional(),
        turns: z.array(CodexLegacyTurnSchema).default([]),
      })
      .passthrough()
      .default({ turns: [] }),
  })
  .passthrough();

const CodexItemsPageSchema = z
  .object({
    data: z.array(
      z
        .object({
          turnId: z.string(),
          item: z.unknown(),
          startedAtMs: z.number().nullable().optional(),
          completedAtMs: z.number().nullable().optional(),
        })
        .passthrough(),
    ),
    nextCursor: z.string().nullable().optional(),
  })
  .passthrough();

const CodexLatestTurnPageSchema = z.object({
  threadId: z.string().optional(),
  data: z.array(
    z.object({
      id: z.string().optional(),
      status: z.unknown().optional(),
      completedAt: z.unknown().optional(),
    }),
  ),
});

/** Codex builds before 0.143 report no history mode; their threads are legacy. */
export async function readCodexThreadHistoryMode(
  client: CodexThreadHistoryClient,
  threadId: string,
): Promise<CodexThreadHistoryMode> {
  return (await readThreadMetadata(client, threadId)).historyMode ?? "legacy";
}

async function readThreadMetadata(client: CodexThreadHistoryClient, threadId: string) {
  return CodexThreadMetadataSchema.parse(
    await client.request("thread/read", { threadId, includeTurns: false }),
  ).thread;
}

function readHistoryStatus(
  threadStatus: unknown,
  latestTurn?: { status?: unknown; completedAt?: unknown },
  latestTurnNotBefore?: number,
): CodexHistoryStatus | null {
  if (
    typeof threadStatus === "object" &&
    threadStatus !== null &&
    "type" in threadStatus &&
    threadStatus.type === "active"
  ) {
    return "running";
  }
  // Turn completion times are in Unix seconds. Ignore a recorded turn that
  // finished before the follow-up was submitted.
  if (
    latestTurnNotBefore !== undefined &&
    typeof latestTurn?.completedAt === "number" &&
    latestTurn.completedAt < latestTurnNotBefore
  ) {
    return null;
  }
  // An unloaded thread can contain an unfinished rollout. Only the runtime
  // status proves that it is still working.
  switch (latestTurn?.status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "canceled";
    default:
      return null;
  }
}

/**
 * Reads a thread's persisted items in order. Paginated threads are read in
 * pages; a legacy thread arrives in one `thread/read` reply, as Codex offers
 * no pages for it.
 */
export async function readCodexThreadHistory(
  client: CodexThreadHistoryClient,
  threadId: string,
  options?: { readLatestTurn?: boolean; latestTurnNotBefore?: number; verifyReply?: boolean },
): Promise<CodexThreadHistoryRead> {
  const metadata = await readThreadMetadata(client, threadId);
  if (metadata.historyMode === "paginated") {
    const active = readHistoryStatus(metadata.status);
    const canProbe = !active && (metadata.id === undefined || metadata.id === threadId);
    return {
      rows: readPaginatedHistory(client, threadId, canProbe, options?.verifyReply),
      status:
        active ??
        (options?.readLatestTurn
          ? ((
              await readLatestTurnStatus(client, threadId, {
                latestTurnNotBefore: options.latestTurnNotBefore,
              })
            )?.latest ?? null)
          : null),
    };
  }
  const response = await requestHistory(
    client,
    "thread/read",
    { threadId, includeTurns: true },
    `This Codex thread's history is too large to load in one read. ` +
      `To move it to paginated history, archive this agent, ` +
      `run \`codex migrate-rollouts --apply --thread ${threadId}\` (Codex 0.148 or newer), ` +
      `then unarchive the agent.`,
  );
  const { thread } = CodexLegacyThreadReadSchema.parse(response);
  const latestTurnStatus = readHistoryStatus(thread.status, thread.turns.at(-1));
  const status = readHistoryStatus(
    thread.status,
    thread.turns.at(-1),
    options?.latestTurnNotBefore,
  );
  return {
    rows: readLegacyRows(
      thread.turns,
      latestTurnStatus,
      thread.id === undefined || thread.id === threadId,
    ),
    status,
  };
}

async function readLatestTurnStatus(
  client: CodexThreadHistoryClient,
  threadId: string,
  options?: { expectedTurnId?: string; previousId?: string; latestTurnNotBefore?: number },
): Promise<TurnStatuses | null> {
  try {
    const response = await client.request("thread/turns/list", {
      threadId,
      limit: options?.previousId ? 2 : 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    const page = CodexLatestTurnPageSchema.parse(response);
    if (page.threadId !== undefined && page.threadId !== threadId) return null;
    if (options?.expectedTurnId !== undefined && page.data[0]?.id !== options.expectedTurnId) {
      return null;
    }
    return {
      latest: readHistoryStatus(undefined, page.data[0], options?.latestTurnNotBefore),
      previous:
        options?.previousId && page.data[1]?.id === options.previousId
          ? readHistoryStatus(undefined, page.data[1])
          : null,
    };
  } catch {
    // Older Codex builds and stores can reject this optional probe. The
    // recorded parent outcome and the child's timeline still load normally.
    return null;
  }
}

function* readLegacyRows(
  turns: z.infer<typeof CodexLegacyTurnSchema>[],
  status: CodexHistoryStatus | null,
  sameThread: boolean,
): Generator<CodexHistoryRow> {
  for (const turn of turns) {
    for (const [index, item] of turn.items.entries()) {
      yield {
        item,
        turnId: turn.id,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        inFlight: turn.completedAt == null && index === turn.items.length - 1,
        verifyLatestTurn:
          turn === turns.at(-1) && index === turn.items.length - 1
            ? async (previousId) => ({
                latest: sameThread ? status : null,
                previous:
                  sameThread && previousId && turns.at(-2)?.id === previousId
                    ? readHistoryStatus(undefined, turns.at(-2))
                    : null,
              })
            : undefined,
      };
    }
  }
}

async function* readPaginatedHistory(
  client: CodexThreadHistoryClient,
  threadId: string,
  canProbe: boolean,
  verifyReply?: boolean,
): AsyncGenerator<CodexHistoryRow> {
  // A cursor may lead to only empty pages. Hold just the last row of a page
  // until we know whether another item follows it.
  let pending: CodexHistoryRow | undefined;
  // A later status read cannot certify text read from an unfinished item on an earlier page.
  let unfinishedReplyTurn: string | undefined;
  try {
    for await (const page of readPaginatedPages(client, threadId)) {
      if (page.threadId !== undefined && page.threadId !== threadId) canProbe = false;
      if (pending && page.data.length) {
        yield pending;
        pending = undefined;
      }
      for (const row of page.data) {
        const entry: CodexHistoryRow = {
          item: row.item,
          turnId: row.turnId,
          // Point-in-time subAgentActivity items carry only completedAtMs (occurred_at_ms).
          startedAt:
            row.startedAtMs ??
            (isCodexItemType(row.item, "subAgentActivity") ? row.completedAtMs : row.startedAtMs),
          completedAt: row.completedAtMs,
          inFlight: row.completedAtMs == null,
        };
        if (verifyReply && entry.inFlight && isCodexItemType(row.item, "agentMessage"))
          unfinishedReplyTurn = row.turnId;
        if (verifyReply && row === page.data.at(-1)) pending = entry;
        else yield entry;
      }
    }
  } catch (error) {
    // An oversized page still leaves a readable prefix, without proof of its end.
    if (pending) yield pending;
    throw error;
  }
  if (pending) {
    const { turnId } = pending;
    // An unverified adjacent reply must keep a gap retryable without a status RPC.
    pending.verifyLatestTurn =
      !canProbe || pending.inFlight
        ? async () => null
        : async (previousId) =>
            previousId && previousId === unfinishedReplyTurn
              ? null
              : readLatestTurnStatus(client, threadId, { expectedTurnId: turnId, previousId });
    yield pending;
  }
}

function isCodexItemType(item: unknown, expected: string): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    "type" in item &&
    normalizeCodexThreadItemType(item.type) === expected
  );
}

async function* readPaginatedPages(client: CodexThreadHistoryClient, threadId: string) {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let limit = PAGE_SIZE;
  for (;;) {
    let response: unknown;
    try {
      response = await client.request("thread/items/list", {
        threadId,
        limit,
        sortDirection: "asc",
        cursor,
      });
    } catch (error) {
      if (!(error instanceof CodexAppServerResponseTooLargeError)) throw error;
      // Image-heavy items can push a full page past the line cap; retry the same cursor smaller.
      if (limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      throw new CodexThreadHistoryTooLargeError(
        "The rest of this Codex thread's history is too large to load.",
      );
    }
    const page = CodexItemsPageSchema.parse(response);
    yield page;
    if (page.nextCursor == null) return;
    // Codex's own client guards against a cursor that does not advance.
    if (seenCursors.has(page.nextCursor)) {
      throw new Error(`Codex repeated history cursor for thread ${threadId}`);
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

async function requestHistory(
  client: CodexThreadHistoryClient,
  method: string,
  params: unknown,
  tooLargeMessage: string,
): Promise<unknown> {
  try {
    return await client.request(method, params);
  } catch (error) {
    if (error instanceof CodexAppServerResponseTooLargeError) {
      throw new CodexThreadHistoryTooLargeError(tooLargeMessage);
    }
    throw error;
  }
}
