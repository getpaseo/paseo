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
  previous: CodexHistoryStatus[];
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
  verifyLatestTurn?: (
    previousIds?: readonly string[],
    requiredPrevious?: () => Promise<number>,
  ) => Promise<TurnStatuses | null>;
}

interface CodexThreadHistoryRead {
  rows: Iterable<CodexHistoryRow> | AsyncIterable<CodexHistoryRow>;
  status: CodexHistoryStatus | null;
}

export class CodexHistoryThreadMismatchError extends Error {
  constructor() {
    super("Codex returned history for a different thread. Refresh the thread and retry.");
    this.name = "CodexHistoryThreadMismatchError";
  }
}

// Older app servers omit these identifiers. An explicit mismatch invalidates the whole read.
function checkThreadId(expected: string, actual: unknown): void {
  if (actual !== undefined && actual !== expected) throw new CodexHistoryThreadMismatchError();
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
  nextCursor: z.string().nullable().optional(),
  threadId: z.string().optional(),
  data: z.array(z.object({ id: z.string().optional(), status: z.unknown().optional() })),
});

/** Codex builds before 0.143 report no history mode; their threads are legacy. */
export async function readCodexThreadHistoryMode(
  client: CodexThreadHistoryClient,
  threadId: string,
): Promise<CodexThreadHistoryMode> {
  return (await readThreadMetadata(client, threadId)).historyMode ?? "legacy";
}

async function readThreadMetadata(client: CodexThreadHistoryClient, threadId: string) {
  const response = CodexThreadMetadataSchema.parse(
    await client.request("thread/read", { threadId, includeTurns: false }),
  );
  checkThreadId(threadId, response.threadId);
  checkThreadId(threadId, response.thread.id);
  return response.thread;
}

function readHistoryStatus(
  threadStatus: unknown,
  latestTurnStatus?: unknown,
): CodexHistoryStatus | null {
  if (
    typeof threadStatus === "object" &&
    threadStatus !== null &&
    "type" in threadStatus &&
    threadStatus.type === "active"
  ) {
    return "running";
  }
  // An unloaded thread can contain an unfinished rollout. Only the runtime
  // status proves that it is still working.
  switch (latestTurnStatus) {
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
  options?: { readLatestTurn?: boolean; verifyReply?: boolean },
): Promise<CodexThreadHistoryRead> {
  const metadata = await readThreadMetadata(client, threadId);
  if (metadata.historyMode === "paginated") {
    const active = readHistoryStatus(metadata.status);
    return {
      rows: readPaginatedHistory(client, threadId, !active, options?.verifyReply),
      status:
        active ??
        (options?.readLatestTurn
          ? ((await readLatestTurnStatus(client, threadId))?.latest ?? null)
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
  const legacy = CodexLegacyThreadReadSchema.parse(response);
  const { thread } = legacy;
  checkThreadId(threadId, legacy.threadId);
  checkThreadId(threadId, thread.id);
  const status = readHistoryStatus(thread.status, thread.turns.at(-1)?.status);
  return {
    rows: readLegacyRows(thread.turns, status),
    status,
  };
}

// Stop at the first gap. A turn ID elsewhere in the page cannot prove adjacency.
function previousStatuses(
  ids: readonly string[],
  turns: { id?: string; status?: unknown }[],
): CodexHistoryStatus[] {
  const statuses: CodexHistoryStatus[] = [];
  const seen = new Set([turns[0]?.id]);
  for (const [index, id] of ids.entries()) {
    const turn = turns[index + 1];
    if (turn?.id !== id || seen.has(id)) break;
    const status = readHistoryStatus(undefined, turn.status);
    if (!status) break;
    statuses.push(status);
    seen.add(id);
  }
  return statuses;
}

async function readLatestTurnStatus(
  client: CodexThreadHistoryClient,
  threadId: string,
  expectedTurnId?: string,
  previousIds: readonly string[] = [],
  requiredPrevious?: () => Promise<number>,
): Promise<TurnStatuses | null> {
  try {
    const response = await client.request("thread/turns/list", {
      threadId,
      limit: Math.min(previousIds.length + 1, PAGE_SIZE),
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    const page = CodexLatestTurnPageSchema.parse(response);
    checkThreadId(threadId, page.threadId);
    if (expectedTurnId !== undefined && page.data[0]?.id !== expectedTurnId) return null;
    const latest = readHistoryStatus(undefined, page.data[0]?.status);
    const previous = previousStatuses(previousIds, page.data);
    if (
      !latest ||
      !page.nextCursor ||
      previous.length === previousIds.length ||
      previous.length + 1 !== page.data.length
    )
      return { latest, previous };

    // Descending pages must form one contiguous run up to the owned gap.
    // Never publish a partial chain when a later request fails.
    const required = Math.min(
      previousIds.length,
      (await requiredPrevious?.()) ?? previousIds.length,
    );
    return await readPreviousTurnPages(client, threadId, page, {
      latest,
      previous,
      ids: previousIds.slice(0, required),
    });
  } catch (error) {
    if (error instanceof CodexHistoryThreadMismatchError) throw error;
    // Older Codex builds and stores can reject this optional probe. The
    // recorded parent outcome and the child's timeline still load normally.
    return null;
  }
}

async function readPreviousTurnPages(
  client: CodexThreadHistoryClient,
  threadId: string,
  page: z.infer<typeof CodexLatestTurnPageSchema>,
  { latest, previous, ids }: TurnStatuses & { ids: readonly string[] },
): Promise<TurnStatuses | null> {
  let cursor = page.nextCursor;
  const cursors = new Set<string>();
  const seen = new Set(page.data.map((turn) => turn.id));
  while (previous.length < ids.length) {
    if (!cursor || cursors.has(cursor)) return null;
    cursors.add(cursor);
    const limit = Math.min(ids.length - previous.length, PAGE_SIZE);
    const next = CodexLatestTurnPageSchema.parse(
      await client.request("thread/turns/list", {
        threadId,
        cursor,
        limit,
        sortDirection: "desc",
        itemsView: "notLoaded",
      }),
    );
    checkThreadId(threadId, next.threadId);
    if (
      !next.data.length ||
      next.data.length > limit ||
      (next.nextCursor && cursors.has(next.nextCursor))
    )
      return null;
    for (const turn of next.data) {
      const status = readHistoryStatus(undefined, turn.status);
      if (!status || turn.id !== ids[previous.length] || seen.has(turn.id)) return null;
      previous.push(status);
      seen.add(turn.id);
    }
    cursor = next.nextCursor;
  }
  return { latest, previous };
}

function* readLegacyRows(
  turns: z.infer<typeof CodexLegacyTurnSchema>[],
  status: CodexHistoryStatus | null,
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
            ? async (previousIds = []) => ({
                latest: status,
                previous: previousStatuses(
                  previousIds,
                  turns.slice(-previousIds.length - 1).toReversed(),
                ),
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
      if (pending && page.data.length) {
        yield pending;
        pending = undefined;
      }
      for (const row of page.data) {
        const entry: CodexHistoryRow = {
          item: row.item,
          turnId: row.turnId,
          startedAt: row.startedAtMs,
          completedAt: row.completedAtMs,
          inFlight: row.completedAtMs == null,
        };
        if (verifyReply && entry.inFlight && isAgentMessage(row.item))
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
        : async (previousIds = [], requiredPrevious) => {
            const unfinished = unfinishedReplyTurn ? previousIds.indexOf(unfinishedReplyTurn) : -1;
            if (unfinished === 0) return null;
            return readLatestTurnStatus(
              client,
              threadId,
              turnId,
              unfinished < 0 ? previousIds : previousIds.slice(0, unfinished),
              requiredPrevious,
            );
          };
    yield pending;
  }
}

function isAgentMessage(item: unknown): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    "type" in item &&
    normalizeCodexThreadItemType(item.type) === "agentMessage"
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
    checkThreadId(threadId, page.threadId);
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
