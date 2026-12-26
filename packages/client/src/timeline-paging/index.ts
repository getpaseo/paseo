import type {
  FetchAgentTimelineCursor,
  FetchAgentTimelineDirection,
  FetchAgentTimelineOptions,
  FetchAgentTimelinePayload,
  FetchAgentTimelineProjection,
} from "../daemon-client-core.js";

/** Default bounded page size for timeline page walks. */
export const DEFAULT_TIMELINE_PAGE_LIMIT = 200;

export interface PaseoAgentTimelinePagesOptions {
  /**
   * Traversal direction: `"tail"` (default when `cursor` is omitted) walks backward via `"before"`,
   * `"before"` walks backward from `cursor`, and `"after"` (default when `cursor` is provided)
   * walks forward from `cursor`.
   */
  direction?: FetchAgentTimelineDirection;
  /** Starting cursor for `"before"` or `"after"` traversal. */
  cursor?: FetchAgentTimelineCursor;
  /** Positive per-page entry limit. Defaults to `200`; `0` and non-positive values are rejected. */
  limit?: number;
  projection?: FetchAgentTimelineProjection;
  /**
   * Extends `tail` and `before` pages back to the start of the oldest turn reached when supported
   * by the host. Ignored for `"after"`.
   */
  wholeTurns?: boolean;
  /** Per-page timeout in milliseconds. */
  timeoutMs?: number;
  /** Aborts between pages and cancels any in-flight page request. */
  signal?: AbortSignal;
}

export interface PaseoAgentTimelineFetchAllOptions {
  /** Positive per-page entry limit used for each underlying `pages()` RPC. Defaults to `200`. */
  pageSize?: number;
  /**
   * Maximum number of newest entries to buffer in memory. Stops paging once reached and returns
   * at most the newest `maxEntries` entries in chronological order, setting `truncated: true`
   * when older entries remain.
   */
  maxEntries?: number;
  projection?: FetchAgentTimelineProjection;
  /** Per-page timeout in milliseconds. */
  timeoutMs?: number;
  /** Aborts between pages and cancels any in-flight page request. */
  signal?: AbortSignal;
}

export interface PaseoAgentTimelineFetchAllResult {
  readonly agentId: string;
  readonly agent: FetchAgentTimelinePayload["agent"];
  readonly epoch: string;
  readonly projection: FetchAgentTimelineProjection;
  readonly entries: FetchAgentTimelinePayload["entries"];
  readonly window: FetchAgentTimelinePayload["window"];
  readonly startCursor: FetchAgentTimelineCursor | null;
  readonly endCursor: FetchAgentTimelineCursor | null;
  /** True when older entries exist before `entries[0]`. */
  readonly hasOlder: boolean;
  /** True when `maxEntries` stopped collection before the start of history. */
  readonly truncated: boolean;
  /** Number of bounded RPC pages fetched. */
  readonly pageCount: number;
  /** Total active projected entries in the timeline when reported by the host. */
  readonly totalCount?: number;
}

export type FetchAgentTimelinePage = (
  options: FetchAgentTimelineOptions,
) => Promise<FetchAgentTimelinePayload>;

export function toRequestAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name === "AbortError") {
    return signal.reason;
  }
  const message =
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "The operation was aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer.`);
  }
  return value;
}

function assertValidResponseCursor(cursor: FetchAgentTimelineCursor, expectedEpoch: string): void {
  if (cursor.epoch !== expectedEpoch || !Number.isSafeInteger(cursor.seq) || cursor.seq <= 0) {
    throw new Error("Invalid timeline cursor while paging history.");
  }
}

function validateNextCursor(
  page: FetchAgentTimelinePayload,
  previousCursor: FetchAgentTimelineCursor | undefined,
  isForward: boolean,
): FetchAgentTimelineCursor | null {
  const next = isForward ? page.endCursor : page.startCursor;
  const hasMore = isForward ? page.hasNewer : page.hasOlder;
  if (hasMore && !next) throw new Error("Invalid timeline cursor while paging history.");
  if (!next) return null;
  assertValidResponseCursor(next, page.epoch);
  if (!isForward && page.entries[0] !== undefined && next.seq > page.entries[0].seqStart) {
    throw new Error("Invalid timeline cursor while paging history.");
  }
  if (
    previousCursor !== undefined &&
    (isForward ? next.seq <= previousCursor.seq : next.seq >= previousCursor.seq)
  ) {
    throw new Error("Invalid timeline cursor while paging history.");
  }
  return next;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw toRequestAbortError(signal);
}

function normalizePagesOptions(options: PaseoAgentTimelinePagesOptions): {
  limit: number;
  initialDirection: FetchAgentTimelineDirection;
  isForward: boolean;
  cursor: FetchAgentTimelineCursor | undefined;
} {
  const limit =
    options.limit === undefined
      ? DEFAULT_TIMELINE_PAGE_LIMIT
      : assertPositiveInteger(options.limit, "Timeline page limit");
  if (
    options.cursor !== undefined &&
    (options.cursor.epoch.length === 0 ||
      !Number.isSafeInteger(options.cursor.seq) ||
      options.cursor.seq < 0)
  ) {
    throw new RangeError("Timeline cursor must have a non-empty epoch and non-negative seq.");
  }
  if (options.direction === "tail" && options.cursor !== undefined) {
    throw new RangeError('Timeline direction "tail" cannot be combined with a cursor.');
  }
  const initialDirection: FetchAgentTimelineDirection =
    options.direction ?? (options.cursor ? "after" : "tail");
  return {
    limit,
    initialDirection,
    isForward: initialDirection === "after",
    cursor: options.cursor,
  };
}

function buildPageRequest(input: {
  direction: FetchAgentTimelineDirection;
  cursor: FetchAgentTimelineCursor | undefined;
  limit: number;
  isForward: boolean;
  options: PaseoAgentTimelinePagesOptions;
}): FetchAgentTimelineOptions {
  const { direction, cursor, limit, isForward, options } = input;
  return {
    direction,
    limit,
    ...(cursor ? { cursor } : {}),
    ...(options.projection !== undefined ? { projection: options.projection } : {}),
    ...(!isForward && options.wholeTurns !== undefined ? { wholeTurns: options.wholeTurns } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

// COMPAT(unboundedTimelinePages): added in v0.22.5, remove after 2027-06-26 once the daemon floor
// bounds every timeline page on the wire. Older hosts can still reject large pages with
// "Logical message too large", so retry the same cursor at half the row limit down to 1.
async function fetchPageWithOversizedRetry(input: {
  fetchPage: FetchAgentTimelinePage;
  direction: FetchAgentTimelineDirection;
  cursor: FetchAgentTimelineCursor | undefined;
  limit: number;
  isForward: boolean;
  options: PaseoAgentTimelinePagesOptions;
}): Promise<{ page: FetchAgentTimelinePayload; nextLimit: number }> {
  let limit = input.limit;
  for (;;) {
    throwIfAborted(input.options.signal);
    try {
      const page = await input.fetchPage(
        buildPageRequest({
          direction: input.direction,
          cursor: input.cursor,
          limit,
          isForward: input.isForward,
          options: input.options,
        }),
      );
      return { page, nextLimit: limit };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "Logical message too large") {
        throw error;
      }
      if (limit <= 1) {
        throw new Error("A timeline page exceeds the transport size limit even at limit 1.", {
          cause: error,
        });
      }
      limit = Math.max(1, Math.floor(limit / 2));
    }
  }
}

/**
 * Walks bounded timeline pages one RPC at a time (`tail` -> `before`, or `after` forward).
 * Validates monotonic cursors, rejects mid-walk resets or epoch changes, honors `AbortSignal`,
 * and never issues `limit: 0`.
 */
export async function* iterateAgentTimelinePages(
  fetchPage: FetchAgentTimelinePage,
  options: PaseoAgentTimelinePagesOptions = {},
): AsyncGenerator<FetchAgentTimelinePayload, void, undefined> {
  const {
    limit: initialLimit,
    initialDirection,
    isForward,
    cursor: initialCursor,
  } = normalizePagesOptions(options);
  let limit = initialLimit;
  let direction = initialDirection;
  let cursor = initialCursor;
  let expectedEpoch = initialCursor?.epoch;

  for (;;) {
    const { page, nextLimit } = await fetchPageWithOversizedRetry({
      fetchPage,
      direction,
      cursor,
      limit,
      isForward,
      options,
    });
    limit = nextLimit;
    throwIfAborted(options.signal);
    if (page.reset || page.staleCursor || page.gap) {
      throw new Error("Timeline changed while paging history; restart from the beginning.");
    }
    if (expectedEpoch !== undefined && page.epoch !== expectedEpoch) {
      throw new Error("Timeline epoch changed while paging history; restart from the beginning.");
    }
    expectedEpoch = page.epoch;

    const nextCursor = validateNextCursor(page, cursor, isForward);
    yield page;
    if (isForward ? !page.hasNewer : !page.hasOlder) return;
    cursor = nextCursor!;
    direction = isForward ? "after" : "before";
  }
}

function resolveFetchAllBounds(options: PaseoAgentTimelineFetchAllOptions): {
  limit: number;
  maxEntries: number | undefined;
} {
  const pageSize =
    options.pageSize === undefined
      ? DEFAULT_TIMELINE_PAGE_LIMIT
      : assertPositiveInteger(options.pageSize, "Timeline pageSize");
  const maxEntries =
    options.maxEntries === undefined
      ? undefined
      : assertPositiveInteger(options.maxEntries, "Timeline fetchAll maxEntries");
  return {
    limit: maxEntries === undefined ? pageSize : Math.min(pageSize, maxEntries),
    maxEntries,
  };
}

/**
 * Convenience wrapper that walks bounded `pages()` RPCs and buffers entries in chronological order.
 * Never issues `limit: 0`. Prefer `refetch()` or `pages()` on long chats.
 */
export async function fetchAllAgentTimeline(
  fetchPage: FetchAgentTimelinePage,
  options: PaseoAgentTimelineFetchAllOptions = {},
): Promise<PaseoAgentTimelineFetchAllResult> {
  const { limit, maxEntries } = resolveFetchAllBounds(options);

  const chunks: FetchAgentTimelinePayload["entries"][] = [];
  let firstPage: FetchAgentTimelinePayload | undefined;
  let lastPage: FetchAgentTimelinePayload | undefined;
  let agent: FetchAgentTimelinePayload["agent"] = null;
  let collected = 0;
  let pageCount = 0;
  let trimmedOlder = false;

  for await (const page of iterateAgentTimelinePages(fetchPage, {
    direction: "tail",
    limit,
    projection: options.projection,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  })) {
    pageCount += 1;
    firstPage ??= page;
    lastPage = page;
    if (!agent && page.agent) {
      agent = page.agent;
    }

    if (maxEntries !== undefined && collected + page.entries.length > maxEntries) {
      const needed = maxEntries - collected;
      chunks.push(page.entries.slice(page.entries.length - needed));
      collected += needed;
      trimmedOlder = true;
      break;
    }

    chunks.push(page.entries);
    collected += page.entries.length;
    if (maxEntries !== undefined && collected >= maxEntries) {
      break;
    }
  }

  if (!firstPage || !lastPage) {
    throw new Error("Timeline paging returned no pages.");
  }

  const entries = chunks.toReversed().flat();
  const hasOlder = trimmedOlder || lastPage.hasOlder;
  const fallbackStartCursor = entries[0]
    ? { epoch: firstPage.epoch, seq: entries[0].seqStart }
    : null;

  return {
    agentId: firstPage.agentId,
    agent,
    epoch: firstPage.epoch,
    projection: firstPage.projection,
    entries,
    window: firstPage.window,
    startCursor: trimmedOlder ? fallbackStartCursor : (lastPage.startCursor ?? fallbackStartCursor),
    endCursor: firstPage.endCursor,
    hasOlder,
    truncated: maxEntries !== undefined && hasOlder,
    pageCount,
    ...(firstPage.totalCount !== undefined ? { totalCount: firstPage.totalCount } : {}),
  };
}
